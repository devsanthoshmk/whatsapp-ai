import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

type Message = {
  messageId: string; senderJid: string | null; senderName: string | null;
  fromMe: boolean; text: string; timestampMs: number;
};
export type LiveState = { jid: string; alias: string | null; self: string; ownerName?: string | null; historyStatus?: string; messages: Message[] };
const run = promisify(execFile);

async function fetchBridge(path: string, timeoutMs: number): Promise<unknown> {
  const project = process.env.WHATSAPP_GCP_PROJECT;
  if (!project) throw new Error('WhatsApp live state requires WHATSAPP_GCP_PROJECT.');
  const command = `sudo -n -u whatsapp curl -fsS --max-time ${Math.ceil(timeoutMs / 1000)} --unix-socket ` +
    `/var/lib/whatsapp-baileys/sandbox-state.sock 'http://localhost${path}'`;
  const { stdout } = await run('gcloud', ['compute', 'ssh', process.env.WHATSAPP_VM_NAME || 'whatsapp-baileys-vm',
    '--project', project, '--zone', process.env.WHATSAPP_VM_ZONE || 'us-central1-a',
    '--tunnel-through-iap', '--quiet', '--command', command], { timeout: timeoutMs + 10_000, maxBuffer: 256 * 1024 });
  return JSON.parse(stdout);
}

export async function readWhatsAppNames(jids: string[]) {
  const query = new URLSearchParams();
  for (const jid of jids) query.append('jid', jid);
  return await fetchBridge(`/names?${query}`, 8_000) as {
    ownerName: string | null;
    names: Array<{ jid: string; name: string | null; isSelf: boolean }>;
  };
}

async function fetchState(jid: string, path: string, timeoutMs: number): Promise<LiveState> {
  const state = await fetchBridge(path, timeoutMs) as LiveState;
  if (state.jid !== jid || !state.self || !Array.isArray(state.messages)) throw new Error('Invalid state');
  return state;
}

export async function readWhatsAppState(jid: string): Promise<LiveState> {
  if (!/^[0-9-]+@(g\.us|s\.whatsapp\.net|lid)$/.test(jid)) throw new Error('WhatsApp chat ID is invalid.');
  let state: LiveState;
  try {
    state = await fetchState(jid, `/chat/${jid}?history=1&count=50`, 25_000);
  } catch {
    throw new Error('WhatsApp history request failed. Check IAP access and the linked bridge history endpoint.');
  }
  if (state.messages.length === 0) {
    if (state.historyStatus === 'no_anchor' || state.historyStatus === 'empty') {
      throw new Error('WhatsApp returned no recent history for this chat. Open the chat on your phone and, if a new message arrives there, retry the sandbox after it syncs.');
    }
    throw new Error('WhatsApp history is unavailable for this chat. The linked bridge returned no readable messages.');
  }
  return state;
}
