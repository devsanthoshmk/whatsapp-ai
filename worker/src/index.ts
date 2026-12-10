import { verifyBearerToken, verifyWebhookSignature } from './auth';
import { checkDailyGuardrails, ingestEvents, utcDayKey } from './ingest';
import type { Env, NormalizedWebhookEvent, WebhookEnvelope } from './types';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function parseEnvelope(raw: unknown): NormalizedWebhookEvent[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<WebhookEnvelope> & Partial<NormalizedWebhookEvent>;
  if (Array.isArray(obj.events)) {
    return obj.events.filter(
      (ev): ev is NormalizedWebhookEvent =>
        !!ev &&
        typeof ev === 'object' &&
        typeof ev.id === 'string' &&
        typeof ev.eventType === 'string' &&
        typeof ev.payload === 'object' &&
        ev.payload !== null,
    );
  }
  if (typeof obj.id === 'string' && typeof obj.eventType === 'string' && obj.payload && typeof obj.payload === 'object') {
    return [obj as NormalizedWebhookEvent];
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'GET' && pathname === '/health') {
      const dayUtc = utcDayKey();
      const [conn, usage] = await Promise.all([
        env.DB.prepare('SELECT status, last_reason, self_jid, self_name, updated_at FROM connection_state WHERE id = ?')
          .bind('primary')
          .first(),
        env.DB.prepare('SELECT webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, updated_at FROM daily_usage WHERE day_utc = ?')
          .bind(dayUtc)
          .first(),
      ]);
      return json({
        ok: true,
        service: 'whatsapp-ai-worker',
        aiEnabled: false, // Step 2: Workers AI reply loop will be enabled in the next phase
        dayUtc,
        connection: conn ?? null,
        dailyUsage: usage ?? {
          webhook_requests: 0,
          events_ingested: 0,
          d1_writes_est: 0,
          ai_neurons_est: 0,
        },
      });
    }

    if (request.method === 'POST' && pathname === '/webhook/whatsapp') {
      const rawBody = await request.text();
      if (rawBody.length > 512 * 1024) {
        return json({ ok: false, error: 'Payload too large (max 512KB)' }, 413);
      }

      const authResult = await verifyWebhookSignature(
        rawBody,
        request.headers.get('X-Webhook-Timestamp'),
        request.headers.get('X-Webhook-Signature'),
        env.WEBHOOK_SECRET,
      );
      if (!authResult.ok) {
        return json({ ok: false, error: authResult.reason }, 401);
      }

      const guard = await checkDailyGuardrails(env);
      if (!guard.allowed) {
        return json(
          {
            ok: false,
            error: 'Daily free-tier guardrail reached; pausing writes until 00:00 UTC',
            guard,
          },
          429,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return json({ ok: false, error: 'Invalid JSON' }, 400);
      }

      const events = parseEnvelope(parsed);
      if (!events) {
        return json({ ok: false, error: 'Invalid webhook payload shape' }, 400);
      }
      if (events.length > 25) {
        return json({ ok: false, error: 'Batch size exceeds 25 events' }, 400);
      }

      const result = await ingestEvents(env, events);
      console.log(
        JSON.stringify({
          route: '/webhook/whatsapp',
          ingested: result.ingested,
          statementsExecuted: result.statementsExecuted,
          eventTypes: events.map((e) => e.eventType),
        }),
      );
      return json({ ok: true, ...result });
    }

    // Authenticated read endpoints to inspect stored chats, messages, calls, and events
    if (
      request.method === 'GET' &&
      (pathname === '/conversations' ||
        pathname.startsWith('/conversations/') ||
        pathname === '/events' ||
        pathname === '/calls')
    ) {
      if (!verifyBearerToken(request.headers.get('Authorization'), env.ADMIN_TOKEN)) {
        return json({ ok: false, error: 'Unauthorized' }, 401);
      }

      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '50') || 50, 1), 200);

      if (pathname === '/conversations') {
        const rows = await env.DB.prepare(
          `SELECT jid, chat_type, name, unread_count, last_message_at, message_count, updated_at
           FROM chats
           ORDER BY COALESCE(last_message_at, updated_at) DESC
           LIMIT ?`,
        )
          .bind(limit)
          .all();
        return json({ ok: true, conversations: rows.results });
      }

      if (pathname.startsWith('/conversations/')) {
        const jid = decodeURIComponent(pathname.slice('/conversations/'.length));
        const rows = await env.DB.prepare(
          `SELECT id, message_id, chat_jid, sender_jid, sender_name, from_me, message_type, text_content, quoted_message_id, media_meta_json, status, timestamp_ms, created_at
           FROM messages
           WHERE chat_jid = ?
           ORDER BY timestamp_ms DESC
           LIMIT ?`,
        )
          .bind(jid, limit)
          .all();
        return json({ ok: true, chatJid: jid, messages: rows.results });
      }

      if (pathname === '/calls') {
        const rows = await env.DB.prepare(
          `SELECT id, call_id, chat_jid, caller_jid, from_me, is_video, is_group, status, timestamp_ms, created_at
           FROM calls
           ORDER BY timestamp_ms DESC
           LIMIT ?`,
        )
          .bind(limit)
          .all();
        return json({ ok: true, calls: rows.results });
      }

      if (pathname === '/events') {
        const eventType = url.searchParams.get('type');
        const rows = eventType
          ? await env.DB.prepare(
              `SELECT id, event_type, chat_jid, actor_jid, message_id, from_me, timestamp_ms, payload_json, received_at
               FROM events
               WHERE event_type = ?
               ORDER BY timestamp_ms DESC
               LIMIT ?`,
            )
              .bind(eventType, limit)
              .all()
          : await env.DB.prepare(
              `SELECT id, event_type, chat_jid, actor_jid, message_id, from_me, timestamp_ms, payload_json, received_at
               FROM events
               ORDER BY timestamp_ms DESC
               LIMIT ?`,
            )
              .bind(limit)
              .all();
        return json({ ok: true, events: rows.results });
      }
    }

    return json({ ok: false, error: 'Not found' }, 404);
  },
};
