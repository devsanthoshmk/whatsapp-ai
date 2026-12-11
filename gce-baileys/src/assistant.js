import fsSync from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateMessageIDV2, proto } from '@whiskeysockets/baileys';
import { HistoryBackfill, extractBackfillText } from './history-backfill.js';
import { extractMediaAttachment, inspectMediaTarget, MediaError } from './media.js';
import {
  deterministicId,
  extractMessageDetails,
  isIgnoredChatJid,
  isViewOnceOrEphemeral,
  normalizeJid,
  normalizeMessagesUpdate,
  normalizePolicyJid,
  normalizeCalls,
  toEpochMs,
  truncateUtf8,
  unwrapSafeMessageContent,
} from './normalize.js';
import { postSignedV2Json } from './webhook.js';

export const DEFAULT_AI_STATE_DB = '/var/lib/whatsapp-baileys/assistant.sqlite';
export const DEFAULT_EGRESS_STATE_DIR = '/var/lib/whatsapp-egress';

function currentPacificMonth(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date(nowMs));
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return `${year}-${month}`;
}

function mapAttachmentMetaForWorker(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const kind =
    meta.kind === 'sticker'
      ? 'image'
      : meta.kind === 'pdf' || meta.kind === 'text'
        ? 'document'
        : meta.kind;
  return { ...meta, kind };
}

function mapMediaPayloadForWorker(extracted) {
  if (!extracted || typeof extracted !== 'object') return null;
  const kind =
    extracted.kind === 'sticker'
      ? 'image'
      : extracted.kind === 'pdf' || extracted.kind === 'text'
        ? 'document'
        : extracted.kind;
  return {
    kind,
    mimetype: extracted.mimetype ?? null,
    dataUrl: extracted.dataUrl ?? null,
    base64: extracted.base64 ?? null,
    textContent: extracted.textContent ?? extracted.text ?? null,
    fileName: extracted.fileName ?? null,
  };
}

export const ASSISTANT_LIMITS = {
  BOT_RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
  CONFIG_SYNC_INTERVAL_MS: 60 * 1000,
  CONFIG_STALE_MS: 15 * 60 * 1000,
  LIVE_PAST_WINDOW_MS: 2 * 60 * 1000,
  LIVE_FUTURE_WINDOW_MS: 30 * 1000,
  RING_MAX_PER_CHAT: 50,
  RING_MAX_CHATS: 100,
  RING_TTL_MS: 24 * 60 * 60 * 1000,
  RING_MAX_BYTES: 8 * 1024 * 1024,
  RING_SNAPSHOT_BYTES: 16 * 1024,
  LIVE_CACHE_MAX_PER_CHAT: 300,
  LIVE_CACHE_MAX_CHATS: 100,
  LIVE_CACHE_RETENTION_MS: 14 * 24 * 60 * 60 * 1000,
  QUOTED_MAX_TEXT_BYTES: 2048,
  QUOTED_MAX_SENDER_BYTES: 128,
  LABEL_MAX_BYTES: 100,
  CHAT_NAME_MAX_BYTES: 120,
  MAX_MENTIONED_NAMES: 5,
  GROUP_METADATA_TTL_MS: 5 * 60 * 1000,
  GROUP_METADATA_MAX_CHATS: 50,
  ARCHIVE_MAX_TEXT_BYTES: 1024,
  ARCHIVE_MAX_BATCH_EVENTS: 20,
  ARCHIVE_MAX_BATCH_BYTES: 32 * 1024,
  ARCHIVE_MAX_QUEUE: 500,
  PREPARE_TIMEOUT_MS: 15_000,
  RUN_TIMEOUT_MS: 75_000,
  STATUS_TIMEOUT_MS: 15_000,
  CONFIG_TIMEOUT_MS: 15_000,
  ARCHIVE_TIMEOUT_MS: 15_000,
  STATUS_RECOVERY_DELAYS_MS: [3000, 8000, 20000, 45000],
  TYPING_DELAY_MS: 2000,
  PROGRESS_DELAY_MS: 1500,
  MAX_CONCURRENT_JOBS: 2,
  MAX_CONCURRENT_PER_CHAT: 1,
  MAX_CONCURRENT_MEDIA: 1,
  RECOVERABLE_JOB_AGE_MS: 15 * 60 * 1000,
};

const MOON_PHASES = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'];
const AI_REPLY_HEADER = '`WhatsApp AI`\n────────\n';
const AI_TRIGGER_REGEX = /^(?:!ai|\/?@ai(?:-s)?)(?:\s|$)/i;
const AMBIGUOUS_MENTION = Symbol('AMBIGUOUS_MENTION');

function sanitizeLabel(value, maxBytes = ASSISTANT_LIMITS.LABEL_MAX_BYTES) {
  if (typeof value !== 'string') return null;
  const collapsed = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return truncateUtf8(collapsed, maxBytes) || null;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Converts common Markdown reply syntax into WhatsApp-native formatting while preserving code blocks.
 */
export function formatWhatsAppReply(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text.replace(/\r\n?/g, '\n');

  const codeTokens = [];
  const holdCode = (snippet) => {
    const idx = codeTokens.length;
    codeTokens.push(snippet);
    return `\u0000WACODE${idx}\u0000`;
  };

  out = out.replace(/```[\s\S]*?```/g, (m) => holdCode(m));
  out = out.replace(/`[^`\n]+`/g, (m) => holdCode(m));

  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_m, label, url) => {
    const cleanLabel = label.trim();
    const cleanUrl = url.trim();
    if (!cleanLabel || cleanLabel === cleanUrl) return cleanUrl;
    return `${cleanLabel} (${cleanUrl})`;
  });

  const BOLD_OPEN = '\u0000WABOLDOPEN\u0000';
  const BOLD_CLOSE = '\u0000WABOLDCLOSE\u0000';

  out = out.replace(/~~([^\s~](?:[^\n]*?[^\s~])?)~~/g, '~$1~');
  out = out.replace(/\*\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*\*/g, `_${BOLD_OPEN}$1${BOLD_CLOSE}_`);
  out = out.replace(/\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*/g, `${BOLD_OPEN}$1${BOLD_CLOSE}`);
  out = out.replace(
    /(?<![\p{L}\p{N}_])__([^\s_](?:[^\n]*?[^\s_])?)__(?![\p{L}\p{N}_])/gu,
    `${BOLD_OPEN}$1${BOLD_CLOSE}`,
  );
  out = out.replace(/^([ \t]*)\*[ \t]+/gm, '$1- ');
  out = out.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_m, heading) => {
    const stripped = heading.replaceAll(BOLD_OPEN, '').replaceAll(BOLD_CLOSE, '').trim();
    return stripped ? `${BOLD_OPEN}${stripped}${BOLD_CLOSE}` : '';
  });
  out = out.replace(/(?<!\*)\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, '_$1_');

  out = out.replaceAll(BOLD_OPEN, '*').replaceAll(BOLD_CLOSE, '*');
  out = out.replace(/\u0000WACODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] ?? '');

  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Counting semaphore for bounding concurrent global and media jobs.
 */
class AsyncSemaphore {
  constructor(maxConcurrent) {
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
    this.waiters = [];
  }

  async acquire() {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.makeRelease();
    }
    await new Promise((resolve) => {
      this.waiters.push(resolve);
    });
    return this.makeRelease();
  }

  makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    };
  }
}

/**
 * Per-key mutex enforcing max 1 concurrent job per canonical chat JID.
 */
class KeyedMutex {
  constructor() {
    this.semaphores = new Map();
    this.pendingCounts = new Map();
  }

  async acquire(key) {
    let sem = this.semaphores.get(key);
    if (!sem) {
      sem = new AsyncSemaphore(1);
      this.semaphores.set(key, sem);
    }
    this.pendingCounts.set(key, (this.pendingCounts.get(key) ?? 0) + 1);

    const releaseSem = await sem.acquire();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseSem();
      const remaining = (this.pendingCounts.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.pendingCounts.delete(key);
        this.semaphores.delete(key);
      } else {
        this.pendingCounts.set(key, remaining);
      }
    };
  }
}

/**
 * VM-memory-only ring buffer for recent chat messages (never persisted to disk).
 */
export class RingBufferStore {
  constructor({
    maxPerChat = ASSISTANT_LIMITS.RING_MAX_PER_CHAT,
    maxChats = ASSISTANT_LIMITS.RING_MAX_CHATS,
    ttlMs = ASSISTANT_LIMITS.RING_TTL_MS,
    maxTotalBytes = ASSISTANT_LIMITS.RING_MAX_BYTES,
  } = {}) {
    this.maxPerChat = maxPerChat;
    this.maxChats = maxChats;
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
    this.chats = new Map(); // chatJid -> { messages: Array, bytes: number }
    this.totalBytes = 0;
  }

  estimateEntryBytes(entry) {
    return (
      Buffer.byteLength(entry.text ?? '', 'utf8') +
      Buffer.byteLength(entry.senderName ?? '', 'utf8') +
      Buffer.byteLength(entry.senderJid ?? '', 'utf8') +
      Buffer.byteLength(entry.messageId ?? '', 'utf8') +
      64
    );
  }

  pruneExpired(nowMs = Date.now()) {
    const cutoff = nowMs - this.ttlMs;
    for (const [chatJid, bucket] of this.chats) {
      let hasExpired = false;
      for (const msg of bucket.messages) {
        if (msg.timestampMs < cutoff) {
          hasExpired = true;
          break;
        }
      }
      if (hasExpired) {
        const kept = [];
        for (const msg of bucket.messages) {
          if (msg.timestampMs < cutoff) {
            bucket.bytes -= msg.bytes;
            this.totalBytes -= msg.bytes;
          } else {
            kept.push(msg);
          }
        }
        bucket.messages = kept;
      }
      if (bucket.messages.length === 0) {
        this.chats.delete(chatJid);
      }
    }
  }

  record({ chatJid, messageId, senderJid, senderName, fromMe, text, timestampMs, nowMs = Date.now() }) {
    if (!chatJid || typeof text !== 'string' || text.trim().length === 0) return;
    if (timestampMs < nowMs - this.ttlMs) return;

    this.pruneExpired(nowMs);

    let bucket = this.chats.get(chatJid);
    if (!bucket) {
      bucket = { messages: [], bytes: 0 };
    } else {
      // Refresh LRU position
      this.chats.delete(chatJid);
    }
    this.chats.set(chatJid, bucket);

    if (messageId && bucket.messages.some((m) => m.messageId === messageId)) {
      return;
    }

    const storedText = truncateUtf8(text, this.maxTotalBytes);
    const entry = {
      messageId: messageId ?? null,
      senderJid: senderJid ?? null,
      senderName: senderName ?? null,
      fromMe: Boolean(fromMe),
      text: storedText,
      timestampMs,
      bytes: 0,
    };
    entry.bytes = this.estimateEntryBytes(entry);

    if (entry.bytes > this.maxTotalBytes) return;

    bucket.messages.push(entry);
    bucket.bytes += entry.bytes;
    this.totalBytes += entry.bytes;

    while (bucket.messages.length > this.maxPerChat) {
      const evicted = bucket.messages.shift();
      bucket.bytes -= evicted.bytes;
      this.totalBytes -= evicted.bytes;
    }

    while (this.chats.size > this.maxChats) {
      const oldestChatJid = this.chats.keys().next().value;
      const oldestBucket = this.chats.get(oldestChatJid);
      this.totalBytes -= oldestBucket.bytes;
      this.chats.delete(oldestChatJid);
    }

    while (this.totalBytes > this.maxTotalBytes && this.chats.size > 0) {
      const oldestChatJid = this.chats.keys().next().value;
      const oldestBucket = this.chats.get(oldestChatJid);
      if (oldestBucket.messages.length === 0) {
        this.chats.delete(oldestChatJid);
        continue;
      }
      const evicted = oldestBucket.messages.shift();
      oldestBucket.bytes -= evicted.bytes;
      this.totalBytes -= evicted.bytes;
      if (oldestBucket.messages.length === 0) {
        this.chats.delete(oldestChatJid);
      }
    }
  }

  getSnapshot(chatJid, { excludeMessageId = null, maxBytes = ASSISTANT_LIMITS.RING_SNAPSHOT_BYTES, nowMs = Date.now() } = {}) {
    this.pruneExpired(nowMs);
    const bucket = this.chats.get(chatJid);
    if (!bucket || bucket.messages.length === 0) return null;

    // Touch LRU on read
    this.chats.delete(chatJid);
    this.chats.set(chatJid, bucket);

    const selected = [];
    for (let i = bucket.messages.length - 1; i >= 0; i--) {
      const m = bucket.messages[i];
      if (excludeMessageId && m.messageId === excludeMessageId) continue;

      const candidate = {
        messageId: m.messageId,
        senderJid: m.senderJid,
        senderName: m.senderName,
        fromMe: m.fromMe,
        text: m.text,
        timestampMs: m.timestampMs,
      };
      const nextPayload = {
        source: 'ring_buffer',
        messages: [candidate, ...selected],
      };

      if (Buffer.byteLength(JSON.stringify(nextPayload), 'utf8') <= maxBytes) {
        selected.unshift(candidate);
        continue;
      }

      // If even the single newest message exceeds maxBytes, truncate it so context stays usable
      if (selected.length === 0) {
        const overhead = Buffer.byteLength(
          JSON.stringify({ source: 'ring_buffer', messages: [{ ...candidate, text: '' }] }),
          'utf8',
        );
        const budget = Math.max(0, maxBytes - overhead);
        if (budget > 0) {
          candidate.text = truncateUtf8(candidate.text, budget);
          selected.unshift(candidate);
        }
      }
      break;
    }

    return selected.length > 0 ? { source: 'ring_buffer', messages: selected } : null;
  }

  findMessage(chatJid, messageId, nowMs = Date.now()) {
    if (!chatJid || !messageId) return null;
    this.pruneExpired(nowMs);
    const bucket = this.chats.get(chatJid);
    if (!bucket) return null;
    return bucket.messages.find((m) => m.messageId === messageId) ?? null;
  }

  findLatestSenderName(chatJid, aliases = [], nowMs = Date.now()) {
    if (!chatJid || !Array.isArray(aliases) || aliases.length === 0) return null;
    this.pruneExpired(nowMs);
    const bucket = this.chats.get(chatJid);
    if (!bucket) return null;
    const aliasSet = new Set(aliases);
    for (let i = bucket.messages.length - 1; i >= 0; i--) {
      const m = bucket.messages[i];
      if (m.senderName && m.senderJid && aliasSet.has(m.senderJid)) {
        return m.senderName;
      }
    }
    return null;
  }
}

/**
 * Local SQLite journal backed by Node 22 built-in `node:sqlite` DatabaseSync.
 */
export class AssistantStateStore {
  constructor(dbPath = DEFAULT_AI_STATE_DB) {
    this.dbPath = dbPath;
    this.db = null;
    this.sentBotMessageIds = new Set();
  }

  init(nowMs = Date.now()) {
    if (this.db) return;
    if (this.dbPath !== ':memory:') {
      fsSync.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sent_bot_messages (
        message_id TEXT PRIMARY KEY,
        chat_jid TEXT,
        created_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_sent_bot_created_at ON sent_bot_messages(created_at);

      CREATE TABLE IF NOT EXISTS job_journal (
        job_id TEXT PRIMARY KEY,
        chat_jid TEXT,
        trigger_message_id TEXT,
        trigger_key_json TEXT,
        outbound_id TEXT,
        progress_id TEXT,
        progress_key_json TEXT,
        state TEXT,
        reply_text TEXT,
        updated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_job_journal_state_updated ON job_journal(state, updated_at);

      CREATE TABLE IF NOT EXISTS cached_config (
        id TEXT PRIMARY KEY,
        revision INTEGER,
        settings_json TEXT,
        last_synced_at INTEGER
      );

      -- Bounded local cache of messages the bridge actually received. It keeps
      -- live chat context across bridge restarts and gives the on-demand history
      -- fetch a real anchor. This lives only on the bridge VM, never in D1.
      CREATE TABLE IF NOT EXISTS live_messages (
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        remote_jid TEXT NOT NULL,
        participant TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        anchor_from_me INTEGER NOT NULL DEFAULT 0,
        sender_jid TEXT,
        sender_name TEXT,
        text TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        is_assistant INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_jid, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_live_messages_chat_ts ON live_messages(chat_jid, timestamp_ms DESC);

      -- Display names learned from live messages, keyed by every alias form.
      -- History sync omits pushName, so this keeps group senders identifiable.
      CREATE TABLE IF NOT EXISTS contact_names (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const journalCols = new Set(
      this.db.prepare('PRAGMA table_info(job_journal)').all().map((col) => col.name),
    );
    if (!journalCols.has('progress_id')) {
      this.db.exec('ALTER TABLE job_journal ADD COLUMN progress_id TEXT');
    }
    if (!journalCols.has('progress_key_json')) {
      this.db.exec('ALTER TABLE job_journal ADD COLUMN progress_key_json TEXT');
    }

    this.pruneOldRecords(nowMs);

    const rows = this.db.prepare('SELECT message_id FROM sent_bot_messages').all();
    this.sentBotMessageIds.clear();
    for (const row of rows) {
      if (row.message_id) this.sentBotMessageIds.add(row.message_id);
    }
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  pruneOldRecords(nowMs = Date.now()) {
    const cutoff = nowMs - ASSISTANT_LIMITS.BOT_RETENTION_MS;
    const expired = this.db
      .prepare('SELECT message_id FROM sent_bot_messages WHERE created_at < ?')
      .all(cutoff);
    for (const row of expired) {
      if (row.message_id) this.sentBotMessageIds.delete(row.message_id);
    }
    this.db.prepare('DELETE FROM sent_bot_messages WHERE created_at < ?').run(cutoff);
    this.db.prepare('DELETE FROM job_journal WHERE updated_at < ?').run(cutoff);
    this.db
      .prepare('DELETE FROM live_messages WHERE created_at < ?')
      .run(nowMs - ASSISTANT_LIMITS.LIVE_CACHE_RETENTION_MS);
  }

  recordLiveMessage({
    chatJid,
    messageId,
    remoteJid,
    participant = null,
    fromMe = false,
    anchorFromMe = fromMe,
    senderJid = null,
    senderName = null,
    text,
    timestampMs,
    isAssistant = false,
    createdAt = Date.now(),
  }) {
    if (!chatJid || !messageId || typeof text !== 'string') return;
    if (!Number.isFinite(Number(timestampMs))) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO live_messages
          (chat_jid, message_id, remote_jid, participant, from_me, anchor_from_me,
           sender_jid, sender_name, text, timestamp_ms, is_assistant, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chatJid,
        messageId,
        remoteJid ?? chatJid,
        participant,
        fromMe ? 1 : 0,
        anchorFromMe ? 1 : 0,
        senderJid,
        senderName,
        text,
        Math.trunc(Number(timestampMs)),
        isAssistant ? 1 : 0,
        createdAt,
      );
    this.db
      .prepare(
        `DELETE FROM live_messages
          WHERE chat_jid = ?
            AND message_id NOT IN (
              SELECT message_id FROM live_messages
               WHERE chat_jid = ?
               ORDER BY timestamp_ms DESC
               LIMIT ?
            )`,
      )
      .run(chatJid, chatJid, ASSISTANT_LIMITS.LIVE_CACHE_MAX_PER_CHAT);
  }

  recordContactName(jid, name, updatedAt = Date.now()) {
    if (!jid || typeof name !== 'string' || !name.trim()) return;
    this.db
      .prepare(
        `INSERT INTO contact_names (jid, name, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      )
      .run(jid, name.trim(), updatedAt);
  }

  recordContactNames(jids, name, updatedAt = Date.now()) {
    if (!Array.isArray(jids) || typeof name !== 'string' || !name.trim()) return;
    for (const jid of new Set(jids.filter(Boolean))) {
      this.recordContactName(jid, name, updatedAt);
    }
  }

  getContactName(jid) {
    if (!jid) return null;
    const row = this.db.prepare('SELECT name FROM contact_names WHERE jid = ?').get(jid);
    return row?.name ?? null;
  }

  getContactNames(jids) {
    const map = new Map();
    if (!Array.isArray(jids) || jids.length === 0) return map;
    const unique = [...new Set(jids.filter(Boolean))];
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(',');
    for (const row of this.db
      .prepare(`SELECT jid, name FROM contact_names WHERE jid IN (${placeholders})`)
      .all(...unique)) {
      map.set(row.jid, row.name);
    }
    return map;
  }

  /** Newest-first anchor candidates for bounded on-demand WhatsApp history. */
  getLiveMessageKeys(chatJids, limit = 8) {
    if (!Array.isArray(chatJids) || chatJids.length === 0) return [];
    const placeholders = chatJids.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT message_id, remote_jid, anchor_from_me, timestamp_ms
           FROM live_messages
          WHERE chat_jid IN (${placeholders})
          ORDER BY timestamp_ms DESC
          LIMIT ?`,
      )
      .all(...chatJids, Math.max(1, Math.trunc(limit)))
      .map((row) => ({
        messageId: row.message_id,
        key: {
          remoteJid: row.remote_jid,
          fromMe: Boolean(row.anchor_from_me),
          id: row.message_id,
        },
        timestampMs: Number(row.timestamp_ms),
      }));
  }

  /** Chronological cached messages in the same shape the ring buffer returns. */
  getLiveMessages(chatJids, limit = 50) {
    if (!Array.isArray(chatJids) || chatJids.length === 0) return [];
    const placeholders = chatJids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT message_id, sender_jid, sender_name, from_me, text, timestamp_ms, is_assistant
           FROM live_messages
          WHERE chat_jid IN (${placeholders})
            AND text <> ''
          ORDER BY timestamp_ms DESC
          LIMIT ?`,
      )
      .all(...chatJids, Math.max(1, Math.trunc(limit)));
    return rows
      .reverse()
      .map((row) => ({
        messageId: row.message_id,
        senderJid: row.sender_jid,
        senderName: row.sender_name,
        fromMe: Boolean(row.from_me),
        text: row.text,
        timestampMs: Number(row.timestamp_ms),
        ...(row.is_assistant ? { isAssistant: true } : {}),
      }));
  }

  isBotMessage(messageId) {
    if (!messageId) return false;
    return this.sentBotMessageIds.has(messageId);
  }

  recordBotMessage(messageId, chatJid, createdAt = Date.now()) {
    if (!messageId) return;
    this.db
      .prepare('INSERT OR IGNORE INTO sent_bot_messages (message_id, chat_jid, created_at) VALUES (?, ?, ?)')
      .run(messageId, chatJid ?? null, createdAt);
    this.sentBotMessageIds.add(messageId);
  }

  getJob(jobId) {
    return this.db.prepare('SELECT * FROM job_journal WHERE job_id = ?').get(jobId) ?? null;
  }

  insertJobIfAbsent({ jobId, chatJid, triggerMessageId, triggerKeyJson, state = 'pending', updatedAt = Date.now() }) {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO job_journal
          (job_id, chat_jid, trigger_message_id, trigger_key_json, outbound_id, state, reply_text, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
      )
      .run(jobId, chatJid, triggerMessageId, triggerKeyJson, state, updatedAt);
    return Number(res.changes) > 0;
  }

  updateJobState({ jobId, state, outboundId, replyText, updatedAt = Date.now() }) {
    this.db
      .prepare(
        `UPDATE job_journal
         SET state = ?,
             outbound_id = COALESCE(?, outbound_id),
             reply_text = COALESCE(?, reply_text),
             updated_at = ?
         WHERE job_id = ?`,
      )
      .run(state, outboundId ?? null, replyText ?? null, updatedAt, jobId);
  }

  setJobProgress({ jobId, progressId, progressKeyJson, updatedAt = Date.now() }) {
    this.db
      .prepare(
        `UPDATE job_journal
         SET progress_id = ?,
             progress_key_json = ?,
             updated_at = ?
         WHERE job_id = ?`,
      )
      .run(progressId ?? null, progressKeyJson ?? null, updatedAt, jobId);
  }

  reserveOutboundBeforeSend({ jobId, chatJid, outboundId, replyText, updatedAt = Date.now() }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT OR IGNORE INTO sent_bot_messages (message_id, chat_jid, created_at) VALUES (?, ?, ?)')
        .run(outboundId, chatJid ?? null, updatedAt);
      this.db
        .prepare(
          `UPDATE job_journal
           SET outbound_id = ?, state = 'sending', reply_text = ?, updated_at = ?
           WHERE job_id = ?`,
        )
        .run(outboundId, replyText, updatedAt, jobId);
      this.db.exec('COMMIT');
      this.sentBotMessageIds.add(outboundId);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  listRecoverableJobs(sinceMs) {
    return this.db
      .prepare(
        `SELECT * FROM job_journal
         WHERE state IN ('prepared', 'running', 'sending')
           AND updated_at >= ?
         ORDER BY updated_at ASC
         LIMIT 20`,
      )
      .all(sinceMs);
  }

  getCachedConfig() {
    const row = this.db.prepare('SELECT * FROM cached_config WHERE id = ?').get('primary');
    if (!row) return null;
    let settings = {};
    if (row.settings_json) {
      try {
        settings = JSON.parse(row.settings_json) ?? {};
      } catch {
        settings = {};
      }
    }
    return {
      revision: Number(row.revision ?? 0),
      settings,
      settingsJson: row.settings_json ?? '{}',
      lastSyncedAt: Number(row.last_synced_at ?? 0),
    };
  }

  upsertCachedConfig({ revision, settingsJson, lastSyncedAt }) {
    this.db
      .prepare(
        `INSERT INTO cached_config (id, revision, settings_json, last_synced_at)
         VALUES ('primary', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           revision = excluded.revision,
           settings_json = excluded.settings_json,
           last_synced_at = excluded.last_synced_at`,
      )
      .run(revision, settingsJson, lastSyncedAt);
  }

  touchConfigSync(revision, lastSyncedAt) {
    this.db
      .prepare('UPDATE cached_config SET revision = COALESCE(?, revision), last_synced_at = ? WHERE id = ?')
      .run(revision ?? null, lastSyncedAt, 'primary');
  }
}

function addNormalizedEntries(targetSet, list) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (item === '*') {
      targetSet.add('*');
      continue;
    }
    const raw = typeof item === 'string' ? item : item?.jid ?? item?.chatJid ?? item?.id;
    const normalized = normalizePolicyJid(raw);
    if (normalized) targetSet.add(normalized);
  }
}

/**
 * Extracts normalized allowlist/denylist policy sets from cached Worker config settings.
 */
export function parsePolicyConfig(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const enabled = s.enabled !== false && s.aiEnabled !== false;
  const dmAllow = new Set();
  const groupAllow = new Set();
  const deny = new Set();

  addNormalizedEntries(dmAllow, s.allowedDms);
  addNormalizedEntries(dmAllow, s.allowDms);
  addNormalizedEntries(dmAllow, s.dmAllowlist);
  addNormalizedEntries(dmAllow, s.allowedDmJids);
  addNormalizedEntries(dmAllow, s.allowedSenders);
  addNormalizedEntries(dmAllow, s.allowlist?.dms);
  addNormalizedEntries(dmAllow, s.allowlist?.dm);

  // Worker V2 settings format: allowlistSeed (mixed JIDs/numbers) + overrides ([{ chatJid, allowState, mode, archiveSinceMs }])
  for (const mixed of [s.allowlistSeed, s.allowedChats, Array.isArray(s.allowlist) ? s.allowlist : null]) {
    if (!Array.isArray(mixed)) continue;
    for (const item of mixed) {
      const raw = typeof item === 'string' ? item : item?.jid ?? item?.chatJid;
      const normalized = normalizePolicyJid(raw);
      if (!normalized) continue;
      if (normalized.endsWith('@g.us')) {
        groupAllow.add(normalized);
      } else {
        dmAllow.add(normalized);
      }
    }
  }

  if (Array.isArray(s.overrides)) {
    for (const ov of s.overrides) {
      const normalized = normalizePolicyJid(ov?.chatJid ?? ov?.jid);
      if (!normalized) continue;
      if (ov.allowState === 'deny') {
        deny.add(normalized);
      } else if (ov.allowState === 'allow') {
        if (normalized.endsWith('@g.us')) {
          groupAllow.add(normalized);
        } else {
          dmAllow.add(normalized);
        }
      }
    }
  }

  addNormalizedEntries(groupAllow, s.allowedGroups);
  addNormalizedEntries(groupAllow, s.allowGroups);
  addNormalizedEntries(groupAllow, s.groupAllowlist);
  addNormalizedEntries(groupAllow, s.allowedGroupJids);
  addNormalizedEntries(groupAllow, s.allowlist?.groups);
  addNormalizedEntries(groupAllow, s.allowlist?.group);

  addNormalizedEntries(deny, s.deniedJids);
  addNormalizedEntries(deny, s.denyJids);
  addNormalizedEntries(deny, s.denylist);
  addNormalizedEntries(deny, s.denyList);
  addNormalizedEntries(deny, s.blockedJids);
  addNormalizedEntries(deny, s.blockedSenders);
  addNormalizedEntries(deny, s.blocked);
  addNormalizedEntries(deny, s.blocklist);

  // Support optional rules array/map shapes: [{ chatJid, enabled, mode }] or { [jid]: { ... } }
  const rulesList = Array.isArray(s.rules)
    ? s.rules
    : s.rules && typeof s.rules === 'object'
      ? Object.entries(s.rules).map(([jid, cfg]) => ({ chatJid: jid, ...cfg }))
      : s.chatRules && typeof s.chatRules === 'object'
        ? Object.entries(s.chatRules).map(([jid, cfg]) => ({ chatJid: jid, ...cfg }))
        : [];

  for (const rule of rulesList) {
    const normalized = normalizePolicyJid(rule?.chatJid ?? rule?.jid);
    if (!normalized) continue;
    if (rule.enabled === false || rule.denied === true || rule.mode === 'deny' || rule.mode === 'block') {
      deny.add(normalized);
      continue;
    }
    if (rule.enabled === true || rule.allowed === true || rule.mode === 'allow' || rule.mode === 'auto' || rule.mode === 'mention') {
      if (normalized.endsWith('@g.us')) {
        groupAllow.add(normalized);
      } else {
        dmAllow.add(normalized);
      }
    }
  }

  return { enabled, dmAllow, groupAllow, deny };
}

function anyAliasMatches(aliases, set) {
  if (!set || set.size === 0) return false;
  if (set.has('*')) return true;
  for (const alias of aliases) {
    if (set.has(alias)) return true;
  }
  return false;
}

/**
 * Resolves canonical JID (preferring PN @s.whatsapp.net over @lid) and verified PN/LID aliases.
 */
export async function resolveIdentityAliases({ rawJid, altJid, sock, logger }) {
  const aliases = new Set();
  const primary = normalizeJid(rawJid);
  const alt = normalizeJid(altJid);
  if (primary) aliases.add(primary);
  if (alt) aliases.add(alt);

  if (primary?.endsWith('@g.us')) {
    return { canonicalJid: primary, aliases: [primary] };
  }

  const lidMapping = sock?.signalRepository?.lidMapping;
  if (lidMapping) {
    const hasPn = [...aliases].some((j) => j.endsWith('@s.whatsapp.net') || j.endsWith('@hosted'));
    const hasLid = [...aliases].some((j) => j.endsWith('@lid') || j.endsWith('@hosted.lid'));

    if (!hasPn && hasLid && typeof lidMapping.getPNForLID === 'function') {
      const lidJid = [...aliases].find((j) => j.endsWith('@lid') || j.endsWith('@hosted.lid'));
      try {
        const pn = await lidMapping.getPNForLID(lidJid);
        const normPn = normalizeJid(pn);
        if (normPn) aliases.add(normPn);
      } catch (err) {
        logger?.debug?.({ err: err?.message, lidJid }, 'Failed getPNForLID lookup');
      }
    } else if (!hasLid && hasPn && typeof lidMapping.getLIDForPN === 'function') {
      const pnJid = [...aliases].find((j) => j.endsWith('@s.whatsapp.net') || j.endsWith('@hosted'));
      try {
        const lid = await lidMapping.getLIDForPN(pnJid, { useUSync: false });
        const normLid = normalizeJid(lid);
        if (normLid) aliases.add(normLid);
      } catch (err) {
        logger?.debug?.({ err: err?.message, pnJid }, 'Failed getLIDForPN lookup');
      }
    }
  }

  const list = [...aliases];
  const canonical =
    list.find((j) => j.endsWith('@s.whatsapp.net') || j.endsWith('@hosted')) ?? list[0] ?? null;

  return { canonicalJid: canonical, aliases: list };
}

function getMessageContextInfo(content) {
  if (!content || typeof content !== 'object') return null;
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.stickerMessage?.contextInfo ??
    null
  );
}

function extractQuotedContentText(quotedMessage) {
  if (!quotedMessage || typeof quotedMessage !== 'object') return null;
  if (isViewOnceOrEphemeral(quotedMessage)) return null;
  let q = unwrapSafeMessageContent(quotedMessage);
  for (let depth = 0; depth < 3 && q?.editedMessage?.message; depth++) {
    q = unwrapSafeMessageContent(
      q.editedMessage.message?.protocolMessage?.editedMessage ?? q.editedMessage.message,
    );
  }
  if (!q || typeof q !== 'object') return null;
  if (typeof q.conversation === 'string') return q.conversation;
  if (typeof q.extendedTextMessage?.text === 'string') return q.extendedTextMessage.text;
  if (typeof q.imageMessage?.caption === 'string') return q.imageMessage.caption;
  if (typeof q.videoMessage?.caption === 'string') return q.videoMessage.caption;
  if (q.documentMessage) {
    return q.documentMessage.caption || q.documentMessage.fileName || null;
  }
  if (q.pollCreationMessage?.name || q.pollCreationMessageV3?.name) {
    return q.pollCreationMessage?.name ?? q.pollCreationMessageV3?.name;
  }
  if (q.locationMessage) {
    const loc = q.locationMessage.name || q.locationMessage.address;
    return loc ? `[Location: ${loc}]` : null;
  }
  return null;
}

/**
 * Extracts trigger text, media presence, contextInfo, and mentions from unwrapped safe message content.
 * Returns null if the message is a reaction, protocol/stub, or non-human metadata-only payload.
 */
function extractLiveMessageInfo(msg) {
  if (!msg?.message || isViewOnceOrEphemeral(msg.message)) {
    return null;
  }

  const content = unwrapSafeMessageContent(msg.message);
  if (!content || typeof content !== 'object') return null;

  if (content.reactionMessage || content.encReactionMessage || content.pollUpdateMessage) {
    return null;
  }

  const contextInfo = getMessageContextInfo(content);
  const quotedMessageId = contextInfo?.stanzaId ?? null;
  const mentionedJids = Array.isArray(contextInfo?.mentionedJid)
    ? [...new Set(contextInfo.mentionedJid.map((j) => normalizeJid(j)).filter(Boolean))]
    : [];

  if (typeof content.conversation === 'string') {
    return {
      kind: 'text',
      text: content.conversation,
      triggerText: content.conversation,
      quotedMessageId,
      contextInfo: null,
      mentionedJids: [],
      hasContent: true,
    };
  }
  if (content.extendedTextMessage) {
    const text = content.extendedTextMessage.text ?? '';
    return {
      kind: 'text',
      text,
      triggerText: text,
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }
  if (content.imageMessage) {
    const caption = content.imageMessage.caption ?? '';
    return {
      kind: 'image',
      text: caption,
      triggerText: caption,
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }
  if (content.videoMessage) {
    const caption = content.videoMessage.caption ?? '';
    return {
      kind: 'video',
      text: caption,
      triggerText: caption,
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }
  if (content.audioMessage) {
    return {
      kind: 'audio',
      text: '',
      triggerText: '',
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }
  if (content.documentMessage) {
    const caption = content.documentMessage.caption ?? '';
    return {
      kind: 'document',
      text: caption || content.documentMessage.fileName || '',
      triggerText: caption,
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }
  if (content.stickerMessage) {
    return {
      kind: 'sticker',
      text: '',
      triggerText: '',
      quotedMessageId,
      contextInfo,
      mentionedJids,
      hasContent: true,
    };
  }

  return null;
}

/**
 * Resolves verified incoming group mentions, bounded friendly labels, and outgoing mention lookup.
 * Never guesses ambiguous display names and never trusts model-generated JIDs.
 */
function buildGroupMentionState({
  groupMeta,
  rawMentionedJids = [],
  selfJids = new Set(),
  sockUserName = null,
  ringBuffer = null,
  canonicalChatJid,
  nowMs,
  rawText = '',
  quoted = null,
}) {
  const byAlias = new Map();
  const groupLabelMap = new Map();
  const groupLabelCounts = new Map();
  const records = [];

  for (const p of groupMeta?.participants ?? []) {
    const aliases = [
      ...new Set([normalizeJid(p?.id), normalizeJid(p?.lid), normalizeJid(p?.phoneNumber)].filter(Boolean)),
    ];
    if (aliases.length === 0) continue;
    const wireJid = normalizeJid(p?.id) ?? normalizeJid(p?.phoneNumber) ?? normalizeJid(p?.lid);
    const isSelf = aliases.some((a) => selfJids.has(a));
    const rawDisplay =
      sanitizeLabel(p?.name || p?.notify || p?.verifiedName) ??
      ringBuffer?.findLatestSenderName(canonicalChatJid, aliases, nowMs) ??
      (isSelf ? sanitizeLabel(sockUserName) ?? 'Assistant' : null);
    const displayName = rawDisplay ? rawDisplay.replace(/^@+/, '').trim() || null : null;
    const record = { wireJid, aliases, isSelf, displayName };
    records.push(record);
    for (const alias of aliases) {
      byAlias.set(alias, record);
    }
    if (displayName) {
      const lower = displayName.toLowerCase();
      groupLabelCounts.set(lower, (groupLabelCounts.get(lower) ?? 0) + 1);
      if (groupLabelCounts.get(lower) === 1) {
        groupLabelMap.set(lower, wireJid);
      } else {
        groupLabelMap.set(lower, AMBIGUOUS_MENTION);
      }
    }
  }

  const verifiedByWireJid = new Map();
  let mentionsBot = false;

  for (const mJid of rawMentionedJids) {
    if (groupMeta?.participants) {
      const record = byAlias.get(mJid);
      if (!record) continue; // Ignore unverified or non-member JIDs
      if (record.isSelf) mentionsBot = true;
      if (!verifiedByWireJid.has(record.wireJid)) {
        verifiedByWireJid.set(record.wireJid, {
          wireJid: record.wireJid,
          aliases: record.aliases,
          isSelf: record.isSelf,
          label: record.displayName,
        });
      }
    } else {
      const isSelf = selfJids.has(mJid);
      if (isSelf) mentionsBot = true;
      const label =
        (isSelf ? sanitizeLabel(sockUserName) ?? 'Assistant' : null) ??
        ringBuffer?.findLatestSenderName(canonicalChatJid, [mJid], nowMs) ??
        null;
      if (!verifiedByWireJid.has(mJid)) {
        verifiedByWireJid.set(mJid, {
          wireJid: mJid,
          aliases: [mJid],
          isSelf,
          label,
        });
      }
    }
  }

  const verifiedList = [...verifiedByWireJid.values()];
  const incomingLabelCounts = new Map();
  for (const entry of verifiedList) {
    if (!entry.label) continue;
    const lower = entry.label.toLowerCase();
    incomingLabelCounts.set(lower, (incomingLabelCounts.get(lower) ?? 0) + 1);
  }

  // Rewrite raw @<jidUser> tokens in incoming prompt text to friendly @<label> when unambiguous
  let resolvedPromptText = rawText;
  if (typeof rawText === 'string' && rawText.length > 0 && verifiedList.length > 0) {
    const tokenRewrites = [];
    for (const entry of verifiedList) {
      if (!entry.label) continue;
      if ((incomingLabelCounts.get(entry.label.toLowerCase()) ?? 0) > 1) continue;
      for (const alias of entry.aliases) {
        const userPart = alias.split('@')[0];
        if (userPart) tokenRewrites.push([userPart, entry.label]);
      }
    }
    if (tokenRewrites.length > 0) {
      tokenRewrites.sort((a, b) => b[0].length - a[0].length);
      const tokenMap = new Map(tokenRewrites.map(([tok, lbl]) => [tok.toLowerCase(), lbl]));
      const rx = new RegExp(
        `(^|[^\\p{L}\\p{N}_.])@(${tokenRewrites.map(([tok]) => escapeRegExp(tok)).join('|')})(?=$|[^\\p{L}\\p{N}_@])`,
        'giu',
      );
      resolvedPromptText = rawText.replace(rx, (full, prefix, tok) => {
        const lbl = tokenMap.get(tok.toLowerCase());
        return lbl ? `${prefix}@${lbl}` : full;
      });
    }
  }

  // Build bounded friendly mentionedNames list
  const mentionedNames = [];
  const seenNames = new Set();
  for (const entry of verifiedList) {
    let friendly = entry.label;
    if (!friendly) {
      const pnAlias = entry.aliases.find(
        (a) => a.endsWith('@s.whatsapp.net') || a.endsWith('@hosted'),
      );
      if (pnAlias) friendly = `+${pnAlias.split('@')[0]}`;
    }
    const bounded = sanitizeLabel(friendly, ASSISTANT_LIMITS.LABEL_MAX_BYTES);
    if (!bounded) continue;
    const lower = bounded.toLowerCase();
    if (seenNames.has(lower)) continue;
    seenNames.add(lower);
    mentionedNames.push(bounded);
    if (mentionedNames.length >= ASSISTANT_LIMITS.MAX_MENTIONED_NAMES) break;
  }

  // Build verified outgoing mention lookup (label/token -> wireJid | AMBIGUOUS_MENTION)
  const mentionLookup = new Map(groupLabelMap);
  const assignLookup = (key, wireJid) => {
    if (!key) return;
    const lower = key.toLowerCase();
    const prev = mentionLookup.get(lower);
    if (prev === AMBIGUOUS_MENTION) return;
    if (prev && prev !== wireJid) {
      mentionLookup.set(lower, AMBIGUOUS_MENTION);
    } else {
      mentionLookup.set(lower, wireJid);
    }
  };

  for (const entry of verifiedList) {
    for (const alias of entry.aliases) {
      assignLookup(alias.split('@')[0], entry.wireJid);
    }
    if (entry.label) {
      const lower = entry.label.toLowerCase();
      if ((incomingLabelCounts.get(lower) ?? 0) > 1) {
        mentionLookup.set(lower, AMBIGUOUS_MENTION);
      } else {
        // Explicit incoming mention disambiguates even if another group member shares the name
        mentionLookup.set(lower, entry.wireJid);
      }
    }
  }

  if (quoted && !quoted.isBotMessage && quoted.senderJid) {
    if (groupMeta?.participants) {
      const qRec = byAlias.get(quoted.senderJid);
      if (qRec) {
        for (const alias of qRec.aliases) {
          assignLookup(alias.split('@')[0], qRec.wireJid);
        }
        if (qRec.displayName && (groupLabelCounts.get(qRec.displayName.toLowerCase()) ?? 0) === 1) {
          assignLookup(qRec.displayName, qRec.wireJid);
        }
      }
    } else {
      assignLookup(quoted.senderJid.split('@')[0], quoted.senderJid);
      if (quoted.senderName) {
        assignLookup(quoted.senderName, quoted.senderJid);
      }
    }
  }

  return {
    mentionsBot,
    mentionedNames,
    resolvedPromptText,
    mentionLookup,
    byAlias,
  };
}

/**
 * Resolves @target mentions in outgoing reply text against verified group JIDs only.
 * Replaces matched @DisplayName tokens with @<jidUser> so WhatsApp renders native clickable mentions.
 */
export function resolveOutgoingMentions(text, mentionLookup) {
  if (typeof text !== 'string' || text.length === 0 || !mentionLookup || mentionLookup.size === 0) {
    return { text: typeof text === 'string' ? text : '', mentions: [] };
  }

  const validEntries = [];
  for (const [key, jid] of mentionLookup.entries()) {
    if (key && typeof jid === 'string') {
      validEntries.push([key, jid]);
    }
  }
  if (validEntries.length === 0) {
    return { text, mentions: [] };
  }

  validEntries.sort((a, b) => b[0].length - a[0].length);
  const keyMap = new Map(validEntries);
  const pattern = new RegExp(
    `(^|[^\\p{L}\\p{N}_.])@(${validEntries.map(([k]) => escapeRegExp(k)).join('|')})(?=$|[^\\p{L}\\p{N}_@])`,
    'giu',
  );

  const codeTokens = [];
  let working = text.replace(/```[\s\S]*?```/g, (m) => {
    const idx = codeTokens.length;
    codeTokens.push(m);
    return `\u0000WACODE${idx}\u0000`;
  });
  working = working.replace(/`[^`\n]+`/g, (m) => {
    const idx = codeTokens.length;
    codeTokens.push(m);
    return `\u0000WACODE${idx}\u0000`;
  });

  const outgoingMentions = new Set();
  working = working.replace(pattern, (full, prefix, matchedName) => {
    const targetJid = keyMap.get(matchedName.toLowerCase());
    if (!targetJid || typeof targetJid !== 'string') {
      return full;
    }
    const userPart = targetJid.split('@')[0];
    if (!userPart) return full;
    outgoingMentions.add(targetJid);
    return `${prefix}@${userPart}`;
  });

  working = working.replace(/\u0000WACODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] ?? '');
  return { text: working, mentions: [...outgoingMentions] };
}

export class AssistantBridge {
  constructor({
    webhookUrl,
    webhookSecret,
    instanceId,
    dbPath = DEFAULT_AI_STATE_DB,
    egressStateDir = DEFAULT_EGRESS_STATE_DIR,
    logger,
    fetchFn = fetch,
    nowFn = Date.now,
    sleepFn = defaultSleep,
    generateMessageIdFn = generateMessageIDV2,
    extractMediaFn = extractMediaAttachment,
    typingDelayMs = ASSISTANT_LIMITS.TYPING_DELAY_MS,
    progressDelayMs = ASSISTANT_LIMITS.PROGRESS_DELAY_MS,
    historyBackfill = null,
    statusRecoveryDelaysMs = ASSISTANT_LIMITS.STATUS_RECOVERY_DELAYS_MS,
    configSyncIntervalMs = ASSISTANT_LIMITS.CONFIG_SYNC_INTERVAL_MS,
    configStaleMs = ASSISTANT_LIMITS.CONFIG_STALE_MS,
    archiveFlushIntervalMs = 750,
    runTimeoutMs = ASSISTANT_LIMITS.RUN_TIMEOUT_MS,
    prepareTimeoutMs = ASSISTANT_LIMITS.PREPARE_TIMEOUT_MS,
    statusTimeoutMs = ASSISTANT_LIMITS.STATUS_TIMEOUT_MS,
  }) {
    this.origin = new URL(webhookUrl).origin;
    this.endpoints = {
      config: `${this.origin}/bridge/v2/config`,
      archive: `${this.origin}/bridge/v2/archive`,
      prepare: `${this.origin}/bridge/v2/jobs/prepare`,
      run: `${this.origin}/bridge/v2/jobs/run`,
      status: `${this.origin}/bridge/v2/jobs/status`,
    };
    this.webhookSecret = webhookSecret;
    this.instanceId = instanceId;
    this.logger = logger;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.generateMessageIdFn = generateMessageIdFn;
    this.extractMediaFn = extractMediaFn;
    this.typingDelayMs = typingDelayMs;
    this.progressDelayMs = progressDelayMs;
    this.statusRecoveryDelaysMs = statusRecoveryDelaysMs;
    this.configSyncIntervalMs = configSyncIntervalMs;
    this.configStaleMs = configStaleMs;
    this.archiveFlushIntervalMs = archiveFlushIntervalMs;
    this.runTimeoutMs = runTimeoutMs;
    this.prepareTimeoutMs = prepareTimeoutMs;
    this.statusTimeoutMs = statusTimeoutMs;

    this.store = new AssistantStateStore(dbPath);
    this.egressStateDir = egressStateDir;
    this.ringBuffer = new RingBufferStore();

    this.sock = null;
    this.configTimer = null;
    this.archiveTimer = null;
    this.archiveFlushPromise = null;
    this.archiveBuffer = [];
    this.inFlightJobs = new Set();
    this.activePromises = new Set();
    this.groupMetadataCache = new Map();
    this.historyBackfill =
      historyBackfill ??
      new HistoryBackfill({
        logger: this.logger,
        nowFn: this.nowFn,
        isBotMessage: (id) => this.store.isBotMessage(id),
      });

    this.globalJobSemaphore = new AsyncSemaphore(ASSISTANT_LIMITS.MAX_CONCURRENT_JOBS);
    this.mediaSemaphore = new AsyncSemaphore(ASSISTANT_LIMITS.MAX_CONCURRENT_MEDIA);
    this.chatMutex = new KeyedMutex();
  }

  async init() {
    this.store.init(this.nowFn());
    this.logger?.info(
      {
        dbPath: this.store.dbPath,
        botIdsLoaded: this.store.sentBotMessageIds.size,
      },
      'Initialized V2 assistant SQLite journal',
    );
  }

  attachSocket(sock) {
    if (this.sock && this.sock !== sock) {
      this.historyBackfill?.cancelPending?.('SOCKET_REPLACED');
    }
    this.sock = sock;
  }

  onDisconnected(reason = 'DISCONNECTED') {
    this.historyBackfill?.cancelPending?.(reason);
  }

  async handleMessagingHistorySet(historySet, { bootstrap = false } = {}) {
    const types = proto.HistorySync.HistorySyncType;
    if (!bootstrap || ![types.INITIAL_BOOTSTRAP, types.RECENT, types.FULL].includes(historySet?.syncType)) {
      return this.historyBackfill.handleMessagingHistorySet(historySet);
    }

    const nowMs = this.nowFn();
    const aliases = new Map();
    for (const { lid, pn } of historySet.lidPnMappings ?? []) {
      const linked = normalizeJid(lid);
      const phone = normalizeJid(pn);
      if (linked && phone) aliases.set(linked, phone);
    }
    const chatJidFor = jid => aliases.get(jid) || jid;
    let count = 0;
    this.store.db.exec('BEGIN');
    try {
      for (const contact of historySet.contacts ?? []) {
        const name = sanitizeLabel(contact.name || contact.notify || contact.verifiedName);
        const ids = [contact.id, contact.lid, contact.phoneNumber].map(normalizeJid).filter(Boolean);
        if (name) this.store.recordContactNames(ids, name, nowMs);
      }
      for (const raw of historySet.messages ?? []) {
        const key = raw?.key;
        const remote = normalizeJid(key?.remoteJid);
        if (!remote || isIgnoredChatJid(remote) || !key.id || raw.messageStubType) continue;
        const text = extractBackfillText(raw);
        const timestampMs = toEpochMs(raw.messageTimestamp, 0);
        if (!text || !timestampMs || timestampMs > nowMs + ASSISTANT_LIMITS.LIVE_FUTURE_WINDOW_MS) continue;

        const chatJid = chatJidFor(remote);
        const fromMe = Boolean(key.fromMe);
        const isAssistant = fromMe && this.store.isBotMessage(key.id);
        const senderJid = fromMe
          ? normalizeJid(this.sock?.user?.id)
          : remote.endsWith('@g.us') ? normalizeJid(key.participant ?? raw.participant) : chatJid;
        const senderName = isAssistant ? 'Assistant' : sanitizeLabel(
          raw.pushName || (fromMe ? this.sock?.user?.name : this.store.getContactName(senderJid)),
        );
        this.store.recordLiveMessage({
          chatJid, messageId: key.id, remoteJid: key.remoteJid, participant: key.participant,
          fromMe: fromMe && !isAssistant, anchorFromMe: fromMe, senderJid, senderName,
          text: truncateUtf8(text, ASSISTANT_LIMITS.QUOTED_MAX_TEXT_BYTES), timestampMs,
          isAssistant, createdAt: nowMs,
        });
        count += 1;
      }
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.logger?.info({ syncType: historySet.syncType, count, progress: historySet.progress }, 'WhatsApp history batch received');
  }

  getSelfJids() {
    const set = new Set();
    const id = normalizeJid(this.sock?.user?.id);
    const lid = normalizeJid(this.sock?.user?.lid);
    if (id) set.add(id);
    if (lid) set.add(lid);
    return set;
  }

  getSelfAliases() {
    return [...this.getSelfJids()];
  }

  isConfigStale(nowMs = this.nowFn()) {
    const cached = this.store.getCachedConfig();
    if (!cached || !cached.lastSyncedAt) return true;
    return nowMs - cached.lastSyncedAt > this.configStaleMs;
  }

  getPolicy(nowMs = this.nowFn()) {
    const cached = this.store.getCachedConfig();
    if (!cached) {
      return { enabled: false, dmAllow: new Set(), groupAllow: new Set(), deny: new Set(), stale: true };
    }
    const stale = !cached.lastSyncedAt || nowMs - cached.lastSyncedAt > this.configStaleMs;
    return {
      ...parsePolicyConfig(cached.settings),
      stale,
      revision: cached.revision,
    };
  }

  isMediaBlockedByEgressGuard(nowMs = this.nowFn()) {
    if (!this.egressStateDir) return false;
    const markerPath = path.join(this.egressStateDir, `media-blocked-${currentPacificMonth(nowMs)}`);
    return fsSync.existsSync(markerPath);
  }

  applyWorkerOverrideUpdate({ configRevision, chatOverride, nowMs = this.nowFn() }) {
    if (!chatOverride?.chatJid && configRevision == null) return;
    const cached = this.store.getCachedConfig();
    if (!cached) return;
    const settings = { ...(cached.settings ?? {}) };
    if (chatOverride?.chatJid) {
      const prevOverrides = Array.isArray(settings.overrides) ? settings.overrides : [];
      const filtered = prevOverrides.filter((o) => o?.chatJid !== chatOverride.chatJid);
      filtered.push({
        chatJid: chatOverride.chatJid,
        allowState: chatOverride.allowState ?? 'inherit',
        mode: chatOverride.mode ?? 'auto',
        archiveSinceMs: chatOverride.archiveSinceMs ?? 0,
      });
      settings.overrides = filtered;
    }
    // Only advance cached.revision when chatOverride accompanies it (and only for single-step increments);
    // otherwise preserve the last fully synced revision so syncConfig() pulls authoritative settings.
    const nextRev =
      chatOverride?.chatJid && typeof configRevision === 'number' && configRevision <= cached.revision + 1
        ? configRevision
        : cached.revision;
    this.store.upsertCachedConfig({
      revision: nextRev,
      settingsJson: JSON.stringify(settings),
      lastSyncedAt: cached.lastSyncedAt || nowMs,
    });
    if (typeof configRevision === 'number' && configRevision > nextRev) {
      void this.syncConfig();
    }
  }

  async syncConfig() {
    const nowMs = this.nowFn();
    const cached = this.store.getCachedConfig();
    const knownRevision = cached ? cached.revision : null;

    try {
      const res = await postSignedV2Json({
        url: this.endpoints.config,
        webhookSecret: this.webhookSecret,
        body: {
          instanceId: this.instanceId,
          knownRevision,
        },
        timeoutMs: ASSISTANT_LIMITS.CONFIG_TIMEOUT_MS,
        fetchFn: this.fetchFn,
        nowFn: this.nowFn,
      });

      if (!res.ok || !res.data || res.data.ok === false) {
        this.logger?.warn(
          { status: res.status, body: res.rawText?.slice(0, 200) },
          'Failed to sync V2 config from Worker',
        );
        return false;
      }

      const revision = Number(res.data.revision ?? cached?.revision ?? 0);
      if (res.data.unchanged && cached) {
        this.store.touchConfigSync(revision, nowMs);
      } else {
        const settingsObj = res.data.settings ?? res.data.config ?? {};
        this.store.upsertCachedConfig({
          revision,
          settingsJson: JSON.stringify(settingsObj),
          lastSyncedAt: nowMs,
        });
      }

      this.store.pruneOldRecords(nowMs);
      this.logger?.info({ revision }, 'Synced V2 config from Worker');
      if (this.archiveBuffer.length > 0) {
        void this.flushArchive();
      }
      return true;
    } catch (err) {
      this.logger?.warn({ err: err?.message ?? String(err) }, 'V2 config sync request error');
      return false;
    }
  }

  startConfigSyncLoop() {
    if (this.configTimer) return;
    this.configTimer = setInterval(() => {
      void this.syncConfig();
    }, this.configSyncIntervalMs);
    this.configTimer.unref?.();
  }

  async onConnected() {
    this.startConfigSyncLoop();
    await this.syncConfig();
    await this.recoverUnfinishedJobs();
  }

  enqueueArchiveEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return;
    if (this.isConfigStale()) {
      return;
    }
    this.archiveBuffer.push(...events);
    if (this.archiveBuffer.length > ASSISTANT_LIMITS.ARCHIVE_MAX_QUEUE) {
      this.archiveBuffer.splice(0, this.archiveBuffer.length - ASSISTANT_LIMITS.ARCHIVE_MAX_QUEUE);
    }
    if (this.archiveBuffer.length >= ASSISTANT_LIMITS.ARCHIVE_MAX_BATCH_EVENTS) {
      void this.flushArchive();
    } else if (!this.archiveTimer) {
      this.archiveTimer = setTimeout(() => {
        this.archiveTimer = null;
        void this.flushArchive();
      }, this.archiveFlushIntervalMs);
      this.archiveTimer.unref?.();
    }
  }

  async flushArchive() {
    if (this.archiveFlushPromise) {
      await this.archiveFlushPromise;
    }
    if (this.archiveBuffer.length === 0 || this.isConfigStale()) return;

    const run = (async () => {
      try {
        while (this.archiveBuffer.length > 0 && !this.isConfigStale()) {
          const revision = this.store.getCachedConfig()?.revision ?? 0;
          const batch = [];

          while (
            this.archiveBuffer.length > 0 &&
            batch.length < ASSISTANT_LIMITS.ARCHIVE_MAX_BATCH_EVENTS
          ) {
            const candidate = this.archiveBuffer[0];
            const nextBatch = [...batch, candidate];
            const serializedSize = Buffer.byteLength(
              JSON.stringify({
                instanceId: this.instanceId,
                revision,
                events: nextBatch,
              }),
              'utf8',
            );

            if (serializedSize > ASSISTANT_LIMITS.ARCHIVE_MAX_BATCH_BYTES) {
              if (batch.length === 0) {
                // Single event exceeds 32 KiB on its own; drop safely so queue does not wedge
                this.logger?.warn(
                  { id: candidate?.id, eventType: candidate?.eventType, serializedSize },
                  'Dropping oversized archive event (>32 KiB)',
                );
                this.archiveBuffer.shift();
                continue;
              }
              break;
            }

            batch.push(this.archiveBuffer.shift());
          }

          if (batch.length === 0) continue;

          const res = await postSignedV2Json({
            url: this.endpoints.archive,
            webhookSecret: this.webhookSecret,
            body: {
              instanceId: this.instanceId,
              revision,
              events: batch,
            },
            timeoutMs: ASSISTANT_LIMITS.ARCHIVE_TIMEOUT_MS,
            fetchFn: this.fetchFn,
            nowFn: this.nowFn,
          });

          if (!res.ok) {
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
              this.logger?.warn(
                { status: res.status, count: batch.length },
                'Worker rejected V2 archive batch (4xx); dropping batch',
              );
              continue;
            }
            // Restore batch to front on retryable failure
            this.archiveBuffer.unshift(...batch);
            throw new Error(`Archive HTTP ${res.status}: ${res.rawText?.slice(0, 160)}`);
          }
        }
      } catch (err) {
        this.logger?.warn(
          { err: err?.message ?? String(err), queued: this.archiveBuffer.length },
          'V2 archive delivery failed; retaining queue',
        );
        if (!this.archiveTimer) {
          this.archiveTimer = setTimeout(() => {
            this.archiveTimer = null;
            void this.flushArchive();
          }, 5000);
          this.archiveTimer.unref?.();
        }
      }
    })();

    this.archiveFlushPromise = run;
    try {
      await run;
    } finally {
      if (this.archiveFlushPromise === run) {
        this.archiveFlushPromise = null;
      }
    }
  }

  async getGroupMetadata(groupJid, nowMs = this.nowFn()) {
    if (!groupJid || typeof this.sock?.groupMetadata !== 'function') return null;
    const cached = this.groupMetadataCache.get(groupJid);
    if (cached && nowMs - cached.fetchedAt <= ASSISTANT_LIMITS.GROUP_METADATA_TTL_MS) {
      this.groupMetadataCache.delete(groupJid);
      this.groupMetadataCache.set(groupJid, cached);
      return cached.data;
    }
    try {
      const meta = await this.sock.groupMetadata(groupJid);
      if (!meta || typeof meta !== 'object') return null;
      this.groupMetadataCache.delete(groupJid);
      this.groupMetadataCache.set(groupJid, { data: meta, fetchedAt: nowMs });
      while (this.groupMetadataCache.size > ASSISTANT_LIMITS.GROUP_METADATA_MAX_CHATS) {
        const oldest = this.groupMetadataCache.keys().next().value;
        this.groupMetadataCache.delete(oldest);
      }
      return meta;
    } catch (err) {
      this.logger?.debug?.({ err: err?.message, groupJid }, 'Failed to fetch groupMetadata');
      return cached?.data ?? null;
    }
  }

  extractQuotedDetails({
    info,
    canonicalChatJid,
    chatAliases,
    selfJids,
    groupMeta = null,
    nowMs = this.nowFn(),
  }) {
    const contextInfo = info.contextInfo;
    const quotedMessageId = contextInfo?.stanzaId ?? info.quotedMessageId ?? null;
    if (!quotedMessageId) {
      return { quotedMessageId: null, isSameChatQuote: false, quotesBot: false, quoted: null };
    }

    let isSameChatQuote = true;
    if (contextInfo?.remoteJid) {
      const quotedRemote = normalizeJid(contextInfo.remoteJid);
      isSameChatQuote = Boolean(
        quotedRemote && (quotedRemote === canonicalChatJid || chatAliases.includes(quotedRemote)),
      );
    }
    if (!isSameChatQuote) {
      return { quotedMessageId, isSameChatQuote: false, quotesBot: false, quoted: null };
    }

    const quotesBot = Boolean(this.store.isBotMessage(quotedMessageId));
    const rawQuotedText = extractQuotedContentText(contextInfo?.quotedMessage);
    const ringMatch = this.ringBuffer.findMessage(canonicalChatJid, quotedMessageId, nowMs);
    const effectiveText =
      typeof rawQuotedText === 'string' && rawQuotedText.trim().length > 0
        ? rawQuotedText
        : ringMatch?.text ?? null;

    const rawParticipant = normalizeJid(contextInfo?.participant) ?? ringMatch?.senderJid ?? null;
    let quotedSenderName = quotesBot ? 'Assistant' : ringMatch?.senderName ?? null;

    if (!quotedSenderName && rawParticipant) {
      if (selfJids.has(rawParticipant)) {
        quotedSenderName = sanitizeLabel(this.sock?.user?.name) ?? 'Me';
      } else if (groupMeta?.participants) {
        const participant = groupMeta.participants.find((p) => {
          const aliases = [p?.id, p?.lid, p?.phoneNumber].map((j) => normalizeJid(j)).filter(Boolean);
          return aliases.includes(rawParticipant);
        });
        quotedSenderName = sanitizeLabel(
          participant?.name || participant?.notify || participant?.verifiedName,
        );
      }
      if (!quotedSenderName) {
        quotedSenderName =
          this.ringBuffer.findLatestSenderName(canonicalChatJid, [rawParticipant], nowMs) ??
          rawParticipant.split('@')[0] ??
          null;
      }
    }

    const boundedText =
      typeof effectiveText === 'string' && effectiveText.trim().length > 0
        ? truncateUtf8(effectiveText.trim(), ASSISTANT_LIMITS.QUOTED_MAX_TEXT_BYTES)
        : null;

    const quoted =
      boundedText || quotesBot
        ? {
            messageId: quotedMessageId,
            senderJid: quotesBot ? null : rawParticipant,
            senderName: sanitizeLabel(quotedSenderName, ASSISTANT_LIMITS.QUOTED_MAX_SENDER_BYTES),
            isBotMessage: quotesBot,
            textContent: boundedText,
          }
        : null;

    return { quotedMessageId, isSameChatQuote: true, quotesBot, quoted };
  }

  /**
   * Handles incoming/outgoing Baileys messages.upsert events in V2 mode.
   */
  async handleMessagesUpsert(upsert) {
    if (!upsert || upsert.type !== 'notify' || !Array.isArray(upsert.messages)) {
      return [];
    }

    const scheduled = [];
    const nowMs = this.nowFn();

    for (const rawMsg of upsert.messages) {
      const originalJid = rawMsg?.key?.remoteJid;
      const messageId = rawMsg?.key?.id;
      if (!originalJid || !messageId) continue;
      if (isIgnoredChatJid(originalJid)) continue;
      if (this.store.isBotMessage(messageId)) continue;
      if (!rawMsg.message && rawMsg.messageStubType) continue;
      if (isViewOnceOrEphemeral(rawMsg.message)) continue;

      const timestampMs = toEpochMs(rawMsg.messageTimestamp, nowMs);
      const deltaMs = timestampMs - nowMs;
      if (deltaMs < -ASSISTANT_LIMITS.LIVE_PAST_WINDOW_MS || deltaMs > ASSISTANT_LIMITS.LIVE_FUTURE_WINDOW_MS) {
        continue;
      }

      const info = extractLiveMessageInfo(rawMsg);
      if (!info) continue;

      const fromMe = Boolean(rawMsg.key.fromMe);
      const isGroup = originalJid.endsWith('@g.us');
      const chatType = isGroup ? 'group' : 'dm';

      const chatIdentity = await resolveIdentityAliases({
        rawJid: originalJid,
        altJid: isGroup ? null : rawMsg.key.remoteJidAlt,
        sock: this.sock,
        logger: this.logger,
      });
      const canonicalChatJid = chatIdentity.canonicalJid;
      if (!canonicalChatJid) continue;

      let senderIdentity;
      if (fromMe) {
        const selfAliases = this.getSelfAliases();
        const selfCanonical =
          selfAliases.find((j) => j.endsWith('@s.whatsapp.net') || j.endsWith('@hosted')) ??
          selfAliases[0] ??
          'me';
        senderIdentity = { canonicalJid: selfCanonical, aliases: selfAliases.length ? selfAliases : [selfCanonical] };
      } else if (isGroup) {
        const rawSender = rawMsg.key.participant ?? originalJid;
        senderIdentity = await resolveIdentityAliases({
          rawJid: rawSender,
          altJid: rawMsg.key.participantAlt,
          sock: this.sock,
          logger: this.logger,
        });
      } else {
        senderIdentity = chatIdentity;
      }

      const canonicalSenderJid = senderIdentity.canonicalJid ?? canonicalChatJid;
      let senderName = sanitizeLabel(
        rawMsg.pushName ?? (fromMe ? this.sock?.user?.name ?? null : null),
        ASSISTANT_LIMITS.LABEL_MAX_BYTES,
      );
      if (!fromMe && senderName) {
        this.store.recordContactNames(
          [...(senderIdentity.aliases ?? []), canonicalSenderJid, rawMsg.key.participant],
          senderName,
          nowMs,
        );
      }
      const trimmedTrigger = (info.triggerText ?? '').trim();
      const hasAiPrefix = AI_TRIGGER_REGEX.test(trimmedTrigger);
      const selfJids = this.getSelfJids();

      const quotePrecheck = this.extractQuotedDetails({
        info,
        canonicalChatJid,
        chatAliases: chatIdentity.aliases,
        selfJids,
        nowMs,
      });
      const quotesBot = quotePrecheck.quotesBot;

      const policy = this.getPolicy(nowMs);
      const isChatDenied =
        anyAliasMatches(chatIdentity.aliases, policy.deny) ||
        (!fromMe && anyAliasMatches(senderIdentity.aliases, policy.deny));
      const isChatAllowlisted =
        !policy.stale &&
        !isChatDenied &&
        (isGroup
          ? anyAliasMatches(chatIdentity.aliases, policy.groupAllow)
          : anyAliasMatches(chatIdentity.aliases, policy.dmAllow) ||
            anyAliasMatches(senderIdentity.aliases, policy.dmAllow));

      let directSelfMention = info.mentionedJids.some((m) => selfJids.has(m));
      let groupMeta = null;

      // Fetch group metadata when needed to verify an incoming bot mention or build group trigger context
      const canTriggerGroup =
        isGroup &&
        (fromMe || (!policy.stale && policy.enabled && !isChatDenied && anyAliasMatches(chatIdentity.aliases, policy.groupAllow)));
      if (
        canTriggerGroup &&
        (hasAiPrefix || quotesBot || directSelfMention || info.mentionedJids.length > 0)
      ) {
        groupMeta = await this.getGroupMetadata(canonicalChatJid, nowMs);
        if (groupMeta?.participants && !directSelfMention && info.mentionedJids.length > 0) {
          for (const p of groupMeta.participants) {
            const pAliases = [p?.id, p?.lid, p?.phoneNumber].map((j) => normalizeJid(j)).filter(Boolean);
            if (pAliases.some((a) => selfJids.has(a)) && pAliases.some((a) => info.mentionedJids.includes(a))) {
              directSelfMention = true;
              break;
            }
          }
        }
      }

      // Keep recent chat turns for follow-up requests, in memory and on disk so
      // context survives a bridge restart.
      if (typeof info.text === 'string' && info.text.trim().length > 0) {
        this.ringBuffer.record({
          chatJid: canonicalChatJid,
          messageId,
          senderJid: canonicalSenderJid,
          senderName,
          fromMe,
          text: info.text,
          timestampMs,
          nowMs,
        });
        this.store.recordLiveMessage({
          chatJid: canonicalChatJid,
          messageId,
          remoteJid: originalJid,
          participant: rawMsg.key.participant ?? null,
          fromMe,
          anchorFromMe: fromMe,
          senderJid: canonicalSenderJid,
          senderName,
          text: info.text,
          timestampMs,
          createdAt: nowMs,
        });
      }

      // Compact archive routing: human text/caption <= 1024 bytes, allowlisted chats only, unless config stale
      if (
        isChatAllowlisted &&
        typeof info.text === 'string' &&
        info.text.trim().length > 0
      ) {
        const compactText = truncateUtf8(info.text, ASSISTANT_LIMITS.ARCHIVE_MAX_TEXT_BYTES);
        const details = extractMessageDetails(rawMsg);
        this.enqueueArchiveEvents([
          {
            id: deterministicId('messages.upsert', canonicalChatJid, messageId, 'notify'),
            eventType: 'messages.upsert',
            timestampMs,
            chatJid: canonicalChatJid,
            actorJid: fromMe ? null : canonicalSenderJid,
            messageId,
            fromMe,
            payload: {
              upsertType: 'notify',
              chatJid: canonicalChatJid,
              senderJid: fromMe ? null : canonicalSenderJid,
              senderName,
              messageId,
              fromMe,
              timestampMs,
              messageType: details.messageType,
              textContent: compactText,
              quotedMessageId: details.quotedMessageId,
            },
          },
        ]);
      }

      // Trigger policy evaluation:
      // - Owner (fromMe): explicit AI prefix or direct reply to bot message
      // - Inbound allowed group: group in allowlist AND (explicit AI prefix || direct bot quote || verified bot mention)
      // - Inbound allowed DM: DM in allowlist AND (explicit AI prefix || direct bot quote || verified bot mention)
      let shouldTrigger = false;
      if (fromMe) {
        shouldTrigger = hasAiPrefix || quotesBot;
      } else if (!policy.stale && policy.enabled && !isChatDenied) {
        if (isGroup) {
          shouldTrigger =
            anyAliasMatches(chatIdentity.aliases, policy.groupAllow) &&
            (hasAiPrefix || quotesBot || directSelfMention);
        } else {
          shouldTrigger =
            (anyAliasMatches(senderIdentity.aliases, policy.dmAllow) ||
              anyAliasMatches(chatIdentity.aliases, policy.dmAllow)) &&
            (hasAiPrefix || quotesBot || directSelfMention);
        }
      }

      if (!shouldTrigger) continue;

      if (isGroup && !groupMeta) {
        groupMeta = await this.getGroupMetadata(canonicalChatJid, nowMs);
      }

      const quoteDetails = groupMeta
        ? this.extractQuotedDetails({
            info,
            canonicalChatJid,
            chatAliases: chatIdentity.aliases,
            selfJids,
            groupMeta,
            nowMs,
          })
        : quotePrecheck;

      let chatName = null;
      let mentionedNames = [];
      let promptText = info.text ?? '';
      let mentionLookup = null;
      let mentionsBot = directSelfMention;

      if (isGroup) {
        chatName = sanitizeLabel(groupMeta?.subject, ASSISTANT_LIMITS.CHAT_NAME_MAX_BYTES);
        const mentionState = buildGroupMentionState({
          groupMeta,
          rawMentionedJids: info.mentionedJids,
          selfJids,
          sockUserName: this.sock?.user?.name ?? null,
          ringBuffer: this.ringBuffer,
          canonicalChatJid,
          nowMs,
          rawText: promptText,
          quoted: quoteDetails.quoted,
        });
        mentionsBot = mentionsBot || mentionState.mentionsBot;
        mentionedNames = mentionState.mentionedNames;
        promptText = mentionState.resolvedPromptText;
        mentionLookup = mentionState.mentionLookup;

        if (!senderName && !fromMe) {
          for (const sAlias of senderIdentity.aliases) {
            const pRec = mentionState.byAlias.get(sAlias);
            if (pRec?.displayName) {
              senderName = pRec.displayName;
              break;
            }
          }
        }
      }

      const mediaTarget = inspectMediaTarget({
        rawMsg,
        canonicalChatJid,
        chatAliases: chatIdentity.aliases,
        selfJids,
      });

      let context = null;
      if (fromMe) {
        const ringBudget = quoteDetails.quoted
          ? Math.max(4096, ASSISTANT_LIMITS.RING_SNAPSHOT_BYTES - 2560)
          : ASSISTANT_LIMITS.RING_SNAPSHOT_BYTES;
        context = this.ringBuffer.getSnapshot(canonicalChatJid, {
          excludeMessageId: messageId,
          maxBytes: ringBudget,
          nowMs,
        });
      }

      const addressedToBot = Boolean(quotesBot || mentionsBot);

      const jobPromise = this.enqueueTriggerJob({
        rawMsg,
        originalJid,
        canonicalChatJid,
        chatAliases: chatIdentity.aliases,
        chatType,
        chatName,
        canonicalSenderJid,
        senderAliases: senderIdentity.aliases,
        senderName,
        mentionedNames,
        mentionLookup,
        messageId,
        timestampMs,
        fromMe,
        text: promptText,
        addressedToBot,
        mediaTarget,
        context,
        quoted: quoteDetails.quoted,
      });
      scheduled.push(jobPromise);
    }

    return scheduled;
  }

  handleMessagesUpdate(updates) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    if (this.isConfigStale()) return;

    const normalized = normalizeMessagesUpdate(updates);
    const compactEdits = [];
    for (const ev of normalized) {
      if (!ev.chatJid || isIgnoredChatJid(ev.chatJid)) continue;
      if (this.store.isBotMessage(ev.messageId)) continue;
      const editedText = ev.payload?.editedText;
      if (typeof editedText !== 'string' || editedText.length === 0) continue;

      const canonicalChatJid = normalizeJid(ev.chatJid) ?? ev.chatJid;
      compactEdits.push({
        id: ev.id,
        eventType: 'messages.update',
        timestampMs: ev.timestampMs,
        chatJid: canonicalChatJid,
        actorJid: normalizeJid(ev.actorJid) ?? ev.actorJid,
        messageId: ev.messageId,
        fromMe: ev.fromMe,
        payload: {
          chatJid: canonicalChatJid,
          messageId: ev.messageId,
          editedText: truncateUtf8(editedText, ASSISTANT_LIMITS.ARCHIVE_MAX_TEXT_BYTES),
        },
      });
    }
    this.enqueueArchiveEvents(compactEdits);
  }

  handleMessagesDelete(del) {
    if (!del || this.isConfigStale()) return;
    const nowMs = this.nowFn();
    const events = [];

    if ('all' in del && del.all && del.jid && !isIgnoredChatJid(del.jid)) {
      const chatJid = normalizeJid(del.jid) ?? del.jid;
      events.push({
        id: deterministicId('messages.delete', chatJid, 'all', nowMs),
        eventType: 'messages.delete',
        timestampMs: nowMs,
        chatJid,
        payload: { all: true, chatJid },
      });
    } else if ('keys' in del && Array.isArray(del.keys)) {
      for (const k of del.keys) {
        if (!k?.remoteJid || isIgnoredChatJid(k.remoteJid)) continue;
        const chatJid = normalizeJid(k.remoteJid) ?? k.remoteJid;
        events.push({
          id: deterministicId('messages.delete', chatJid, k.id, nowMs),
          eventType: 'messages.delete',
          timestampMs: nowMs,
          chatJid,
          messageId: k.id ?? null,
          fromMe: k.fromMe ?? null,
          payload: { chatJid, messageId: k.id ?? null, fromMe: k.fromMe ?? null },
        });
      }
    }

    this.enqueueArchiveEvents(events);
  }

  handleCalls(calls) {
    if (!Array.isArray(calls) || calls.length === 0 || this.isConfigStale()) return;
    const events = normalizeCalls(calls).map((ev) => ({
      ...ev,
      chatJid: normalizeJid(ev.chatJid) ?? ev.chatJid,
      actorJid: normalizeJid(ev.actorJid) ?? ev.actorJid,
    }));
    this.enqueueArchiveEvents(events);
  }

  handleGroupUpsert(groups) {
    if (!Array.isArray(groups) || groups.length === 0 || this.isConfigStale()) return;
    const nowMs = this.nowFn();
    this.enqueueArchiveEvents(
      groups
        .filter((g) => g?.id && !isIgnoredChatJid(g.id))
        .map((g) => ({
          id: deterministicId('groups.upsert', g.id, g.subject, nowMs),
          eventType: 'groups.upsert',
          timestampMs: nowMs,
          chatJid: g.id,
          payload: {
            groupJid: g.id,
            action: 'upsert',
            subject: g.subject ?? null,
            size: g.size ?? g.participants?.length ?? null,
          },
        })),
    );
  }

  handleGroupUpdate(updates) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    for (const g of updates) {
      if (g?.id) this.groupMetadataCache.delete(normalizeJid(g.id) ?? g.id);
    }
    if (this.isConfigStale()) return;
    const nowMs = this.nowFn();
    this.enqueueArchiveEvents(
      updates
        .filter((g) => g?.id && !isIgnoredChatJid(g.id))
        .map((g) => ({
          id: deterministicId('groups.update', g.id, g.subject, nowMs),
          eventType: 'groups.update',
          timestampMs: nowMs,
          chatJid: g.id,
          payload: {
            groupJid: g.id,
            action: 'update',
            subject: g.subject ?? null,
          },
        })),
    );
  }

  handleGroupParticipantsUpdate(ev) {
    if (!ev?.id) return;
    this.groupMetadataCache.delete(normalizeJid(ev.id) ?? ev.id);
    if (isIgnoredChatJid(ev.id) || this.isConfigStale()) return;
    const nowMs = this.nowFn();
    const participants = Array.isArray(ev.participants) ? ev.participants.slice(0, 50) : [];
    this.enqueueArchiveEvents([
      {
        id: deterministicId('group-participants.update', ev.id, ev.action, participants.join(','), nowMs),
        eventType: 'group-participants.update',
        timestampMs: nowMs,
        chatJid: ev.id,
        actorJid: normalizeJid(ev.author) ?? ev.author ?? null,
        payload: {
          groupJid: ev.id,
          action: `participant_${ev.action}`,
          actorJid: normalizeJid(ev.author) ?? ev.author ?? null,
          participants,
        },
      },
    ]);
  }

  async safeReact(jid, key, emoji) {
    if (!this.sock?.sendMessage || !jid || !key) return;
    try {
      await this.sock.sendMessage(jid, { react: { text: emoji, key } });
    } catch (err) {
      this.logger?.debug?.({ err: err?.message, jid, emoji }, 'Reaction send failed');
    }
  }

  async safePresence(type, jid) {
    if (!this.sock?.sendPresenceUpdate || !jid) return;
    try {
      await this.sock.sendPresenceUpdate(type, jid);
    } catch (err) {
      this.logger?.debug?.({ err: err?.message, jid, type }, 'Presence update failed');
    }
  }

  async deliverReply({
    jobId,
    canonicalChatJid,
    originalJid,
    rawMsg,
    replyText,
    preallocatedOutboundId,
    progressKey = null,
    mentionLookup = null,
    skipFormatting = false,
  }) {
    const nowMs = this.nowFn();
    const existing = this.store.getJob(jobId);
    const formattedReply = skipFormatting ? replyText : AI_REPLY_HEADER + formatWhatsAppReply(replyText);
    const { text: wireText, mentions } = resolveOutgoingMentions(formattedReply, mentionLookup);
    const effectiveProgressKey = progressKey ?? parseJsonSafe(existing?.progress_key_json);

    if (effectiveProgressKey?.id) {
      const editTargetId = effectiveProgressKey.id;
      this.store.reserveOutboundBeforeSend({
        jobId,
        chatJid: canonicalChatJid,
        outboundId: editTargetId,
        replyText: wireText,
        updatedAt: nowMs,
      });

      try {
        const editContent =
          mentions.length > 0
            ? { text: wireText, mentions, edit: effectiveProgressKey }
            : { text: wireText, edit: effectiveProgressKey };
        const editedMsg = await this.sock.sendMessage(originalJid, editContent);
        if (editedMsg?.key?.id && editedMsg.key.id !== editTargetId) {
          this.store.recordBotMessage(editedMsg.key.id, canonicalChatJid, nowMs);
        }
        this.store.updateJobState({
          jobId,
          state: 'sent',
          outboundId: editTargetId,
          replyText: wireText,
          updatedAt: this.nowFn(),
        });
        this.ringBuffer.record({
          chatJid: canonicalChatJid,
          messageId: editTargetId,
          senderName: 'Assistant',
          fromMe: false,
          text: formattedReply,
          timestampMs: nowMs,
          nowMs,
        });
        this.store.recordLiveMessage({
          chatJid: canonicalChatJid,
          messageId: editTargetId,
          remoteJid: originalJid,
          fromMe: false,
          anchorFromMe: true,
          senderName: 'Assistant',
          text: formattedReply,
          timestampMs: nowMs,
          isAssistant: true,
          createdAt: nowMs,
        });
        return editTargetId;
      } catch (err) {
        this.logger?.warn(
          { jobId, editTargetId, err: err?.message ?? String(err) },
          'Progress message edit failed; falling back to new reply message',
        );
        this.store.setJobProgress({
          jobId,
          progressId: null,
          progressKeyJson: null,
          updatedAt: this.nowFn(),
        });
      }
    }

    const candidatePreallocated =
      preallocatedOutboundId && preallocatedOutboundId !== effectiveProgressKey?.id
        ? preallocatedOutboundId
        : null;
    const existingOutbound =
      existing?.outbound_id && existing.outbound_id !== effectiveProgressKey?.id
        ? existing.outbound_id
        : null;
    const outboundId =
      existingOutbound ||
      candidatePreallocated ||
      this.generateMessageIdFn(this.sock?.user?.id);

    this.store.reserveOutboundBeforeSend({
      jobId,
      chatJid: canonicalChatJid,
      outboundId,
      replyText: wireText,
      updatedAt: nowMs,
    });

    const msgContent = mentions.length > 0 ? { text: wireText, mentions } : { text: wireText };
    const sentMsg = await this.sock.sendMessage(
      originalJid,
      msgContent,
      { quoted: rawMsg, messageId: outboundId },
    );

    if (sentMsg?.key?.id && sentMsg.key.id !== outboundId) {
      this.store.recordBotMessage(sentMsg.key.id, canonicalChatJid, nowMs);
    }

    this.store.updateJobState({
      jobId,
      state: 'sent',
      outboundId,
      replyText: wireText,
      updatedAt: this.nowFn(),
    });
    this.ringBuffer.record({
      chatJid: canonicalChatJid,
      messageId: sentMsg?.key?.id ?? outboundId,
      senderName: 'Assistant',
      fromMe: false,
      text: formattedReply,
      timestampMs: nowMs,
      nowMs,
    });
    this.store.recordLiveMessage({
      chatJid: canonicalChatJid,
      messageId: sentMsg?.key?.id ?? outboundId,
      remoteJid: originalJid,
      fromMe: false,
      anchorFromMe: true,
      senderName: 'Assistant',
      text: formattedReply,
      timestampMs: nowMs,
      isAssistant: true,
      createdAt: nowMs,
    });
    return outboundId;
  }

  async pollJobStatusUntilDone(jobId) {
    for (const delayMs of this.statusRecoveryDelaysMs) {
      await this.sleepFn(delayMs);
      try {
        const res = await postSignedV2Json({
          url: this.endpoints.status,
          webhookSecret: this.webhookSecret,
          body: { instanceId: this.instanceId, jobId },
          timeoutMs: this.statusTimeoutMs,
          fetchFn: this.fetchFn,
          nowFn: this.nowFn,
        });
        if (!res.ok || !res.data) {
          if (res.status >= 400 && res.status < 500 && res.status !== 404) {
            return { status: 'failed', error: `Status HTTP ${res.status}` };
          }
          continue;
        }
        const status = res.data.state ?? res.data.status;
        if (status === 'ready' || status === 'completed') {
          return {
            status: 'completed',
            replyText: res.data.replyText ?? res.data.reply ?? res.data.text ?? null,
            outboundId: res.data.outboundId ?? null,
          };
        }
        if (
          status === 'failed' ||
          status === 'rejected' ||
          status === 'expired' ||
          status === 'missing' ||
          status === 'not_found'
        ) {
          return { status: 'failed', error: res.data.errorCode ?? res.data.error ?? status };
        }
      } catch (err) {
        this.logger?.debug?.({ jobId, err: err?.message }, 'Status recovery poll failed; continuing backoff');
      }
    }
    return { status: 'failed', error: 'Timed out waiting for job status recovery' };
  }

  enqueueTriggerJob(job) {
    const jobId = deterministicId(this.instanceId, job.canonicalChatJid, job.messageId);
    if (this.inFlightJobs.has(jobId)) {
      return Promise.resolve();
    }

    const inserted = this.store.insertJobIfAbsent({
      jobId,
      chatJid: job.canonicalChatJid,
      triggerMessageId: job.messageId,
      triggerKeyJson: JSON.stringify(job.rawMsg.key),
      state: 'pending',
      updatedAt: this.nowFn(),
    });
    if (!inserted) {
      return Promise.resolve();
    }

    this.inFlightJobs.add(jobId);
    const p = this.runTrackedJob(jobId, job).finally(() => {
      this.inFlightJobs.delete(jobId);
      this.activePromises.delete(p);
    });
    this.activePromises.add(p);
    return p;
  }

  async runTrackedJob(jobId, job) {
    const releaseChat = await this.chatMutex.acquire(job.canonicalChatJid);
    const releaseGlobal = await this.globalJobSemaphore.acquire();

    let typingTimer = null;
    let progressTimer = null;
    let spinnerTimer = null;
    let spinnerEdit = null;
    let releaseMedia = null;
    let reacted = false;
    const progressState = {
      cancelled: false,
      sentKey: null,
      sendingPromise: null,
      label: 'Thinking…',
    };
    const stopProgressAndWait = async () => {
      progressState.cancelled = true;
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (spinnerTimer) clearInterval(spinnerTimer);
      await progressState.sendingPromise;
      await spinnerEdit;
    };

    try {
      let summaryOrRingContext = job.context ?? null;
      if (job.fromMe && this.historyBackfill) {
        try {
          summaryOrRingContext = await this.historyBackfill.getSummaryContext({
            sock: this.sock,
            chatJid: job.canonicalChatJid,
            originalJid: job.originalJid,
            chatAliases: job.chatAliases,
            fromMe: job.fromMe,
            prompt: job.text,
            triggerMsg: job.rawMsg,
            existingContext: job.context,
            excludeMessageId: job.messageId,
          });
        } catch (err) {
          this.logger?.debug?.(
            { jobId, err: err?.message ?? String(err) },
            'History backfill failed; using ring buffer context',
          );
        }
      }

      const quotedContext =
        summaryOrRingContext && job.quoted
          ? {
              messageId: job.quoted.messageId ?? null,
              senderName:
                summaryOrRingContext.source === 'on_demand_history' ? 'on_demand_history' : 'ring_buffer',
              textContent: JSON.stringify({
                recentMessages: JSON.stringify(summaryOrRingContext.messages ?? []),
                quotedMessage: {
                  messageId: job.quoted.messageId ?? null,
                  senderName: job.quoted.senderName ?? null,
                  textContent: job.quoted.textContent ?? null,
                },
              }),
            }
          : summaryOrRingContext
            ? {
                messageId: null,
                senderName:
                  summaryOrRingContext.source === 'on_demand_history' ? 'on_demand_history' : 'ring_buffer',
                textContent: JSON.stringify(summaryOrRingContext.messages ?? []),
              }
            : job.quoted
              ? {
                  messageId: job.quoted.messageId,
                  senderName: job.quoted.senderName,
                  textContent: job.quoted.textContent,
                }
              : null;

      const prepareBody = {
        instanceId: this.instanceId,
        jobId,
        chatJid: job.canonicalChatJid,
        chatAliases: job.chatAliases,
        chatType: job.chatType,
        chatName: job.chatName ?? null,
        senderJid: job.canonicalSenderJid,
        actorJid: job.canonicalSenderJid,
        senderAliases: job.senderAliases,
        actorAliases: job.senderAliases,
        senderName: job.senderName ?? null,
        mentionedNames: Array.isArray(job.mentionedNames) ? job.mentionedNames : [],
        messageId: job.messageId,
        triggerMessageId: job.messageId,
        timestampMs: job.timestampMs,
        fromMe: job.fromMe,
        text: job.text,
        prompt: job.text,
        addressedToBot: job.addressedToBot,
        attachment: mapAttachmentMetaForWorker(job.mediaTarget?.attachmentMeta ?? null),
        quotedContext,
        quotedMessage: job.quoted ?? null,
      };

      const prepRes = await postSignedV2Json({
        url: this.endpoints.prepare,
        webhookSecret: this.webhookSecret,
        body: prepareBody,
        timeoutMs: this.prepareTimeoutMs,
        fetchFn: this.fetchFn,
        nowFn: this.nowFn,
      });

      if (!prepRes.ok || !prepRes.data || prepRes.data.ok === false) {
        if (prepRes.status >= 400 && prepRes.status < 500) {
          this.store.updateJobState({ jobId, state: 'skipped', updatedAt: this.nowFn() });
          return;
        }
        throw new Error(`Prepare HTTP ${prepRes.status}: ${prepRes.rawText?.slice(0, 160)}`);
      }

      const prepData = prepRes.data;
      this.applyWorkerOverrideUpdate({
        configRevision: prepData.configRevision,
        chatOverride: prepData.chatOverride,
      });

      if (
        prepData.allowed === false ||
        prepData.shouldRun === false ||
        prepData.decision === 'skip' ||
        prepData.decision === 'deny' ||
        prepData.decision === 'ignore' ||
        prepData.decision === 'rejected' ||
        prepData.decision === 'failed'
      ) {
        if (typeof prepData.replyText === 'string' && prepData.replyText.trim()) {
          await this.deliverReply({
            jobId,
            canonicalChatJid: job.canonicalChatJid,
            originalJid: job.originalJid,
            rawMsg: job.rawMsg,
            replyText: prepData.replyText,
            preallocatedOutboundId: prepData.outboundId ?? null,
            mentionLookup: job.mentionLookup,
          });
        }
        this.store.updateJobState({ jobId, state: 'skipped', updatedAt: this.nowFn() });
        return;
      }

      if (
        (prepData.decision === 'ready' || prepData.status === 'completed') &&
        typeof prepData.replyText === 'string' &&
        prepData.replyText.trim()
      ) {
        await this.deliverReply({
          jobId,
          canonicalChatJid: job.canonicalChatJid,
          originalJid: job.originalJid,
          rawMsg: job.rawMsg,
          replyText: prepData.replyText,
          preallocatedOutboundId: prepData.outboundId ?? null,
          mentionLookup: job.mentionLookup,
        });
        await this.safeReact(job.originalJid, job.rawMsg.key, '✅');
        return;
      }

      this.store.updateJobState({
        jobId,
        state: 'prepared',
        outboundId: prepData.outboundId ?? null,
        updatedAt: this.nowFn(),
      });

      if (prepData.allowMediaDownload && job.mediaTarget && this.isMediaBlockedByEgressGuard()) {
        await this.deliverReply({
          jobId,
          canonicalChatJid: job.canonicalChatJid,
          originalJid: job.originalJid,
          rawMsg: job.rawMsg,
          replyText: '⚠️ Media processing paused: monthly VM egress reached the 600 MiB media guardrail.',
          preallocatedOutboundId: prepData.outboundId ?? null,
          mentionLookup: job.mentionLookup,
        });
        this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
        await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
        await this.safePresence('paused', job.originalJid);
        return;
      }

      // Best-effort 👀 reaction + delayed composing presence + delayed single editable progress reply
      reacted = true;
      void this.safeReact(job.originalJid, job.rawMsg.key, '👀');
      typingTimer = setTimeout(() => {
        void this.safePresence('composing', job.originalJid);
      }, this.typingDelayMs);
      typingTimer.unref?.();

      const query = job.text.replace(AI_TRIGGER_REGEX, '').trim();
      if (/^(?:web(?: search)?|search (?:the )?web|duckduckgo)\b/i.test(query)) {
        progressState.label = 'Searching the web…';
      } else if (prepData.allowMediaDownload && job.mediaTarget) {
        progressState.label = 'Reading attachment…';
      } else if (/\b(summari[sz]e|recap|history|earlier|oldest)\b/i.test(query)) {
        progressState.label = 'Retrieving memories…';
      }
      const renderProgress = (phase) => `${AI_REPLY_HEADER}${MOON_PHASES[phase]} _✦ ${progressState.label}_`;

      const sendProgressNow = () => {
        if (progressState.cancelled || progressState.sendingPromise || !this.sock?.sendMessage) {
          return progressState.sendingPromise;
        }
        progressState.sendingPromise = (async () => {
          try {
            const pNow = this.nowFn();
            const progressId = prepData.outboundId || this.generateMessageIdFn(this.sock?.user?.id);
            this.store.recordBotMessage(progressId, job.canonicalChatJid, pNow);
            const sentProg = await this.sock.sendMessage(
              job.originalJid,
              { text: renderProgress(0) },
              { quoted: job.rawMsg, messageId: progressId },
            );
            if (sentProg?.key?.id && sentProg.key.id !== progressId) {
              this.store.recordBotMessage(sentProg.key.id, job.canonicalChatJid, pNow);
            }
            const progressKey = sentProg?.key ?? {
              remoteJid: job.originalJid,
              id: progressId,
              fromMe: true,
            };
            progressState.sentKey = progressKey;
            this.store.setJobProgress({
              jobId,
              progressId: progressKey.id ?? progressId,
              progressKeyJson: JSON.stringify(progressKey),
              updatedAt: this.nowFn(),
            });
            if (!progressState.cancelled) {
              let phase = 0;
              spinnerTimer = setInterval(() => {
                if (progressState.cancelled || spinnerEdit) return;
                phase = (phase + 1) % MOON_PHASES.length;
                spinnerEdit = this.sock.sendMessage(job.originalJid, {
                  text: renderProgress(phase), edit: progressKey,
                }).catch(() => {
                  clearInterval(spinnerTimer);
                }).finally(() => { spinnerEdit = null; });
              }, 3_000);
              spinnerTimer.unref?.();
            }
          } catch (err) {
            this.logger?.debug?.({ jobId, err: err?.message }, 'Progress message send failed');
          }
        })();
        return progressState.sendingPromise;
      };

      if (typeof this.progressDelayMs === 'number' && this.progressDelayMs === 0) {
        await sendProgressNow();
      } else if (typeof this.progressDelayMs === 'number' && this.progressDelayMs > 0) {
        progressTimer = setTimeout(() => {
          void sendProgressNow();
        }, this.progressDelayMs);
        progressTimer.unref?.();
      }

      let extractedAttachment = null;
      if (prepData.allowMediaDownload && job.mediaTarget) {
        releaseMedia = await this.mediaSemaphore.acquire();
        try {
          extractedAttachment = await this.extractMediaFn({
            target: job.mediaTarget,
            sock: this.sock,
            logger: this.logger,
          });
        } catch (err) {
          if (err instanceof MediaError) {
            clearTimeout(typingTimer);
            typingTimer = null;
            await stopProgressAndWait();
            const errReply = `⚠️ Could not process attachment: ${err.message}`;
            await this.deliverReply({
              jobId,
              canonicalChatJid: job.canonicalChatJid,
              originalJid: job.originalJid,
              rawMsg: job.rawMsg,
              replyText: errReply,
              preallocatedOutboundId: prepData.outboundId ?? null,
              progressKey: progressState.sentKey,
              mentionLookup: job.mentionLookup,
            });
            this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
            await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
            await this.safePresence('paused', job.originalJid);
            return;
          }
          throw err;
        }
      }

      if (progressState.label === 'Reading attachment…') progressState.label = 'Preparing your response…';
      this.store.updateJobState({ jobId, state: 'running', updatedAt: this.nowFn() });

      let runResult = null;
      let needsStatusRecovery = false;
      try {
        const runRes = await postSignedV2Json({
          url: this.endpoints.run,
          webhookSecret: this.webhookSecret,
          body: {
            instanceId: this.instanceId,
            jobId,
            runToken: prepData.runToken ?? null,
            media: mapMediaPayloadForWorker(extractedAttachment),
            attachment: extractedAttachment,
          },
          timeoutMs: this.runTimeoutMs,
          fetchFn: this.fetchFn,
          nowFn: this.nowFn,
        });

        const runDecision = runRes.data?.decision ?? runRes.data?.status;
        this.applyWorkerOverrideUpdate({
          configRevision: runRes.data?.configRevision,
          chatOverride: runRes.data?.chatOverride,
        });

        if (runRes.status === 202 || runDecision === 'running' || runDecision === 'pending') {
          needsStatusRecovery = true;
        } else if (runRes.ok && runRes.data && runRes.data.ok !== false) {
          runResult = {
            status: runDecision === 'ready' ? 'completed' : (runDecision ?? 'completed'),
            replyText: runRes.data.replyText ?? runRes.data.reply ?? runRes.data.text ?? null,
            outboundId: runRes.data.outboundId ?? prepData.outboundId ?? null,
          };
        } else if (runRes.status >= 500 || runRes.status === 409) {
          needsStatusRecovery = true;
        } else {
          throw new Error(`Run HTTP ${runRes.status}: ${runRes.rawText?.slice(0, 160)}`);
        }
      } catch (err) {
        // Network error or timeout during /jobs/run -> bounded status recovery
        if (err?.message?.startsWith('Run HTTP 4')) {
          throw err;
        }
        needsStatusRecovery = true;
      }

      if (needsStatusRecovery) {
        runResult = await this.pollJobStatusUntilDone(jobId);
      }

      if (releaseMedia) {
        releaseMedia();
        releaseMedia = null;
      }

      clearTimeout(typingTimer);
      typingTimer = null;
      await stopProgressAndWait();

      if (runResult?.status === 'completed' && typeof runResult.replyText === 'string' && runResult.replyText.trim()) {
        await this.deliverReply({
          jobId,
          canonicalChatJid: job.canonicalChatJid,
          originalJid: job.originalJid,
          rawMsg: job.rawMsg,
          replyText: runResult.replyText,
          preallocatedOutboundId: runResult.outboundId ?? prepData.outboundId ?? null,
          progressKey: progressState.sentKey,
          mentionLookup: job.mentionLookup,
        });
        await this.safeReact(job.originalJid, job.rawMsg.key, '✅');
        await this.safePresence('paused', job.originalJid);
      } else {
        if (progressState.sentKey) {
          try {
            await this.deliverReply({
              jobId,
              canonicalChatJid: job.canonicalChatJid,
              originalJid: job.originalJid,
              rawMsg: job.rawMsg,
              replyText: '⚠️ Sorry, I could not complete that request.',
              preallocatedOutboundId: prepData.outboundId ?? null,
              progressKey: progressState.sentKey,
              skipFormatting: true,
            });
          } catch {
            // Best-effort failure replacement
          }
        }
        this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
        await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
        await this.safePresence('paused', job.originalJid);
      }
    } catch (err) {
      this.logger?.warn({ jobId, err: err?.message ?? String(err) }, 'V2 AI job failed');
      await stopProgressAndWait();
      const current = this.store.getJob(jobId);
      if (current?.state !== 'sending') {
        if (progressState.sentKey) {
          try {
            await this.deliverReply({
              jobId,
              canonicalChatJid: job.canonicalChatJid,
              originalJid: job.originalJid,
              rawMsg: job.rawMsg,
              replyText: '⚠️ Sorry, I could not complete that request.',
              preallocatedOutboundId: null,
              progressKey: progressState.sentKey,
              skipFormatting: true,
            });
          } catch {
            // Best-effort failure replacement
          }
        }
        this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
      }
      if (reacted) {
        await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
      }
      await this.safePresence('paused', job.originalJid);
    } finally {
      progressState.cancelled = true;
      if (progressTimer) clearTimeout(progressTimer);
      if (spinnerTimer) clearInterval(spinnerTimer);
      if (typingTimer) clearTimeout(typingTimer);
      if (releaseMedia) releaseMedia();
      releaseGlobal();
      releaseChat();
    }
  }

  /**
   * Recovers unfinished jobs from job_journal across restarts without duplicating replies.
   */
  async recoverUnfinishedJobs() {
    if (!this.sock) return;
    const nowMs = this.nowFn();
    const rows = this.store.listRecoverableJobs(nowMs - ASSISTANT_LIMITS.RECOVERABLE_JOB_AGE_MS);

    for (const row of rows) {
      if (this.inFlightJobs.has(row.job_id)) continue;
      let triggerKey;
      try {
        triggerKey = JSON.parse(row.trigger_key_json);
      } catch {
        this.store.updateJobState({ jobId: row.job_id, state: 'failed', updatedAt: nowMs });
        continue;
      }

      const originalJid = triggerKey?.remoteJid;
      if (!originalJid) {
        this.store.updateJobState({ jobId: row.job_id, state: 'failed', updatedAt: nowMs });
        continue;
      }

      const syntheticQuoted = { key: triggerKey, message: { conversation: '' } };
      const savedProgressKey = parseJsonSafe(row.progress_key_json);

      try {
        if (row.state === 'sending' && typeof row.reply_text === 'string' && row.reply_text.trim()) {
          await this.deliverReply({
            jobId: row.job_id,
            canonicalChatJid: row.chat_jid,
            originalJid,
            rawMsg: syntheticQuoted,
            replyText: row.reply_text,
            preallocatedOutboundId: row.outbound_id,
            progressKey: savedProgressKey,
            skipFormatting: true,
          });
          await this.safeReact(originalJid, triggerKey, '✅');
          await this.safePresence('paused', originalJid);
          continue;
        }

        // Check /bridge/v2/jobs/status for prepared or running jobs
        const statusRes = await postSignedV2Json({
          url: this.endpoints.status,
          webhookSecret: this.webhookSecret,
          body: { instanceId: this.instanceId, jobId: row.job_id },
          timeoutMs: this.statusTimeoutMs,
          fetchFn: this.fetchFn,
          nowFn: this.nowFn,
        });

        const status = statusRes.data?.state ?? statusRes.data?.status;
        const replyText = statusRes.data?.replyText ?? statusRes.data?.reply ?? statusRes.data?.text;
        if (
          statusRes.ok &&
          (status === 'ready' || status === 'completed') &&
          typeof replyText === 'string' &&
          replyText.trim()
        ) {
          await this.deliverReply({
            jobId: row.job_id,
            canonicalChatJid: row.chat_jid,
            originalJid,
            rawMsg: syntheticQuoted,
            replyText,
            preallocatedOutboundId: statusRes.data?.outboundId ?? row.outbound_id,
            progressKey: savedProgressKey,
          });
          await this.safeReact(originalJid, triggerKey, '✅');
          await this.safePresence('paused', originalJid);
        } else if (
          status === 'failed' ||
          status === 'rejected' ||
          status === 'expired' ||
          status === 'missing' ||
          status === 'not_found'
        ) {
          if (savedProgressKey?.id) {
            try {
              await this.deliverReply({
                jobId: row.job_id,
                canonicalChatJid: row.chat_jid,
                originalJid,
                rawMsg: syntheticQuoted,
                replyText: '⚠️ Sorry, I could not complete that request.',
                preallocatedOutboundId: row.outbound_id,
                progressKey: savedProgressKey,
                skipFormatting: true,
              });
            } catch {
              // ignore best-effort edit failure
            }
          }
          this.store.updateJobState({ jobId: row.job_id, state: 'failed', updatedAt: this.nowFn() });
          await this.safeReact(originalJid, triggerKey, '❌');
          await this.safePresence('paused', originalJid);
        } else if (status === 'running' || status === 'prepared' || status === 'admitting' || status === 'pending') {
          this.inFlightJobs.add(row.job_id);
          const p = (async () => {
            try {
              const recovered = await this.pollJobStatusUntilDone(row.job_id);
              if (
                recovered?.status === 'completed' &&
                typeof recovered.replyText === 'string' &&
                recovered.replyText.trim()
              ) {
                await this.deliverReply({
                  jobId: row.job_id,
                  canonicalChatJid: row.chat_jid,
                  originalJid,
                  rawMsg: syntheticQuoted,
                  replyText: recovered.replyText,
                  preallocatedOutboundId: recovered.outboundId ?? row.outbound_id,
                  progressKey: savedProgressKey,
                });
                await this.safeReact(originalJid, triggerKey, '✅');
                await this.safePresence('paused', originalJid);
              } else {
                if (savedProgressKey?.id) {
                  try {
                    await this.deliverReply({
                      jobId: row.job_id,
                      canonicalChatJid: row.chat_jid,
                      originalJid,
                      rawMsg: syntheticQuoted,
                      replyText: '⚠️ Sorry, I could not complete that request.',
                      preallocatedOutboundId: row.outbound_id,
                      progressKey: savedProgressKey,
                      skipFormatting: true,
                    });
                  } catch {
                    // ignore best-effort edit failure
                  }
                }
                this.store.updateJobState({ jobId: row.job_id, state: 'failed', updatedAt: this.nowFn() });
                await this.safeReact(originalJid, triggerKey, '❌');
                await this.safePresence('paused', originalJid);
              }
            } finally {
              this.inFlightJobs.delete(row.job_id);
              this.activePromises.delete(p);
            }
          })();
          this.activePromises.add(p);
        }
      } catch (err) {
        this.logger?.warn({ jobId: row.job_id, err: err?.message }, 'Failed recovering unfinished job');
      }
    }
  }

  async waitForActiveJobs() {
    while (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises]);
    }
  }

  async shutdown() {
    this.historyBackfill?.cancelPending?.('SHUTDOWN');
    if (this.configTimer) {
      clearInterval(this.configTimer);
      this.configTimer = null;
    }
    if (this.archiveTimer) {
      clearTimeout(this.archiveTimer);
      this.archiveTimer = null;
    }
    await this.waitForActiveJobs();
    await this.flushArchive();
    this.store.close();
  }
}
