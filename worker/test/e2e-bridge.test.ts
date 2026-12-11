import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from '../../gce-baileys/node_modules/sharp/lib/index.js';
import worker from '../src/index';
import { extractToolCalls } from '../src/assistant-tools';
import type { Env } from '../src/types';
import { createTestD1Database } from './sqlite-d1';
// @ts-expect-error JS workspace module without .d.ts declarations
import { AssistantBridge } from '../../gce-baileys/src/assistant.js';

const SECRET = 'e2e-shared-webhook-secret';
const ADMIN_TOKEN = 'e2e-admin-token';
const INSTANCE_ID = 'whatsapp-baileys-vm';

function createE2eAi() {
  const aiCalls: Array<{ model: string; input: Record<string, unknown> }> = [];
  const ai = {
    async run(model: string, input: Record<string, unknown>) {
      aiCalls.push({ model, input });
      if (model.includes('granite')) {
        // First pass when tools are offered: emit search_messages tool call
        if (Array.isArray(input.tools) && input.tools.length > 0) {
          return {
            choices: [{ message: {
              content: null,
              tool_calls: [{ function: { name: 'search_messages', arguments: JSON.stringify({ query: 'flight', limit: 5 }) } }],
            } }],
          };
        }
        // Synthesis pass: echo extracted tool result from system/user context
        const serialized = JSON.stringify(input.messages ?? []);
        if (serialized.includes('AI-202')) {
          return { choices: [{ message: { content: 'You booked flight AI-202.' } }] };
        }
        return { response: 'No matching flight found.' };
      }
      if (model.includes('gemma-4-26b-a4b-it')) {
        const messages = input.messages as Array<{ content: unknown }>;
        const parts = messages[1].content as Array<{ type: string; image_url?: { url: string } }>;
        const image = parts.find((part) => part.type === 'image_url')?.image_url?.url;
        const hasImage = typeof image === 'string' && image.startsWith('data:image/jpeg;base64,');
        return { response: hasImage ? 'Vision received a JPEG.' : 'Missing image.' };
      }
      return { text: 'Unexpected audio call.' };
    },
  } as unknown as Ai;
  return { ai, aiCalls };
}

function makeFakeSock(media: Buffer) {
  const sentMessages: Array<{ jid: string; content: Record<string, unknown>; options: Record<string, unknown> }> = [];
  const reactions: Array<{ jid: string; text: string; key: Record<string, unknown> }> = [];
  let seq = 0;

  const sock = {
    user: { id: '917904127446:47@s.whatsapp.net' },
    signalRepository: {
      lidMapping: {
        getPNForLID: async () => null,
        getLIDForPN: async () => null,
      },
    },
    async *downloadMediaMessage() {
      yield media;
    },
    async sendPresenceUpdate() {},
    async sendMessage(jid: string, content: Record<string, unknown>, options: Record<string, unknown> = {}) {
      if (content && typeof content === 'object' && 'react' in content) {
        const react = content.react as { text: string; key: Record<string, unknown> };
        reactions.push({ jid, text: react.text, key: react.key });
        return { key: { remoteJid: jid, id: `REACT_${++seq}`, fromMe: true } };
      }
      const id = String(options.messageId ?? `OUT_${++seq}`);
      sentMessages.push({ jid, content, options });
      return { key: { remoteJid: jid, id, fromMe: true } };
    },
  };
  return { sock, sentMessages, reactions };
}

describe('End-to-End AssistantBridge <-> Worker V2 HTTP/HMAC/D1 integration', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('executes !ai allow, config sync, archive -> search_messages tool call, real sharp Vision media, and status drop recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startMs = Date.UTC(2026, 11, 10, 18, 0, 0);
    vi.setSystemTime(startMs);
    const dayKey = new Date(startMs).toISOString().slice(0, 10);
    const advanceClock = (ms: number) => {
      vi.advanceTimersByTime(ms);
      return Date.now();
    };
    const { db, rawDb } = createTestD1Database();
    const { ai, aiCalls } = createE2eAi();

    const env: Env = {
      DB: db,
      AI: ai,
      WEBHOOK_SECRET: SECRET,
      ADMIN_TOKEN,
      AI_ENABLED: 'true',
      AI_MEDIA_ENABLED: 'true',
      AI_BRIDGE_INSTANCE_ID: INSTANCE_ID,
      AI_ALLOWLIST_SEED_JSON: '[]',
      AI_TEXT_MODEL: '@cf/ibm-granite/granite-4.0-h-micro',
      AI_VISION_MODEL: '@cf/google/gemma-4-26b-a4b-it',
      AI_AUDIO_MODEL: '@cf/openai/whisper-large-v3-turbo',
      MAX_DAILY_AI_NEURONS: '8500',
      MAX_DAILY_D1_WRITES: '30000',
      MAX_DAILY_WEBHOOK_REQUESTS: '10000',
    };

    let dropRunOnce = false;
    let letRunExecuteBeforeDrop = false;
    const realFetch = async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      const pathname = new URL(url).pathname;
      if (dropRunOnce && pathname === '/bridge/v2/jobs/run') {
        dropRunOnce = false;
        if (letRunExecuteBeforeDrop) {
          letRunExecuteBeforeDrop = false;
          // Simulate Worker completing execution right before TCP response drops
          await worker.fetch(req.clone(), env);
        }
        throw new Error('Simulated TCP reset after Worker execution');
      }
      return worker.fetch(req, env);
    };

    const pngBuf = await sharp({
      create: { width: 900, height: 450, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
    })
      .png()
      .toBuffer();
    const { sock, sentMessages, reactions } = makeFakeSock(pngBuf);

    const bridge = new AssistantBridge({
      webhookUrl: 'https://whatsapp-ai-worker.example.workers.dev/webhook/whatsapp',
      webhookSecret: SECRET,
      instanceId: INSTANCE_ID,
      dbPath: ':memory:',
      logger: { info() {}, warn: (meta: unknown, msg: string) => console.warn(msg, meta), debug() {}, error: (meta: unknown, msg: string) => console.error(msg, meta) },
      fetchFn: realFetch,
      nowFn: () => Date.now(),
      typingDelayMs: 0,
      statusRecoveryDelaysMs: [1, 1],
    });

    // Re-emit outbound bot messages back into Baileys upsert to prove sent_bot_messages blocks loops
    const origSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid: string, content: Record<string, unknown>, options: Record<string, unknown> = {}) => {
      const res = await origSend(jid, content, options);
      if (!('react' in content) && res?.key?.id) {
        await bridge.handleMessagesUpsert({
          type: 'notify',
          messages: [
            {
              key: { remoteJid: jid, id: res.key.id, fromMe: true },
              messageTimestamp: Math.floor(Date.now() / 1000),
              message: { conversation: String(content.text ?? '') },
            },
          ],
        });
      }
      return res;
    };

    await bridge.init();
    bridge.attachSocket(sock);
    await bridge.onConnected();

    const dmChat = '919888777666@s.whatsapp.net';

    // 1. Owner sends `!ai allow` in unlisted DM -> real Worker deterministic command updates D1 & bridge syncs revision 2
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: dmChat, id: 'MSG_ALLOW_1', fromMe: true },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: '!ai allow' },
          },
        ],
      }),
    );

    // Sync updated config from Worker after allow command
    await bridge.syncConfig();
    expect(sentMessages).toHaveLength(1);
    expect(String(sentMessages[0].content.text)).toContain('AI enabled');
    const cached = bridge.store.getCachedConfig() as {
      revision: number;
      settings?: { overrides?: Array<{ chatJid: string; allowState: string }> };
    };
    expect(cached?.revision).toBe(2);
    expect(cached?.settings?.overrides?.find((o) => o.chatJid === dmChat)?.allowState).toBe('allow');

    // 2. Non-AI message archived into real D1 via /bridge/v2/archive, then queried via Granite tool call
    advanceClock(25_000);
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: dmChat, id: 'MSG_FACT_1', fromMe: false },
            pushName: 'Kavi',
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: 'Note: I booked flight AI-202 for Friday.' },
          },
        ],
      }),
    );
    await bridge.flushArchive();
    expect(sentMessages).toHaveLength(1); // Ordinary allowlisted chat stays quiet.

    advanceClock(25_000);
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: dmChat, id: 'MSG_ASK_1', fromMe: false },
            pushName: 'Kavi',
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: '@ai What flight did I book?' },
          },
        ],
      }),
    );

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1].content.text).toBe('`WhatsApp AI`\n────────\nYou booked flight AI-202.');
    expect(reactions.some((r) => r.text === '✅')).toBe(true);

    // 3. Real sharp image -> Vision pipeline -> /bridge/v2/jobs/prepare & /bridge/v2/jobs/run
    advanceClock(25_000);
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: dmChat, id: 'MSG_IMG_1', fromMe: true },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: {
              imageMessage: {
                caption: '!ai inspect this image',
                mimetype: 'image/png',
                fileLength: pngBuf.length,
                url: 'https://mmg.whatsapp.net/e2e-png',
              },
            },
          },
        ],
      }),
    );

    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2].content.text).toBe('`WhatsApp AI`\n────────\nVision received a JPEG.');
    expect(aiCalls.some((c) => c.model === '@cf/google/gemma-4-26b-a4b-it')).toBe(true);

    // 4. Dropped HTTP /jobs/run response triggers real /bridge/v2/jobs/status recovery
    advanceClock(25_000);
    dropRunOnce = true;
    letRunExecuteBeforeDrop = true;
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: dmChat, id: 'MSG_DROP_1', fromMe: false },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: '@ai Checking recovery for flight?' },
          },
        ],
      }),
    );

    expect(sentMessages).toHaveLength(4);
    expect(sentMessages[3].content.text).toBe('`WhatsApp AI`\n────────\nYou booked flight AI-202.');

    // Verify D1 recorded both jobs & daily usage cleanly
    const usage = rawDb
      .prepare(`SELECT ai_neurons_est, d1_writes_est, archive_events FROM daily_usage WHERE day_utc = ?`)
      .get(dayKey) as { ai_neurons_est: number; d1_writes_est: number; archive_events: number };
    expect(usage.ai_neurons_est).toBeGreaterThan(0);
    expect(usage.d1_writes_est).toBeGreaterThan(0);
    expect(usage.archive_events).toBeGreaterThan(0);

    await bridge.shutdown();
  });
});

it('replays a quoted roast and a chat-tool request in an isolated WhatsApp transcript', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { db, rawDb } = createTestD1Database();
  const { ai: simulatedAi, aiCalls } = createE2eAi();
  const account = process.env.WHATSAPP_TEST_CF_ACCOUNT_ID;
  const token = process.env.WHATSAPP_TEST_CF_TOKEN;
  const live = process.env.WHATSAPP_TEST_REAL_AI === '1';
  if (live && (!account || !token)) throw new Error('Set WHATSAPP_TEST_CF_ACCOUNT_ID and WHATSAPP_TEST_CF_TOKEN.');
  const traces: Array<{ model: string; offeredTools: boolean; invokedTools: string[] }> = [];
  const ai = {
    async run(model: string, input: Record<string, unknown>) {
      const suppliedTools = Array.isArray(input.tools) && input.tools.length > 0;
      let result;
      if (live) {
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account!)}/ai/run/${model}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`Workers AI HTTP ${response.status}`);
        result = (await response.json() as { result: unknown }).result;
      } else if (!suppliedTools && JSON.stringify(input.messages).includes('Tease the specific situation')) {
        result = { choices: [{ finish_reason: 'length', message: { content: "Hey there, it looks like you're looking for a roast! Next tim" } }] };
      } else {
        result = await simulatedAi.run(model as '@cf/ibm-granite/granite-4.0-h-micro', input);
      }
      traces.push({ model, offeredTools: suppliedTools, invokedTools: extractToolCalls(result).map(({ name }) => name) });
      return result;
    },
  } as unknown as Ai;

  const { sock, sentMessages } = makeFakeSock(Buffer.alloc(0));
  const env: Env = {
    DB: db, AI: ai, WEBHOOK_SECRET: SECRET, ADMIN_TOKEN,
    AI_ENABLED: 'true', AI_BRIDGE_INSTANCE_ID: INSTANCE_ID,
    AI_REQUIRE_DM_TRIGGER: 'true',
    AI_ROAST_MODEL: '@cf/google/gemma-4-26b-a4b-it',
  };
  const bridge = new AssistantBridge({
    webhookUrl: 'https://sandbox.invalid/webhook/whatsapp',
    webhookSecret: SECRET, instanceId: INSTANCE_ID, dbPath: ':memory:',
    fetchFn: (url: string, init: RequestInit) => worker.fetch(new Request(url, init), env),
    typingDelayMs: 0,
  });
  const jid = '15550101999@s.whatsapp.net';
  const input = async (id: string, message: Record<string, unknown>) => {
    await Promise.all(await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: jid, fromMe: true, id }, messageTimestamp: Math.floor(Date.now() / 1000), message }],
    }));
    vi.advanceTimersByTime(25_000);
  };
  try {
    await bridge.init();
    bridge.attachSocket(sock);
    await bridge.onConnected();
    await input('allow', { conversation: '!ai allow' });
    await input('fact', { conversation: 'I booked flight AI-202 for Friday.' });
    await bridge.flushArchive();
    await input('roast', { extendedTextMessage: {
      text: '@ai roast her for cancelling the plan last minute and saying that',
      contextInfo: { stanzaId: 'cancellation', quotedMessage: { conversation: 'Enna mattum vittutu' } },
    } });
    await input('search', { conversation: '@ai-s Use the search_messages tool to find flight and tell me the booking code.' });
    await input('explicit-search', { conversation: '@ai-s search this chat for flight' });
    const transcript = sentMessages.map(({ content }) => String(content.text));
    expect(traces[0].model).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(transcript[1]).toMatch(/WhatsApp AI/);
    expect(transcript[1]).not.toMatch(/Hey there|Next tim|untrusted_/i);
    expect(transcript.at(-1)).toContain('I booked flight AI-202 for Friday.');
    if (!live) expect(aiCalls.some(({ input }) => JSON.stringify(input).includes('untrusted_tool_results'))).toBe(true);
    if (live || process.env.WHATSAPP_TEST_TRANSCRIPT === '1') console.log(JSON.stringify({ traces, transcript }, null, 2));
  } finally {
    await bridge.shutdown();
    rawDb.close();
    vi.useRealTimers();
  }
}, 60_000);
