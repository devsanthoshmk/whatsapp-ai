import { describe, expect, it, vi } from 'vitest';
import { createTestD1Database } from './sqlite-d1';
import { getChatTool, type LiveChatContext } from '../src/agent-tools';
import { runGeminiAgent } from '../src/agent';
import { handleBridgeArchive } from '../src/assistant';
import type { ChatScope } from '../src/assistant-tools';
import type { Env } from '../src/types';

const CHAT = '120363000000000001@g.us';
const NOW = Date.UTC(2026, 11, 11, 3, 0, 0);

function makeEnv(db: D1Database, fetchFn?: typeof fetch): Env {
  return {
    DB: db,
    WEBHOOK_SECRET: 'test-secret',
    ADMIN_TOKEN: 'test-admin',
    GEMINI_API_KEY: 'test-key',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    ASSISTANT_TIMEZONE: 'Asia/Kolkata',
    GEMINI_FETCH: fetchFn,
  };
}

function makeScope(): ChatScope {
  return {
    primaryChatJid: CHAT,
    chatJids: [CHAT],
    isGroup: true,
    archiveSinceMs: 0,
    labels: { chat: 'The Boys', sender: 'Santhosh', mentioned: [] },
    nowMs: NOW,
  };
}

function makeLive(): LiveChatContext {
  return {
    source: 'ring_buffer',
    messages: [
      { messageId: 'm1', senderJid: '120363000000000001@lid', senderName: 'Naveen', fromMe: false, text: 'We planned a trip on Monday.', timestampMs: NOW - 6 * 60_000 },
      { messageId: 'm2', senderJid: '120363000000000001@lid', senderName: 'Naveen', fromMe: false, text: 'This message was deleted.', timestampMs: NOW - 5 * 60_000 },
      { messageId: 'm3', senderJid: '120363000000000001@lid', senderName: 'Assistant', fromMe: false, text: '`WhatsApp AI`\n────────\nhello there', timestampMs: NOW - 4 * 60_000 },
      { messageId: 'm4', senderJid: '120363000000000001@lid', senderName: 'Naveen', fromMe: false, text: 'protocol:1', timestampMs: NOW - 3 * 60_000 },
      { messageId: 'm5', senderJid: CHAT, senderName: 'Santhosh', fromMe: true, text: '@ai summarise this', timestampMs: NOW - 2 * 60_000 },
      { messageId: 'm6', senderJid: '120363000000000001@lid', senderName: 'Naveen', fromMe: false, text: 'This message was deleted', timestampMs: NOW - 60_000 },
    ],
  };
}

describe('agent chat tool and loop', () => {
  it('reads the live snapshot and filters deleted/protocol rows', async () => {
    const { db } = createTestD1Database();
    const env = makeEnv(db);

    const result = await getChatTool(env, makeScope(), makeLive(), { limit: 10 });
    const messages = result.result.messages as Array<Record<string, unknown>>;
    const texts = messages.map((m) => m.text);
    expect(texts).toContain('We planned a trip on Monday.');
    expect(texts).not.toContain('This message was deleted.');
    expect(texts).not.toContain('This message was deleted');
    expect(texts).not.toContain('protocol:1');
    expect(messages.some((m) => m.text === 'hello there' && m.role === 'assistant')).toBe(true);
    expect(messages.some((m) => m.text === '@ai summarise this' && m.triggeredAi === true && m.aiPrompt === true)).toBe(true);
    expect(result.result.chat).toMatchObject({ title: 'The Boys', titleIsLabelNotPerson: true });
    expect((result.result.now as Record<string, unknown>).dayName).toBe('Friday');
    expect(result.result.source).toBe('ring_buffer');
  });

  it('replays thoughtSignature and answers after a get_chat call', async () => {
    const { db, rawDb } = createTestD1Database();
    const requests: Array<Record<string, unknown>> = [];
    const replies = [
      {
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              functionCall: { name: 'get_chat', args: { limit: 10 }, id: 'call_1' },
              thoughtSignature: 'sig-abc',
            }],
          },
          finishReason: 'STOP',
        }],
      },
      {
        candidates: [{
          content: { role: 'model', parts: [{ text: 'You planned a trip on Monday. 😎' }] },
          finishReason: 'STOP',
        }],
      },
    ];
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify(replies[requests.length - 1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const env = makeEnv(db, fetchFn);
    const outcome = await runGeminiAgent(env, makeScope(), 'summarise this', null, makeLive(), 'fun');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.replyText).toBe('You planned a trip on Monday. 😎');
    expect(outcome.toolsUsed).toEqual(['get_chat']);

    const second = requests[1];
    const contents = second.contents as Array<Record<string, unknown>>;
    const modelTurn = contents[1].parts as Array<Record<string, unknown>>;
    expect(modelTurn[0]).toMatchObject({ thoughtSignature: 'sig-abc' });
    const toolTurn = contents[2].parts as Array<Record<string, unknown>>;
    const response = toolTurn[0].functionResponse as Record<string, unknown>;
    expect(response.name).toBe('get_chat');
    const data = (response.response as Record<string, unknown>).data as Record<string, unknown>;
    const toolMessages = data.messages as Array<Record<string, unknown>>;
    expect(toolMessages.some((m) => m.text === 'hello there' && m.role === 'assistant')).toBe(true);

    const memory = rawDb.prepare('SELECT turns_json FROM ai_conversations WHERE chat_jid = ?').get(CHAT) as
      | { turns_json: string }
      | undefined;
    expect(memory?.turns_json).toContain('summarise this');
    expect(memory?.turns_json).toContain('You planned a trip on Monday.');
  });

  it('acknowledges bridge archive batches without writing chat rows when disabled', async () => {
    const { db, rawDb } = createTestD1Database();
    const env = { ...makeEnv(db), CHAT_ARCHIVE_DISABLED: 'true' };

    const result = await handleBridgeArchive(env, {
      instanceId: 'whatsapp-baileys-vm',
      revision: 0,
      events: [{
        id: 'archive-1',
        eventType: 'messages.upsert',
        timestampMs: NOW,
        chatJid: CHAT,
        actorJid: '120363000000000001@lid',
        messageId: 'm1',
        fromMe: false,
        payload: { text: 'this must not reach D1', senderName: 'Naveen' },
      }],
    });

    expect(result.status).toBe(200);
    expect(result.payload).toMatchObject({ ok: true, archived: 0, disabled: true });
    const count = rawDb.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number };
    expect(count.n).toBe(0);
  });
});
