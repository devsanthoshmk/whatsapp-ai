import { readFileSync } from 'node:fs';

export type Row = Record<string, string | number | null>;
export type Chat = { jid: string; name: string; ownerName?: string | null };
const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
export const vars = Object.fromEntries(
  [...config.split('[vars]')[1].split('[[d1_databases]]')[0].matchAll(/^(\w+) = "([^"]*)"$/gm)]
    .map(([, key, value]) => [key, value]),
);
const database = config.match(/^database_id = "([\da-f-]+)"$/m)?.[1];

export function cloudSource(account: string, d1Token: string, aiToken: string) {
  if (!/^[a-f0-9]{32}$/i.test(account) || !database || !d1Token || !aiToken) {
    throw new Error('Set CLOUDFLARE_ACCOUNT_ID and Cloudflare API tokens with D1 Read and Workers AI Read access.');
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  async function post<T>(path: string, token: string, body: unknown): Promise<T> {
    const response = await fetch(base + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Cloudflare ${path.startsWith('/d1/') ? 'D1' : 'Workers AI'} HTTP ${response.status}`);
    const result = await response.json() as { success: boolean; result: T };
    if (!result.success) throw new Error('Cloudflare returned an unsuccessful result.');
    return result.result;
  }
  // Only the fixed SELECT statements below can access production D1.
  async function read(sql: string, ...params: string[]): Promise<Row[]> {
    const [page] = await post<Array<{ success: boolean; results: Row[] }>>(
      `/d1/database/${database}/query`, d1Token, { sql, params },
    );
    if (!page?.success) throw new Error('Could not read WhatsApp archive.');
    return page.results;
  }
  return {
    async chats(): Promise<Chat[]> {
      // Chat content lives only on the bridge/WhatsApp. D1 is limited to AI
      // settings and temporary conversation state, so the directory is the
      // allowlist plus any locally supplied display labels.
      const rows = await read(
        'SELECT chat_jid AS jid FROM chat_ai_settings ORDER BY updated_at DESC',
      );
      return rows.map(({ jid }) => ({ jid: String(jid), name: String(jid) }));
    },
    async snapshot(jid: string, linkedAlias: string | null) {
      const alias = linkedAlias || jid;
      const policy = await read(
        'SELECT * FROM chat_ai_settings WHERE chat_jid IN (?, ?) ORDER BY updated_at DESC LIMIT 1',
        jid,
        alias,
      );
      // No WhatsApp messages, calls, group events, chats, or contacts are read
      // from D1. The runner gets those from the live bridge snapshot.
      return { messages: [], calls: [], groupEvents: [], policy };
    },
    run(model: string, input: unknown) {
      return post<unknown>(`/ai/run/${model}`, aiToken, input);
    },
  };
}
