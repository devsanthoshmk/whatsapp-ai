import type { Env, NormalizedWebhookEvent } from './types';

function inferChatType(jid: string | null | undefined): string {
  if (!jid) return 'unknown';
  if (jid === 'status@broadcast') return 'status';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@broadcast')) return 'broadcast';
  if (jid.endsWith('@newsletter')) return 'newsletter';
  if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return 'dm';
  return 'unknown';
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asBoolInt(v: unknown): number {
  return v ? 1 : 0;
}

export function utcDayKey(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Checks whether today's UTC usage is still below our self-imposed free-tier guardrails
 * (defaults: 80,000 D1 writes/day vs 100k Cloudflare limit; 80,000 req/day vs 100k limit).
 */
export async function checkDailyGuardrails(
  env: Env,
  nowMs: number = Date.now(),
): Promise<{ allowed: boolean; dayUtc: string; writesUsed: number; requestsUsed: number }> {
  const maxWrites = Number(env.MAX_DAILY_D1_WRITES ?? '80000');
  const maxRequests = Number(env.MAX_DAILY_WEBHOOK_REQUESTS ?? '80000');
  const dayUtc = utcDayKey(nowMs);

  const row = await env.DB.prepare(
    'SELECT webhook_requests, d1_writes_est FROM daily_usage WHERE day_utc = ?',
  )
    .bind(dayUtc)
    .first<{ webhook_requests: number; d1_writes_est: number }>();

  const writesUsed = row?.d1_writes_est ?? 0;
  const requestsUsed = row?.webhook_requests ?? 0;
  const allowed = writesUsed < maxWrites && requestsUsed < maxRequests;

  return { allowed, dayUtc, writesUsed, requestsUsed };
}

/**
 * Converts a batch of normalized Baileys webhook events into idempotent D1 statements
 * and executes them in a single D1 batch.
 */
export async function ingestEvents(
  env: Env,
  events: NormalizedWebhookEvent[],
  nowMs: number = Date.now(),
): Promise<{ ingested: number; statementsExecuted: number }> {
  if (events.length === 0) {
    return { ingested: 0, statementsExecuted: 0 };
  }

  const stmts: D1PreparedStatement[] = [];
  const dayUtc = utcDayKey(nowMs);

  for (const ev of events) {
    const ts = asNumber(ev.timestampMs, nowMs);
    const chatJid = asString(ev.chatJid) ?? asString(ev.payload.chatJid);
    const actorJid = asString(ev.actorJid) ?? asString(ev.payload.actorJid);
    const messageId = asString(ev.messageId) ?? asString(ev.payload.messageId);
    const fromMe = ev.fromMe == null ? null : asBoolInt(ev.fromMe);
    const payloadJson = JSON.stringify(ev.payload);

    // 1. Always store the raw event first for complete auditability.
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO events
          (id, event_type, chat_jid, actor_jid, message_id, from_me, timestamp_ms, payload_json, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(ev.id, ev.eventType, chatJid, actorJid, messageId, fromMe, ts, payloadJson, nowMs),
    );

    // 2. Project into normalized domain tables based on eventType.
    switch (ev.eventType) {
      case 'messages.upsert': {
        if (!chatJid || !messageId) break;
        const msgKey = `${chatJid}:${messageId}`;
        const senderJid = asString(ev.payload.senderJid) ?? actorJid;
        const senderName = asString(ev.payload.senderName);
        const msgType = asString(ev.payload.messageType) ?? 'unknown';
        const textContent = asString(ev.payload.textContent);
        const quotedId = asString(ev.payload.quotedMessageId);
        const mediaMetaJson = ev.payload.mediaMeta ? JSON.stringify(ev.payload.mediaMeta) : null;
        const status = asString(ev.payload.status) ?? (fromMe ? 'server_ack' : 'received');

        stmts.push(
          env.DB.prepare(
            `INSERT INTO messages
              (id, message_id, chat_jid, sender_jid, sender_name, from_me, message_type, text_content, quoted_message_id, media_meta_json, status, timestamp_ms, raw_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               sender_name = COALESCE(excluded.sender_name, messages.sender_name),
               text_content = COALESCE(excluded.text_content, messages.text_content),
               status = COALESCE(excluded.status, messages.status),
               raw_json = excluded.raw_json,
               updated_at = excluded.updated_at`,
          ).bind(
            msgKey,
            messageId,
            chatJid,
            senderJid,
            senderName,
            fromMe ?? 0,
            msgType,
            textContent,
            quotedId,
            mediaMetaJson,
            status,
            ts,
            payloadJson,
            nowMs,
            nowMs,
          ),
        );

        stmts.push(
          env.DB.prepare(
            `INSERT INTO chats (jid, chat_type, name, last_message_at, message_count, updated_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(jid) DO UPDATE SET
               last_message_at = MAX(COALESCE(chats.last_message_at, 0), excluded.last_message_at),
               message_count = chats.message_count + 1,
               updated_at = excluded.updated_at`,
          ).bind(chatJid, inferChatType(chatJid), asString(ev.payload.chatName), ts, nowMs),
        );

        if (senderJid && senderName) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO contacts (jid, push_name, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(jid) DO UPDATE SET
                 push_name = COALESCE(excluded.push_name, contacts.push_name),
                 updated_at = excluded.updated_at`,
            ).bind(senderJid, senderName, nowMs),
          );
        }
        break;
      }

      case 'messages.update':
      case 'message-receipt.update': {
        if (!chatJid || !messageId) break;
        const msgKey = `${chatJid}:${messageId}`;
        const nextStatus = asString(ev.payload.status);
        const editedText = asString(ev.payload.editedText);
        if (nextStatus || editedText) {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages
               SET status = COALESCE(?, status),
                   text_content = COALESCE(?, text_content),
                   updated_at = ?
               WHERE id = ?`,
            ).bind(nextStatus, editedText, nowMs, msgKey),
          );
        }
        break;
      }

      case 'messages.delete': {
        if (chatJid && messageId) {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages SET status = 'deleted', updated_at = ? WHERE id = ?`,
            ).bind(nowMs, `${chatJid}:${messageId}`),
          );
        } else if (chatJid && ev.payload.all === true) {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages SET status = 'deleted', updated_at = ? WHERE chat_jid = ?`,
            ).bind(nowMs, chatJid),
          );
        }
        break;
      }

      case 'call': {
        const callId = asString(ev.payload.callId) ?? messageId ?? ev.id;
        const callerJid = asString(ev.payload.callerJid) ?? actorJid ?? chatJid ?? 'unknown';
        const callChatJid = chatJid ?? callerJid;
        const status = asString(ev.payload.status) ?? 'unknown';
        stmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO calls
              (id, call_id, chat_jid, caller_jid, from_me, is_video, is_group, status, timestamp_ms, raw_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            `${callId}:${status}`,
            callId,
            callChatJid,
            callerJid,
            fromMe ?? 0,
            asBoolInt(ev.payload.isVideo),
            asBoolInt(ev.payload.isGroup),
            status,
            ts,
            payloadJson,
            nowMs,
          ),
        );
        break;
      }

      case 'groups.upsert':
      case 'groups.update':
      case 'group-participants.update': {
        const groupJid = chatJid ?? asString(ev.payload.groupJid);
        if (!groupJid) break;
        const action = asString(ev.payload.action) ?? ev.eventType;
        const subject = asString(ev.payload.subject);
        const participantsJson = ev.payload.participants
          ? JSON.stringify(ev.payload.participants)
          : null;

        stmts.push(
          env.DB.prepare(
            `INSERT INTO group_events
              (group_jid, action, actor_jid, participants_json, subject, timestamp_ms, raw_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(groupJid, action, actorJid, participantsJson, subject, ts, payloadJson, nowMs),
        );

        if (subject) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO chats (jid, chat_type, name, updated_at)
               VALUES (?, 'group', ?, ?)
               ON CONFLICT(jid) DO UPDATE SET
                 name = COALESCE(excluded.name, chats.name),
                 updated_at = excluded.updated_at`,
            ).bind(groupJid, subject, nowMs),
          );
        }
        break;
      }

      case 'chats.upsert':
      case 'chats.update': {
        if (!chatJid) break;
        const name = asString(ev.payload.name);
        const unread = typeof ev.payload.unreadCount === 'number' ? ev.payload.unreadCount : null;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO chats (jid, chat_type, name, unread_count, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(jid) DO UPDATE SET
               name = COALESCE(excluded.name, chats.name),
               unread_count = COALESCE(?, chats.unread_count),
               updated_at = excluded.updated_at`,
          ).bind(chatJid, inferChatType(chatJid), name, unread ?? 0, nowMs, unread),
        );
        break;
      }

      case 'contacts.upsert':
      case 'contacts.update': {
        const jid = asString(ev.payload.jid) ?? actorJid ?? chatJid;
        if (!jid) break;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO contacts (jid, lid, phone, push_name, verified_name, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(jid) DO UPDATE SET
               lid = COALESCE(excluded.lid, contacts.lid),
               phone = COALESCE(excluded.phone, contacts.phone),
               push_name = COALESCE(excluded.push_name, contacts.push_name),
               verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
               updated_at = excluded.updated_at`,
          ).bind(
            jid,
            asString(ev.payload.lid),
            asString(ev.payload.phone),
            asString(ev.payload.pushName),
            asString(ev.payload.verifiedName),
            nowMs,
          ),
        );
        break;
      }

      case 'connection.update': {
        const status = asString(ev.payload.status) ?? 'unknown';
        stmts.push(
          env.DB.prepare(
            `INSERT INTO connection_state (id, status, last_reason, self_jid, self_name, qr_updated_at, updated_at)
             VALUES ('primary', ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               last_reason = COALESCE(excluded.last_reason, connection_state.last_reason),
               self_jid = COALESCE(excluded.self_jid, connection_state.self_jid),
               self_name = COALESCE(excluded.self_name, connection_state.self_name),
               qr_updated_at = COALESCE(excluded.qr_updated_at, connection_state.qr_updated_at),
               updated_at = excluded.updated_at`,
          ).bind(
            status,
            asString(ev.payload.lastReason),
            asString(ev.payload.selfJid),
            asString(ev.payload.selfName),
            ev.payload.hasQr ? nowMs : null,
            nowMs,
          ),
        );
        break;
      }

      default:
        break;
    }
  }

  // Track daily writes + requests for our self-imposed free-tier guardrails.
  const estimatedWrites = stmts.length + 1;
  stmts.push(
    env.DB.prepare(
      `INSERT INTO daily_usage (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, updated_at)
       VALUES (?, 1, ?, ?, 0, ?)
       ON CONFLICT(day_utc) DO UPDATE SET
         webhook_requests = daily_usage.webhook_requests + 1,
         events_ingested = daily_usage.events_ingested + excluded.events_ingested,
         d1_writes_est = daily_usage.d1_writes_est + excluded.d1_writes_est,
         updated_at = excluded.updated_at`,
    ).bind(dayUtc, events.length, estimatedWrites, nowMs),
  );

  await env.DB.batch(stmts);
  return { ingested: events.length, statementsExecuted: stmts.length };
}
