import {
  readRawBodyWithByteCap,
  verifyBearerToken,
  verifyBridgeV2Signature,
  verifyWebhookSignature,
} from './auth';
import {
  handleBridgeArchive,
  handleBridgeConfig,
  handleJobsPrepare,
  handleJobsRun,
  handleJobsStatus,
  runScheduledCleanup,
} from './assistant';
import { checkDailyGuardrails, ingestEvents, utcDayKey } from './ingest';
import {
  BRIDGE_V2_BODY_CAPS,
  type BridgeArchiveRequest,
  type BridgeConfigRequest,
  type Env,
  type JobsPrepareRequest,
  type JobsRunRequest,
  type JobsStatusRequest,
  type NormalizedWebhookEvent,
  type WebhookEnvelope,
} from './types';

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
  if (
    typeof obj.id === 'string' &&
    typeof obj.eventType === 'string' &&
    obj.payload &&
    typeof obj.payload === 'object'
  ) {
    return [obj as NormalizedWebhookEvent];
  }
  return null;
}

function extractBridgeV2Headers(headers: Headers): {
  timestamp: string | null;
  signature: string | null;
} {
  const hasWebhookHeaders =
    headers.has('X-Webhook-Timestamp') || headers.has('X-Webhook-Signature');
  if (hasWebhookHeaders) {
    return {
      timestamp: headers.get('X-Webhook-Timestamp'),
      signature: headers.get('X-Webhook-Signature'),
    };
  }
  return {
    timestamp: headers.get('X-Bridge-Timestamp'),
    signature: headers.get('X-Bridge-Signature'),
  };
}

async function parseAndVerifyBridgeV2<T extends Record<string, unknown>>(
  request: Request,
  pathname: string,
  maxBytes: number,
  secret: string,
): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  const readRes = await readRawBodyWithByteCap(request, maxBytes);
  if (!readRes.ok) {
    return { ok: false, response: json({ ok: false, error: readRes.error }, readRes.status) };
  }

  const { timestamp, signature } = extractBridgeV2Headers(request.headers);
  const authResult = await verifyBridgeV2Signature(
    request.method,
    pathname,
    readRes.rawBytes,
    timestamp,
    signature,
    secret,
  );
  if (!authResult.ok) {
    return { ok: false, response: json({ ok: false, error: authResult.reason }, 401) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.rawBody);
  } catch {
    return { ok: false, response: json({ ok: false, error: 'Invalid JSON' }, 400) };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: json({ ok: false, error: 'Invalid JSON object' }, 400) };
  }

  return { ok: true, body: parsed as T };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'GET' && pathname === '/health') {
      const dayUtc = utcDayKey();
      const [conn, usage] = await Promise.all([
        env.DB.prepare(
          'SELECT status, last_reason, self_jid, self_name, updated_at FROM connection_state WHERE id = ?',
        )
          .bind('primary')
          .first(),
        env.DB.prepare(
          'SELECT webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at FROM daily_usage WHERE day_utc = ?',
        )
          .bind(dayUtc)
          .first(),
      ]);
      return json({
        ok: true,
        service: 'whatsapp-ai-worker',
        aiEnabled: env.AI_ENABLED === 'true',
        mediaEnabled: env.AI_MEDIA_ENABLED === 'true',
        dayUtc,
        connection: conn ?? null,
        dailyUsage: usage ?? {
          webhook_requests: 0,
          events_ingested: 0,
          d1_writes_est: 0,
          ai_neurons_est: 0,
          archive_events: 0,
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

      if (env.CHAT_ARCHIVE_DISABLED === 'true') {
        // Legacy Phase 1 ingest is acknowledged but not persisted. Chat content
        // is read live from the bridge; D1 stores AI state only.
        return json({ ok: true, ingested: 0, statementsExecuted: 0, disabled: true });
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

    // Phase 2 V2 Bridge endpoints
    if (request.method === 'POST' && pathname === '/bridge/v2/config') {
      const verified = await parseAndVerifyBridgeV2<BridgeConfigRequest & Record<string, unknown>>(
        request,
        pathname,
        BRIDGE_V2_BODY_CAPS['/bridge/v2/config'],
        env.WEBHOOK_SECRET,
      );
      if (!verified.ok) return verified.response;
      const res = await handleBridgeConfig(env, verified.body);
      return json(res.payload, res.status);
    }

    if (request.method === 'POST' && pathname === '/bridge/v2/archive') {
      const verified = await parseAndVerifyBridgeV2<BridgeArchiveRequest & Record<string, unknown>>(
        request,
        pathname,
        BRIDGE_V2_BODY_CAPS['/bridge/v2/archive'],
        env.WEBHOOK_SECRET,
      );
      if (!verified.ok) return verified.response;
      const res = await handleBridgeArchive(env, verified.body);
      return json(res.payload, res.status);
    }

    if (request.method === 'POST' && pathname === '/bridge/v2/jobs/prepare') {
      const verified = await parseAndVerifyBridgeV2<JobsPrepareRequest & Record<string, unknown>>(
        request,
        pathname,
        BRIDGE_V2_BODY_CAPS['/bridge/v2/jobs/prepare'],
        env.WEBHOOK_SECRET,
      );
      if (!verified.ok) return verified.response;
      const res = await handleJobsPrepare(env, verified.body);
      return json(res.payload, res.status);
    }

    if (request.method === 'POST' && pathname === '/bridge/v2/jobs/run') {
      const verified = await parseAndVerifyBridgeV2<JobsRunRequest & Record<string, unknown>>(
        request,
        pathname,
        BRIDGE_V2_BODY_CAPS['/bridge/v2/jobs/run'],
        env.WEBHOOK_SECRET,
      );
      if (!verified.ok) return verified.response;
      const res = await handleJobsRun(env, verified.body);
      return json(res.payload, res.status);
    }

    if (request.method === 'POST' && pathname === '/bridge/v2/jobs/status') {
      const verified = await parseAndVerifyBridgeV2<JobsStatusRequest & Record<string, unknown>>(
        request,
        pathname,
        BRIDGE_V2_BODY_CAPS['/bridge/v2/jobs/status'],
        env.WEBHOOK_SECRET,
      );
      if (!verified.ok) return verified.response;
      const res = await handleJobsStatus(env, verified.body);
      return json(res.payload, res.status);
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

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const summary = await runScheduledCleanup(env, controller.scheduledTime || Date.now());
    console.log(JSON.stringify({ route: 'scheduled', ...summary }));
  },
};
