import {
  ASSISTANT_LIMITS,
  type BridgeArchiveEvent,
  type Env,
  type NormalizedWebhookEvent,
} from './types';

const utf8Encoder = new TextEncoder();

export function inferChatType(jid: string | null | undefined): string {
  if (!jid) return 'unknown';
  if (jid === 'status@broadcast') return 'status';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@broadcast')) return 'broadcast';
  if (jid.endsWith('@newsletter')) return 'newsletter';
  if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return 'dm';
  return 'unknown';
}

export function normalizeJid(jid: string | null | undefined): string | null {
  if (typeof jid !== 'string') return null;
  const trimmed = jid.trim();
  if (!trimmed) return null;
  const userMatch = /^([^:@\s]+)(?::\d+)?@(s\.whatsapp\.net|lid)$/i.exec(trimmed);
  if (userMatch) {
    return `${userMatch[1]}@${userMatch[2].toLowerCase()}`;
  }
  const domainMatch = /^([^@\s]+)@(g\.us|broadcast|newsletter)$/i.exec(trimmed);
  if (domainMatch) {
    return `${domainMatch[1]}@${domainMatch[2].toLowerCase()}`;
  }
  return trimmed;
}

export function isSupportedChatJid(jid: string | null | undefined): boolean {
  if (!jid) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid') || jid.endsWith('@g.us');
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) return '';
  if (utf8Encoder.encode(input).byteLength <= maxBytes) return input;
  let bytes = 0;
  let out = '';
  for (const ch of input) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

export function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function asBoolInt(v: unknown): number {
  return v ? 1 : 0;
}

export function utcDayKey(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function compactMediaMetaJson(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object') return null;
  const src = meta as Record<string, unknown>;
  const compact: Record<string, string | number | boolean> = {};
  const strKeys = ['mimetype', 'fileName'] as const;
  const numKeys = ['fileLength', 'seconds', 'width', 'height'] as const;
  const boolKeys = ['ptt', 'gifPlayback', 'isAnimated'] as const;

  for (const k of strKeys) {
    if (typeof src[k] === 'string' && src[k].length > 0) {
      compact[k] = truncateUtf8Bytes(src[k], 160);
    }
  }
  for (const k of numKeys) {
    if (typeof src[k] === 'number' && Number.isFinite(src[k])) {
      compact[k] = src[k];
    }
  }
  for (const k of boolKeys) {
    if (typeof src[k] === 'boolean') {
      compact[k] = src[k];
    }
  }

  if (Object.keys(compact).length === 0) return null;
  const serialized = JSON.stringify(compact);
  return utf8Encoder.encode(serialized).byteLength <= 512 ? serialized : null;
}

/**
 * Checks whether today's UTC usage is still below our self-imposed free-tier guardrails.
 */
export async function checkDailyGuardrails(
  env: Env,
  nowMs: number = Date.now(),
): Promise<{ allowed: boolean; dayUtc: string; writesUsed: number; requestsUsed: number }> {
  const maxWrites = Number(env.MAX_DAILY_D1_WRITES ?? '30000');
  const maxRequests = Number(env.MAX_DAILY_WEBHOOK_REQUESTS ?? '10000');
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
 * and executes them in a single D1 batch (Phase 1 /webhook/whatsapp).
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

export interface ArchivePolicyDecision {
  effectiveAllowed: boolean;
  archiveSinceMs: number;
}

export type ArchivePolicyResolver = (
  chatJid: string,
  aliases?: string[],
) => Promise<ArchivePolicyDecision>;

export type ArchiveV2Result =
  | {
      ok: true;
      archived: number;
      skipped: number;
      reservedWrites: number;
      rowsWritten: number;
      revision: number;
    }
  | {
      ok: false;
      status: number;
      errorCode: string;
      error: string;
      revision: number;
    };

/**
 * Compact V2 archive ingestion for allowlisted chats only (`capture_v2 = 1`, `raw_json = '{}'`,
 * 1,024 UTF-8 byte cap on text_content, text cleared to NULL on delete), bounded by 2,000 events/day
 * with atomic conservative write reservation (12/event + 1 accounting) and `meta.rows_written` reconciliation.
 */
export async function ingestArchiveV2(
  env: Env,
  events: BridgeArchiveEvent[],
  resolvePolicy: ArchivePolicyResolver,
  revision: number,
  nowMs: number = Date.now(),
): Promise<ArchiveV2Result> {
  if (events.length === 0) {
    return {
      ok: true,
      archived: 0,
      skipped: 0,
      reservedWrites: 0,
      rowsWritten: 0,
      revision,
    };
  }

  const stmts: D1PreparedStatement[] = [];
  let archivedCount = 0;
  let skippedCount = 0;

  for (const ev of events) {
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    const rawChatJid =
      asString(ev.chatJid) ??
      asString(payload.chatJid) ??
      asString(payload.groupJid) ??
      asString(payload.chatId);
    const chatJid = normalizeJid(rawChatJid);

    if (!chatJid || !isSupportedChatJid(chatJid)) {
      skippedCount++;
      continue;
    }

    const rawAliases = Array.isArray(ev.chatAliases)
      ? ev.chatAliases
      : Array.isArray(payload.chatAliases)
        ? (payload.chatAliases as string[])
        : undefined;
    const policy = await resolvePolicy(chatJid, rawAliases);
    if (!policy.effectiveAllowed) {
      skippedCount++;
      continue;
    }

    const ts = asNumber(ev.timestampMs, asNumber(payload.timestampMs, nowMs));
    const eventType = ev.eventType;
    const isDeleteEvent = eventType === 'messages.delete' || eventType === 'delete';

    if (!isDeleteEvent && policy.archiveSinceMs > 0 && ts < policy.archiveSinceMs) {
      skippedCount++;
      continue;
    }

    const actorJid = normalizeJid(
      asString(ev.actorJid) ?? asString(payload.actorJid) ?? asString(payload.senderJid),
    );
    const messageId = asString(ev.messageId) ?? asString(payload.messageId);
    const fromMe =
      ev.fromMe != null
        ? asBoolInt(ev.fromMe)
        : payload.fromMe != null
          ? asBoolInt(payload.fromMe)
          : null;

    const beforeLen = stmts.length;

    switch (eventType) {
      case 'messages.upsert':
      case 'message': {
        if (!messageId) break;
        const msgKey = `${chatJid}:${messageId}`;
        const senderJid = normalizeJid(asString(payload.senderJid)) ?? actorJid;
        const senderName = asString(payload.senderName);
        const msgType = asString(payload.messageType) ?? 'unknown';
        const rawText = asString(payload.textContent);
        const textContent =
          rawText !== null
            ? truncateUtf8Bytes(rawText, ASSISTANT_LIMITS.MAX_ARCHIVE_TEXT_BYTES)
            : null;
        const quotedId = asString(payload.quotedMessageId);
        const mediaMetaJson = compactMediaMetaJson(payload.mediaMeta);
        const status = asString(payload.status) ?? (fromMe ? 'server_ack' : 'received');

        stmts.push(
          env.DB.prepare(
            `INSERT INTO messages
              (id, message_id, chat_jid, sender_jid, sender_name, from_me, message_type, text_content, quoted_message_id, media_meta_json, status, timestamp_ms, raw_json, created_at, updated_at, capture_v2)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 1)
             ON CONFLICT(id) DO UPDATE SET
               sender_name = COALESCE(excluded.sender_name, messages.sender_name),
               text_content = CASE
                 WHEN messages.status = 'deleted' THEN NULL
                 ELSE COALESCE(excluded.text_content, messages.text_content)
               END,
               status = CASE
                 WHEN messages.status = 'deleted' THEN 'deleted'
                 ELSE COALESCE(excluded.status, messages.status)
               END,
               raw_json = '{}',
               updated_at = excluded.updated_at,
               capture_v2 = 1`,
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
            nowMs,
            nowMs,
          ),
        );

        stmts.push(
          env.DB.prepare(
            `INSERT INTO chats (jid, chat_type, name, last_message_at, message_count, updated_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(jid) DO UPDATE SET
               name = COALESCE(excluded.name, chats.name),
               last_message_at = MAX(COALESCE(chats.last_message_at, 0), excluded.last_message_at),
               message_count = chats.message_count + 1,
               updated_at = excluded.updated_at`,
          ).bind(chatJid, inferChatType(chatJid), asString(payload.chatName), ts, nowMs),
        );

        const senderLid = normalizeJid(asString(payload.senderLid));
        const senderPhone = asString(payload.senderPhone);
        if (senderJid && (senderName || senderLid || senderPhone)) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO contacts (jid, lid, phone, push_name, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(jid) DO UPDATE SET
                 lid = COALESCE(excluded.lid, contacts.lid),
                 phone = COALESCE(excluded.phone, contacts.phone),
                 push_name = COALESCE(excluded.push_name, contacts.push_name),
                 updated_at = excluded.updated_at`,
            ).bind(senderJid, senderLid, senderPhone, senderName, nowMs),
          );
        }
        break;
      }

      case 'messages.update':
      case 'messages.edit':
      case 'edit': {
        if (!messageId) break;
        const msgKey = `${chatJid}:${messageId}`;
        const nextStatus = asString(payload.status);
        const rawEdited = typeof payload.editedText === 'string' ? payload.editedText : null;
        if (nextStatus === 'deleted') {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages
               SET status = 'deleted',
                   text_content = NULL,
                   media_meta_json = NULL,
                   raw_json = '{}',
                   updated_at = ?
               WHERE id = ?`,
            ).bind(nowMs, msgKey),
          );
        } else if (rawEdited !== null || nextStatus === 'edited') {
          const editedText =
            rawEdited !== null
              ? truncateUtf8Bytes(rawEdited, ASSISTANT_LIMITS.MAX_ARCHIVE_TEXT_BYTES)
              : null;
          stmts.push(
            env.DB.prepare(
              `UPDATE messages
               SET status = CASE WHEN status = 'deleted' THEN 'deleted' ELSE COALESCE(?, 'edited') END,
                   text_content = CASE WHEN status = 'deleted' THEN NULL ELSE COALESCE(?, text_content) END,
                   raw_json = '{}',
                   updated_at = ?,
                   capture_v2 = 1
               WHERE id = ?`,
            ).bind(nextStatus, editedText, nowMs, msgKey),
          );
        }
        break;
      }

      case 'messages.delete':
      case 'delete': {
        if (messageId) {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages
               SET status = 'deleted',
                   text_content = NULL,
                   media_meta_json = NULL,
                   raw_json = '{}',
                   updated_at = ?
               WHERE id = ?`,
            ).bind(nowMs, `${chatJid}:${messageId}`),
          );
        } else if (payload.all === true) {
          stmts.push(
            env.DB.prepare(
              `UPDATE messages
               SET status = 'deleted',
                   text_content = NULL,
                   media_meta_json = NULL,
                   raw_json = '{}',
                   updated_at = ?
               WHERE chat_jid = ?`,
            ).bind(nowMs, chatJid),
          );
        }
        break;
      }

      case 'call': {
        const callId = asString(payload.callId) ?? messageId ?? asString(ev.id);
        if (!callId) break;
        const callerJid = normalizeJid(asString(payload.callerJid)) ?? actorJid ?? chatJid;
        const status = asString(payload.status) ?? 'unknown';
        const callRowId = `v2:${chatJid}:${callId}:${status}`;

        stmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO calls
              (id, call_id, chat_jid, caller_jid, from_me, is_video, is_group, status, timestamp_ms, raw_json, created_at, capture_v2)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, 1)`,
          ).bind(
            callRowId,
            callId,
            chatJid,
            callerJid,
            fromMe ?? 0,
            asBoolInt(payload.isVideo),
            asBoolInt(payload.isGroup),
            status,
            ts,
            nowMs,
          ),
        );
        break;
      }

      case 'groups.upsert':
      case 'groups.update':
      case 'group-participants.update':
      case 'group_event': {
        const groupJid = chatJid;
        if (!groupJid.endsWith('@g.us')) break;
        const action = asString(payload.action) ?? eventType;
        const subject = asString(payload.subject);
        const participantsJson = Array.isArray(payload.participants)
          ? JSON.stringify(payload.participants)
          : null;
        const captureId =
          asString(ev.captureId) ??
          asString(payload.captureId) ??
          asString(ev.id) ??
          `${groupJid}:${action}:${ts}`;

        stmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO group_events
              (group_jid, action, actor_jid, participants_json, subject, timestamp_ms, raw_json, created_at, capture_v2, capture_id)
             VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 1, ?)`,
          ).bind(
            groupJid,
            action,
            actorJid,
            participantsJson,
            subject,
            ts,
            nowMs,
            captureId,
          ),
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

      default:
        break;
    }

    if (stmts.length > beforeLen) {
      archivedCount++;
    } else {
      skippedCount++;
    }
  }

  if (archivedCount === 0) {
    return {
      ok: true,
      archived: 0,
      skipped: skippedCount,
      reservedWrites: 0,
      rowsWritten: 0,
      revision,
    };
  }

  const dayUtc = utcDayKey(nowMs);
  const maxD1Writes = Number(env.MAX_DAILY_D1_WRITES ?? '30000');
  const maxRequests = Number(env.MAX_DAILY_WEBHOOK_REQUESTS ?? '10000');
  const reservedWrites =
    archivedCount * ASSISTANT_LIMITS.ARCHIVE_WRITES_PER_EVENT +
    ASSISTANT_LIMITS.ARCHIVE_ACCOUNTING_WRITES;

  await env.DB.prepare(
    `INSERT OR IGNORE INTO daily_usage
      (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
     VALUES (?, 0, 0, 0, 0, 0, ?)`,
  )
    .bind(dayUtc, nowMs)
    .run();

  const reserveResult = await env.DB.prepare(
    `UPDATE daily_usage
     SET webhook_requests = webhook_requests + 1,
         archive_events = archive_events + ?,
         d1_writes_est = d1_writes_est + ?,
         updated_at = ?
     WHERE day_utc = ?
       AND archive_events + ? <= ?
       AND d1_writes_est + ? <= ?
       AND webhook_requests + 1 <= ?`,
  )
    .bind(
      archivedCount,
      reservedWrites,
      nowMs,
      dayUtc,
      archivedCount,
      ASSISTANT_LIMITS.ARCHIVE_EVENTS_DAILY,
      reservedWrites,
      maxD1Writes,
      maxRequests,
    )
    .run();

  if ((reserveResult.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 429,
      errorCode: 'ARCHIVE_QUOTA_EXCEEDED',
      error: 'Daily archive event or D1 write quota exceeded',
      revision,
    };
  }

  let results: D1Result[];
  try {
    results = await env.DB.batch(stmts);
  } catch (err) {
    await env.DB.prepare(
      `UPDATE daily_usage
       SET webhook_requests = MAX(0, webhook_requests - 1),
           archive_events = MAX(0, archive_events - ?),
           d1_writes_est = MAX(0, d1_writes_est - ?),
           updated_at = ?
       WHERE day_utc = ?`,
    )
      .bind(archivedCount, reservedWrites, nowMs, dayUtc)
      .run()
      .catch(() => {});
    throw err;
  }

  const hasRowsWritten = results.some((r) => typeof r?.meta?.rows_written === 'number');
  const batchRowsWritten = hasRowsWritten
    ? results.reduce(
        (sum, r) => sum + (typeof r?.meta?.rows_written === 'number' ? r.meta.rows_written : 0),
        0,
      )
    : reservedWrites - 2;
  const actualWrites = batchRowsWritten + 2; // reserve UPDATE + reconcile UPDATE
  const writesDelta = hasRowsWritten ? actualWrites - reservedWrites : 0;

  await env.DB.prepare(
    `UPDATE daily_usage
     SET events_ingested = events_ingested + ?,
         d1_writes_est = MAX(0, d1_writes_est + ?),
         updated_at = ?
     WHERE day_utc = ?`,
  )
    .bind(archivedCount, writesDelta, nowMs, dayUtc)
    .run();

  return {
    ok: true,
    archived: archivedCount,
    skipped: skippedCount,
    reservedWrites,
    rowsWritten: actualWrites,
    revision,
  };
}
