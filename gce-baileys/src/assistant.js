import fsSync from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateMessageIDV2 } from '@whiskeysockets/baileys';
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
  CONFIG_SYNC_INTERVAL_MS: 10 * 60 * 1000,
  CONFIG_STALE_MS: 15 * 60 * 1000,
  LIVE_PAST_WINDOW_MS: 2 * 60 * 1000,
  LIVE_FUTURE_WINDOW_MS: 30 * 1000,
  RING_MAX_PER_CHAT: 50,
  RING_MAX_CHATS: 100,
  RING_TTL_MS: 24 * 60 * 60 * 1000,
  RING_MAX_BYTES: 8 * 1024 * 1024,
  RING_SNAPSHOT_BYTES: 16 * 1024,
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
  MAX_CONCURRENT_JOBS: 2,
  MAX_CONCURRENT_PER_CHAT: 1,
  MAX_CONCURRENT_MEDIA: 1,
  RECOVERABLE_JOB_AGE_MS: 15 * 60 * 1000,
};

const AI_TRIGGER_REGEX = /^!ai(?:\s|$)/i;
const HISTORY_QUESTION_REGEX =
  /\b(summari[sz]e|summari[sz]ation|summary|recap|tl;?dr|catch\s*(?:me\s*)?up|missed|history|scrollback|earlier|previous(?:ly)?|before\s+this|above\s+messages?|chat\s+(?:context|log|history)|conversation|context|discussed|talking\s+about|what\s+(?:did|was|were|happened|is\s+going\s+on)|who\s+said|(?:last|recent)\s+(?:\d+|few)\s+messages?)\b/i;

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
    `);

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

/**
 * Extracts trigger text, media presence, and quote ID from unwrapped safe message content.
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

  if (typeof content.conversation === 'string') {
    return {
      kind: 'text',
      text: content.conversation,
      triggerText: content.conversation,
      quotedMessageId: null,
      hasContent: true,
    };
  }
  if (content.extendedTextMessage) {
    const text = content.extendedTextMessage.text ?? '';
    return {
      kind: 'text',
      text,
      triggerText: text,
      quotedMessageId: content.extendedTextMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }
  if (content.imageMessage) {
    const caption = content.imageMessage.caption ?? '';
    return {
      kind: 'image',
      text: caption,
      triggerText: caption,
      quotedMessageId: content.imageMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }
  if (content.videoMessage) {
    const caption = content.videoMessage.caption ?? '';
    return {
      kind: 'video',
      text: caption,
      triggerText: caption,
      quotedMessageId: content.videoMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }
  if (content.audioMessage) {
    return {
      kind: 'audio',
      text: '',
      triggerText: '',
      quotedMessageId: content.audioMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }
  if (content.documentMessage) {
    const caption = content.documentMessage.caption ?? '';
    return {
      kind: 'document',
      text: caption || content.documentMessage.fileName || '',
      triggerText: caption,
      quotedMessageId: content.documentMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }
  if (content.stickerMessage) {
    return {
      kind: 'sticker',
      text: '',
      triggerText: '',
      quotedMessageId: content.stickerMessage.contextInfo?.stanzaId ?? null,
      hasContent: true,
    };
  }

  return null;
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
    this.sock = sock;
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
    const nextRev = typeof configRevision === 'number' ? configRevision : cached.revision;
    this.store.upsertCachedConfig({
      revision: nextRev,
      settingsJson: JSON.stringify(settings),
      lastSyncedAt: cached.lastSyncedAt || nowMs,
    });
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
      const senderName = rawMsg.pushName ?? (fromMe ? this.sock?.user?.name ?? null : null);
      const trimmedTrigger = (info.triggerText ?? '').trim();
      const hasAiPrefix = AI_TRIGGER_REGEX.test(trimmedTrigger);
      const quotesBot = Boolean(info.quotedMessageId && this.store.isBotMessage(info.quotedMessageId));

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

      // Ring buffer captures eligible human text/captions (excluding !ai command invocations)
      if (!hasAiPrefix && typeof info.text === 'string' && info.text.trim().length > 0) {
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

      // Trigger policy evaluation
      let shouldTrigger = false;
      if (fromMe) {
        shouldTrigger = hasAiPrefix;
      } else if (!policy.stale && policy.enabled && !isChatDenied) {
        if (isGroup) {
          shouldTrigger =
            anyAliasMatches(chatIdentity.aliases, policy.groupAllow) && (hasAiPrefix || quotesBot);
        } else {
          shouldTrigger =
            anyAliasMatches(senderIdentity.aliases, policy.dmAllow) ||
            anyAliasMatches(chatIdentity.aliases, policy.dmAllow);
        }
      }

      if (!shouldTrigger) continue;

      const mediaTarget = inspectMediaTarget({
        rawMsg,
        canonicalChatJid,
        chatAliases: chatIdentity.aliases,
        selfJids: this.getSelfJids(),
      });

      let context = null;
      if (
        fromMe &&
        hasAiPrefix &&
        !isChatAllowlisted &&
        HISTORY_QUESTION_REGEX.test(trimmedTrigger)
      ) {
        context = this.ringBuffer.getSnapshot(canonicalChatJid, {
          excludeMessageId: messageId,
          maxBytes: ASSISTANT_LIMITS.RING_SNAPSHOT_BYTES,
          nowMs,
        });
      }

      const jobPromise = this.enqueueTriggerJob({
        rawMsg,
        originalJid,
        canonicalChatJid,
        chatAliases: chatIdentity.aliases,
        chatType,
        canonicalSenderJid,
        senderAliases: senderIdentity.aliases,
        senderName,
        messageId,
        timestampMs,
        fromMe,
        text: info.text ?? '',
        addressedToBot: true,
        mediaTarget,
        context,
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
    if (!Array.isArray(updates) || updates.length === 0 || this.isConfigStale()) return;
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
    if (!ev?.id || isIgnoredChatJid(ev.id) || this.isConfigStale()) return;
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

  async deliverReply({ jobId, canonicalChatJid, originalJid, rawMsg, replyText, preallocatedOutboundId }) {
    const nowMs = this.nowFn();
    const existing = this.store.getJob(jobId);
    const outboundId =
      existing?.outbound_id ||
      preallocatedOutboundId ||
      this.generateMessageIdFn(this.sock?.user?.id);

    this.store.reserveOutboundBeforeSend({
      jobId,
      chatJid: canonicalChatJid,
      outboundId,
      replyText,
      updatedAt: nowMs,
    });

    const sentMsg = await this.sock.sendMessage(
      originalJid,
      { text: replyText },
      { quoted: rawMsg, messageId: outboundId },
    );

    if (sentMsg?.key?.id && sentMsg.key.id !== outboundId) {
      this.store.recordBotMessage(sentMsg.key.id, canonicalChatJid, nowMs);
    }

    this.store.updateJobState({
      jobId,
      state: 'sent',
      outboundId,
      replyText,
      updatedAt: this.nowFn(),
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
    let releaseMedia = null;
    let reacted = false;

    try {
      const prepareBody = {
        instanceId: this.instanceId,
        jobId,
        chatJid: job.canonicalChatJid,
        chatAliases: job.chatAliases,
        chatType: job.chatType,
        senderJid: job.canonicalSenderJid,
        actorJid: job.canonicalSenderJid,
        senderAliases: job.senderAliases,
        actorAliases: job.senderAliases,
        senderName: job.senderName,
        messageId: job.messageId,
        triggerMessageId: job.messageId,
        timestampMs: job.timestampMs,
        fromMe: job.fromMe,
        text: job.text,
        prompt: job.text,
        addressedToBot: job.addressedToBot,
        attachment: mapAttachmentMetaForWorker(job.mediaTarget?.attachmentMeta ?? null),
        context: job.context ?? null,
        quotedContext: job.context
          ? {
              messageId: null,
              senderName: 'ring_buffer',
              textContent: JSON.stringify(job.context.messages ?? []),
            }
          : null,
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

      // Best-effort 👀 reaction + delayed composing presence
      reacted = true;
      void this.safeReact(job.originalJid, job.rawMsg.key, '👀');
      typingTimer = setTimeout(() => {
        void this.safePresence('composing', job.originalJid);
      }, this.typingDelayMs);
      typingTimer.unref?.();

      let extractedAttachment = null;
      if (prepData.allowMediaDownload && job.mediaTarget) {
        if (this.isMediaBlockedByEgressGuard()) {
          clearTimeout(typingTimer);
          typingTimer = null;
          await this.deliverReply({
            jobId,
            canonicalChatJid: job.canonicalChatJid,
            originalJid: job.originalJid,
            rawMsg: job.rawMsg,
            replyText: '⚠️ Media processing paused: monthly VM egress reached the 600 MiB media guardrail.',
            preallocatedOutboundId: prepData.outboundId ?? null,
          });
          this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
          await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
          await this.safePresence('paused', job.originalJid);
          return;
        }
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
            const errReply = `⚠️ Could not process attachment: ${err.message}`;
            await this.deliverReply({
              jobId,
              canonicalChatJid: job.canonicalChatJid,
              originalJid: job.originalJid,
              rawMsg: job.rawMsg,
              replyText: errReply,
              preallocatedOutboundId: prepData.outboundId ?? null,
            });
            this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
            await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
            await this.safePresence('paused', job.originalJid);
            return;
          }
          throw err;
        }
      }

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

      if (runResult?.status === 'completed' && typeof runResult.replyText === 'string' && runResult.replyText.trim()) {
        await this.deliverReply({
          jobId,
          canonicalChatJid: job.canonicalChatJid,
          originalJid: job.originalJid,
          rawMsg: job.rawMsg,
          replyText: runResult.replyText,
          preallocatedOutboundId: runResult.outboundId ?? prepData.outboundId ?? null,
        });
        await this.safeReact(job.originalJid, job.rawMsg.key, '✅');
        await this.safePresence('paused', job.originalJid);
      } else {
        this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
        await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
        await this.safePresence('paused', job.originalJid);
      }
    } catch (err) {
      this.logger?.warn({ jobId, err: err?.message ?? String(err) }, 'V2 AI job failed');
      const current = this.store.getJob(jobId);
      if (current?.state !== 'sending') {
        this.store.updateJobState({ jobId, state: 'failed', updatedAt: this.nowFn() });
      }
      if (reacted) {
        await this.safeReact(job.originalJid, job.rawMsg.key, '❌');
      }
      await this.safePresence('paused', job.originalJid);
    } finally {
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

      try {
        if (row.state === 'sending' && typeof row.reply_text === 'string' && row.reply_text.trim()) {
          await this.deliverReply({
            jobId: row.job_id,
            canonicalChatJid: row.chat_jid,
            originalJid,
            rawMsg: syntheticQuoted,
            replyText: row.reply_text,
            preallocatedOutboundId: row.outbound_id,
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
                });
                await this.safeReact(originalJid, triggerKey, '✅');
                await this.safePresence('paused', originalJid);
              } else {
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
