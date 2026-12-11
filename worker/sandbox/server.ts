import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { cloudSource } from './source';
import { readWhatsAppNames, readWhatsAppState } from './live';
import { openChat } from './runner';

const port = Number(process.env.WHATSAPP_SANDBOX_PORT || 8788);
const host = `127.0.0.1:${port}`;
const wranglerAuth = process.env.WHATSAPP_WRANGLER_AUTH_FILE;
const token = process.env.CLOUDFLARE_API_TOKEN ||
  (wranglerAuth && readFileSync(wranglerAuth, 'utf8').match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1]) || '';
const source = cloudSource(process.env.CLOUDFLARE_ACCOUNT_ID || '',
  process.env.WHATSAPP_D1_READ_TOKEN || token, process.env.WHATSAPP_WORKERS_AI_TOKEN || token);
const labels = new Map<string, string>();
for (const [jid, name] of Object.entries(JSON.parse(process.env.WHATSAPP_SANDBOX_CHAT_LABELS || '{}'))) {
  if (/^[0-9-]+@(g\.us|s\.whatsapp\.net|lid)$/.test(jid) && typeof name === 'string' && name.trim()) {
    labels.set(jid, name.trim());
  }
}
const sessions = new Map<string, Awaited<ReturnType<typeof openChat>>>();
const assets = new Map([
  ['/', ['text/html; charset=utf-8', 'index.html']],
  ['/app.js', ['text/javascript; charset=utf-8', 'app.js']],
  ['/style.css', ['text/css; charset=utf-8', 'style.css']],
].map(([path, [type, file]]) => [path, { type, content: readFileSync(new URL(file, import.meta.url)) }]));
let chats: Awaited<ReturnType<typeof source.chats>> = [];
let fetchedAt = 0;
let busy = false;

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  function json(status: number, data: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
    return json(403, { error: 'Open the sandbox using its loopback address.' });
  }
  const asset = req.method === 'GET' && assets.get(req.url || '');
  if (asset) {
    res.writeHead(200, { 'Content-Type': asset.type });
    return res.end(asset.content);
  }
  try {
    if (req.method === 'GET' && req.url === '/api/chats') {
      if (Date.now() - fetchedAt > 60_000) {
        const directory = await source.chats();
        const jids = [...new Set([...directory.map(chat => chat.jid), ...labels.keys()])];
        const live = await readWhatsAppNames(jids).catch(() => null);
        const names = new Map(live?.names.map(item => [item.jid, item]));
        chats = [...new Set([...jids, ...names.keys()])].map((jid, index) => {
          const identity = names.get(jid);
          const fallback = jid.endsWith('@g.us') ? 'group' : 'contact';
          return {
            jid,
            name: labels.get(jid) || identity?.name || (identity?.isSelf ? 'You' : `Unknown ${fallback} ${index + 1}`),
            ownerName: live?.ownerName,
          };
        });
        fetchedAt = Date.now();
      }
      return json(200, chats);
    }
    if (req.method !== 'POST' || req.url !== '/api/send') return json(404, { error: 'Unknown endpoint.' });
    if (req.headers['content-type'] !== 'application/json' || req.headers['x-whatsapp-sandbox'] !== 'local') {
      return json(403, { error: 'Use the local site or CLI.' });
    }
    if (busy) return json(409, { error: 'Wait for the current simulated message to finish.' });
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 12_000) return json(413, { error: 'Message is too long.' });
      }
      const { jid, text, replyTo, sessionId } = JSON.parse(body);
      const chat = chats.find(chat => chat.jid === jid);
      if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(sessionId)) {
        return json(400, { error: 'A valid local session ID is required.' });
      }
      if (!chat || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 4000 ||
          (replyTo !== undefined && typeof replyTo !== 'string')) {
        return json(400, { error: 'Select a chat and enter a message of up to 4,000 bytes.' });
      }
      const key = JSON.stringify([sessionId, chat.jid]);
      let session = sessions.get(key);
      if (!session) {
        if (sessions.size >= 8) {
          const oldest = sessions.keys().next().value!;
          await sessions.get(oldest)!.close();
          sessions.delete(oldest);
        }
        session = await openChat(source, chat, () => readWhatsAppState(chat.jid));
      }
      sessions.delete(key);
      sessions.set(key, session);
      return json(200, await session.send(text.trim(), replyTo));
    } finally {
      busy = false;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : '';
    const safe = /^(Cloudflare |Could not read |That simulated |WhatsApp )/.test(detail);
    return json(502, { error: safe ? detail : 'The local replay failed.' });
  }
}).listen(port, '127.0.0.1', () => console.log(`WhatsApp sandbox: http://${host}`));
