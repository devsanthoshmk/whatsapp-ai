import { describe, expect, it } from 'vitest';
import { verifyBearerToken, verifyWebhookSignature } from '../src/auth';
import { ingestEvents } from '../src/ingest';
import type { Env } from '../src/types';

async function signPayload(secret: string, timestamp: string, rawBody: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const buf = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${rawBody}`));
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

describe('webhook auth', () => {
  it('accepts valid HMAC signature within replay window', async () => {
    const now = 1_700_000_000_000;
    const ts = String(now);
    const body = JSON.stringify({ events: [] });
    const sig = await signPayload('super-secret', ts, body);

    const res = await verifyWebhookSignature(body, ts, sig, 'super-secret', now + 1000);
    expect(res).toEqual({ ok: true });
  });

  it('rejects expired timestamps', async () => {
    const now = 1_700_000_000_000;
    const ts = String(now - 10 * 60 * 1000);
    const body = '{"events":[]}';
    const sig = await signPayload('super-secret', ts, body);

    const res = await verifyWebhookSignature(body, ts, sig, 'super-secret', now);
    expect(res.ok).toBe(false);
  });

  it('rejects tampered body', async () => {
    const now = 1_700_000_000_000;
    const ts = String(now);
    const sig = await signPayload('super-secret', ts, '{"events":[]}');

    const res = await verifyWebhookSignature('{"events":[1]}', ts, sig, 'super-secret', now);
    expect(res.ok).toBe(false);
  });

  it('validates bearer admin token', () => {
    expect(verifyBearerToken('Bearer abc123', 'abc123')).toBe(true);
    expect(verifyBearerToken('Bearer wrong', 'abc123')).toBe(false);
    expect(verifyBearerToken(null, 'abc123')).toBe(false);
  });
});

describe('ingestEvents', () => {
  it('batches normalized statements for messages, calls, groups, and connection updates', async () => {
    const recorded: Array<{ sql: string; args: unknown[] }> = [];
    const mockDb = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return { sql, args };
          },
        };
      },
      async batch(stmts: Array<{ sql: string; args: unknown[] }>) {
        recorded.push(...stmts);
        return stmts.map(() => ({ success: true }));
      },
    } as unknown as D1Database;

    const env = {
      DB: mockDb,
      WEBHOOK_SECRET: 's',
      ADMIN_TOKEN: 'a',
    } satisfies Env;

    const res = await ingestEvents(
      env,
      [
        {
          id: 'ev-msg-1',
          eventType: 'messages.upsert',
          timestampMs: 1_700_000_000_000,
          chatJid: '12345@g.us',
          actorJid: '919999@s.whatsapp.net',
          messageId: 'MSG1',
          fromMe: false,
          payload: {
            chatJid: '12345@g.us',
            senderJid: '919999@s.whatsapp.net',
            senderName: 'Alice',
            messageId: 'MSG1',
            messageType: 'text',
            textContent: 'hi',
          },
        },
        {
          id: 'ev-call-1',
          eventType: 'call',
          timestampMs: 1_700_000_005_000,
          chatJid: '919999@s.whatsapp.net',
          actorJid: '919999@s.whatsapp.net',
          messageId: 'CALL1',
          fromMe: false,
          payload: {
            callId: 'CALL1',
            callerJid: '919999@s.whatsapp.net',
            status: 'timeout',
            isVideo: false,
            isGroup: false,
          },
        },
        {
          id: 'ev-grp-1',
          eventType: 'group-participants.update',
          timestampMs: 1_700_000_010_000,
          chatJid: '12345@g.us',
          actorJid: '918888@s.whatsapp.net',
          payload: {
            groupJid: '12345@g.us',
            action: 'participant_add',
            participants: ['917777@s.whatsapp.net'],
          },
        },
      ],
      1_700_000_020_000,
    );

    expect(res.ingested).toBe(3);
    expect(res.statementsExecuted).toBe(recorded.length);
    expect(recorded.some((s) => s.sql.includes('INSERT OR IGNORE INTO events'))).toBe(true);
    expect(recorded.some((s) => s.sql.includes('INSERT INTO messages'))).toBe(true);
    expect(recorded.some((s) => s.sql.includes('INSERT OR IGNORE INTO calls'))).toBe(true);
    expect(recorded.some((s) => s.sql.includes('INSERT INTO group_events'))).toBe(true);
    expect(recorded.some((s) => s.sql.includes('INSERT INTO daily_usage'))).toBe(true);
  });
});
