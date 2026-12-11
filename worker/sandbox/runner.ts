import { displayName } from '../src/reply-guidance';
import { randomUUID } from 'node:crypto';
import worker from '../src/index';
import { summarizeResponse, type ModelTrace, type TraceEvent } from './inspect';
import { createTestD1Database } from '../test/sqlite-d1';
import type { Env } from '../src/types';
// @ts-expect-error The bridge is a JavaScript module.
import { AssistantBridge, RingBufferStore } from '../../gce-baileys/src/assistant.js';
import type { LiveState } from './live';
import { vars, type Chat, type Row, type cloudSource } from './source';

type Source = ReturnType<typeof cloudSource>;
type Turn = { id: string; role: 'you' | 'assistant'; name?: string; text: string; quote?: string };
const secret = randomUUID();

export async function openChat(source: Source, chat: Chat, readLive: () => Promise<LiveState>) {
  let live = await readLive();
  let firstTurn = true;
  const data = await source.snapshot(chat.jid, live.alias);
  const { db, rawDb } = createTestD1Database();
  const events: TraceEvent[] = [];
  let toolsUsed: string[] = [];
  let decision: string | undefined;
  const transcript: Turn[] = [];
  const outgoing = new Map<string, string>();
  const simulatedRing = new RingBufferStore();
  const equivalent = (jid: string) => [live.jid, live.alias].includes(jid);
  const canonical = () => live.jid.endsWith('@lid') && live.alias ? live.alias : live.jid;
  const participants = new Map<string, { id: string; name: string }>();

  function seed(table: string, rows: Row[]) {
    if (!rows.length) return;
    const keys = Object.keys(rows[0]);
    const statement = rawDb.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`);
    for (const row of rows) statement.run(...keys.map(key => row[key]));
  }

  const env: Env = {
    ...vars, DB: db, WEBHOOK_SECRET: secret, ADMIN_TOKEN: randomUUID(), AI_ENABLED: 'true',
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL || vars.GEMINI_MODEL,
    GEMINI_FETCH: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      const model = /\/models\/([^:]+):/.exec(url)?.[1] ?? 'gemini';
      const trace: ModelTrace = {
        kind: 'model', model: `gemini:${model}`,
        request: structuredClone(body), durationMs: 0,
      };
      events.push(trace);
      const start = performance.now();
      try {
        const response = await fetch(input, init);
        const payload = await response.clone().json().catch(() => null);
        trace.response = summarizeResponse(payload);
        return response;
      } catch (error) {
        trace.error = error instanceof Error ? error.message : 'Gemini request failed.';
        throw error;
      } finally {
        trace.durationMs = Math.round(performance.now() - start);
      }
    },
    onAssistantTool: trace => events.push({ kind: 'tool', ...trace }),
    AI: { async run(model: string, input: Record<string, unknown>) {
      const trace: ModelTrace = { kind: 'model', model, request: structuredClone(input), durationMs: 0 };
      events.push(trace);
      const start = performance.now();
      try {
        const result = await source.run(model, input);
        trace.response = summarizeResponse(result);
        return result;
      } catch (error) {
        trace.error = error instanceof Error && error.message.startsWith('Cloudflare ')
          ? error.message : 'Model request failed.';
        throw error;
      } finally {
        trace.durationMs = Math.round(performance.now() - start);
      }
    } } as unknown as Ai,
  };
  const sock = {
    user: { get id() { return live.self; }, get name() { return live.ownerName || chat.ownerName || 'The account owner'; } },
    signalRepository: { lidMapping: {
      getPNForLID: async (jid: string) => equivalent(jid) ? [live.jid, live.alias].find(id => id?.endsWith('@s.whatsapp.net')) ?? null : null,
      getLIDForPN: async (jid: string) => equivalent(jid) ? [live.jid, live.alias].find(id => id?.endsWith('@lid')) ?? null : null,
    } },
    groupMetadata: async (jid: string) => {
      if (jid !== chat.jid) throw new Error('Chat is outside the selected context.');
      return { subject: chat.name, participants: [...participants.values()] };
    },
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid: string, content: { text?: string; edit?: { id: string } }, options?: { messageId?: string }) => {
      const id = content.edit?.id || options?.messageId || randomUUID();
      if (content.text) outgoing.set(id, content.text);
      return { key: { id, remoteJid: jid, fromMe: true } };
    },
  };

  // There is no Baileys network client. Even the signed bridge HTTP requests stay in this process.
  const bridge = new AssistantBridge({
    webhookUrl: 'https://local.invalid/webhook/whatsapp', webhookSecret: secret,
    instanceId: vars.AI_BRIDGE_INSTANCE_ID, dbPath: ':memory:', egressStateDir: null,
    async fetchFn(url: string, init: RequestInit) {
      const start = performance.now();
      const response = await worker.fetch(new Request(url, init), env);
      const path = new URL(url).pathname;
      if (path === '/bridge/v2/jobs/prepare' || path === '/bridge/v2/jobs/run') {
        const result = await response.clone().json() as {
          decision?: string; errorCode?: string; toolsUsed?: string[]; tone?: string; neuronsUsed?: number;
        };
        events.push({ kind: 'bridge', step: path.endsWith('/prepare') ? 'Prepare' : 'Run',
          status: response.status, decision: result.decision, errorCode: result.errorCode,
          tone: result.tone, neuronsUsed: result.neuronsUsed, durationMs: Math.round(performance.now() - start) });
        decision = result.errorCode || result.decision;
        if (result.toolsUsed) toolsUsed = result.toolsUsed;
      }
      return response;
    },
    typingDelayMs: 0,
  });
  function rememberParticipants(messages: typeof live.messages) {
    for (const row of messages) {
      if (row.senderJid && row.senderName && !row.fromMe && row.senderName !== chat.name) {
        participants.set(String(row.senderJid), {
          id: String(row.senderJid),
          name: row.senderName,
        });
      }
    }
  }

  try {
    // D1 stores only AI settings and temporary conversation memory. WhatsApp
    // messages/calls/events come from the live bridge snapshot each turn.
    for (const jid of new Set([chat.jid, live.alias])) {
      if (jid) seed('chat_ai_settings', [{
        chat_jid: jid, allow_state: 'allow', mode: data.policy[0]?.mode ?? 'auto',
        archive_since_ms: data.policy[0]?.archive_since_ms ?? 0, updated_at: Date.now(),
      }]);
    }
    await bridge.init();
    rememberParticipants(live.messages);
    bridge.attachSocket(sock);
    await bridge.onConnected();
  } catch (error) {
    await bridge.shutdown().finally(() => rawDb.close());
    throw error;
  }

  return {
    async send(text: string, replyTo?: string) {
      const quote = replyTo ? transcript.find(turn => turn.id === replyTo) : undefined;
      if (replyTo && !quote) throw new Error('That simulated message is unavailable.');
      const current = firstTurn ? live : await readLive();
      firstTurn = false;
      if (current.self !== live.self || current.alias !== live.alias) {
        throw new Error('WhatsApp chat identity changed. Refresh to start a new sandbox session.');
      }
      live = current;
      rememberParticipants(live.messages);
      // The bridge has already bounded this snapshot. Preserve older messages
      // returned by WhatsApp even when they predate the production ring's TTL.
      const ring = new RingBufferStore({ ttlMs: Infinity });
      const entries = [...live.messages, ...(simulatedRing.getSnapshot(canonical())?.messages ?? [])]
        .sort((a, b) => a.timestampMs - b.timestampMs);
      const directName = !chat.jid.endsWith('@g.us') && !chat.name.startsWith('Unknown ')
        && !equivalent(live.self) ? displayName(chat.name) : undefined;
      for (const entry of entries) {
        const owner = entry.fromMe;
        const senderName = owner ? sock.user.name
          : displayName(entry.senderName) ?? (typeof entry.senderJid === 'string' && equivalent(entry.senderJid) ? directName : undefined);
        ring.record({ ...entry, senderName, chatJid: canonical() });
      }
      bridge.ringBuffer = ring;
      const id = randomUUID();
      outgoing.clear();
      events.length = 0;
      toolsUsed = [];
      decision = undefined;
      transcript.push({ id, role: 'you', name: live.ownerName || chat.ownerName || undefined, text, quote: quote?.text });
      const message = quote ? { extendedTextMessage: { text, contextInfo: {
        stanzaId: quote.id, participant: sock.user.id, quotedMessage: { conversation: quote.text },
      } } } : { conversation: text };
      await Promise.all(await bridge.handleMessagesUpsert({
        type: 'notify', messages: [{ key: { remoteJid: chat.jid, id, fromMe: true },
          messageTimestamp: Math.floor(Date.now() / 1000), message }],
      }));
      await bridge.flushArchive();
      const replies: Turn[] = [...outgoing].map(([replyId, text]) => ({ id: replyId, text, role: 'assistant' }));
      const turnAt = Date.now();
      simulatedRing.record({
        chatJid: canonical(), messageId: id, text, senderJid: live.self,
        senderName: sock.user?.name ?? 'The account owner', fromMe: true, timestampMs: turnAt,
      });
      for (const reply of replies) {
        // The bridge records its own replies as "Assistant" with fromMe=false,
        // which is how get_chat tells an earlier AI reply from a person.
        simulatedRing.record({
          chatJid: canonical(), messageId: reply.id, text: reply.text,
          senderJid: live.self, senderName: 'Assistant', fromMe: false, timestampMs: turnAt,
        });
      }
      transcript.push(...replies);
      if (transcript.length > 100) transcript.splice(0, transcript.length - 100);
      const inspection = { inputId: id, chat: { name: chat.name, jid: chat.jid },
        liveMessageCount: live.messages.length, events: events.slice() };
      return { turns: transcript.slice(), replies, inspection, toolsUsed, decision };
    },
    async close() {
      await bridge.shutdown().finally(() => rawDb.close());
    },
  };
}
