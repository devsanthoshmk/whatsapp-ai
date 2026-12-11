import { proto } from '@whiskeysockets/baileys';
import {
  extractMessageDetails,
  isIgnoredChatJid,
  isViewOnceOrEphemeral,
  normalizeJid,
  toEpochMs,
  truncateUtf8,
  unwrapSafeMessageContent,
} from './normalize.js';

const ON_DEMAND_SYNC_TYPE = proto?.HistorySync?.HistorySyncType?.ON_DEMAND ?? 6;

export const HISTORY_BACKFILL_LIMITS = {
  MIN_COUNT: 1,
  DEFAULT_COUNT: 25,
  MAX_COUNT: 50,
  DEFAULT_TIMEOUT_MS: 10_000,
  MAX_TIMEOUT_MS: 20_000,
  CHUNK_SETTLE_MS: 1_000,
  MAX_CHUNKS_PER_REQUEST: 4,
  MAX_RAW_MESSAGES_PER_REQUEST: 100,
  CHAT_COOLDOWN_MS: 30_000,
  MAX_TEXT_BYTES: 1024,
  MAX_SNAPSHOT_BYTES: 14 * 1024,
  MAX_SUMMARY_MESSAGES: 50,
  CACHE_MAX_CHATS: 20,
  CACHE_MAX_PER_CHAT: 50,
  CACHE_TTL_MS: 30 * 60 * 1000,
  CACHE_MAX_TOTAL_BYTES: 2 * 1024 * 1024,
};

const SUMMARY_HINT_REGEX =
  /\b(summari[sz]e|summari[sz]ation|summary|recap|tl;?dr|catch\s*(?:me\s*)?up|what\s+did\s+i\s+miss|older\s+(?:messages?|history)|earlier\s+(?:messages?|history)|chat\s+history|scrollback|how\s+far\s+back|oldest\s+message)\b/i;

const EXPLICIT_OLDER_REGEX =
  /\b(older|earlier|history|scrollback|before\s+that|before\s+this|how\s+far\s+back|oldest)\b/i;

const SUMMARY_COUNT_REGEX =
  /\b(?:last|past|previous|older|recent|summari[sz]e|recap)\s+(?:last\s+)?(\d{1,3})\b/i;

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * Parses an owner prompt to check whether it requests a summary/history recap
 * and extracts a bounded target message count.
 */
export function parseSummaryBackfillRequest(prompt, {
  defaultCount = HISTORY_BACKFILL_LIMITS.DEFAULT_COUNT,
  maxCount = HISTORY_BACKFILL_LIMITS.MAX_COUNT,
} = {}) {
  if (typeof prompt !== 'string') {
    return { isSummary: false, requestedCount: defaultCount, explicitOlder: false };
  }
  const stripped = prompt
    .trim()
    .replace(/^(?:!ai|\/?@ai(?:-s)?)(?:\s+|$)/i, '')
    .replace(/(?:^|\s)(?:--|\/)serious(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) {
    return { isSummary: false, requestedCount: defaultCount, explicitOlder: false };
  }

  const isSummary = SUMMARY_HINT_REGEX.test(stripped);
  const explicitOlder = EXPLICIT_OLDER_REGEX.test(stripped);
  const countMatch = SUMMARY_COUNT_REGEX.exec(stripped);
  const parsedCount = countMatch ? Number(countMatch[1]) : defaultCount;
  const requestedCount = clampInt(
    parsedCount,
    defaultCount,
    HISTORY_BACKFILL_LIMITS.MIN_COUNT,
    maxCount,
  );

  return { isSummary, requestedCount, explicitOlder };
}

function buildContactNameMap(contacts) {
  const map = new Map();
  if (!Array.isArray(contacts)) return map;
  for (const c of contacts) {
    if (!c || typeof c !== 'object') continue;
    const jid = normalizeJid(c.id);
    if (!jid) continue;
    const name = c.name || c.notify || c.verifiedName || null;
    if (typeof name === 'string' && name.trim().length > 0) {
      map.set(jid, name.trim());
    }
  }
  return map;
}

export function extractBackfillText(rawMsg) {
  if (!rawMsg?.message) return null;
  if (isViewOnceOrEphemeral(rawMsg.message)) return null;

  const content = unwrapSafeMessageContent(rawMsg.message);
  if (!content || typeof content !== 'object') return null;

  if (
    content.reactionMessage ||
    content.encReactionMessage ||
    content.pollUpdateMessage ||
    content.protocolMessage
  ) {
    return null;
  }

  const details = extractMessageDetails(rawMsg);
  if (details.messageType === 'protocol' || details.messageType === 'reaction' || details.messageType === 'stub') {
    return null;
  }

  const text = typeof details.textContent === 'string' ? details.textContent.trim() : '';
  if (!text || /^(?:protocol:\d+|(?:this message was|you|message) deleted(?: this message)?|deleted message)\.?$/i.test(text)) {
    return null;
  }
  return text;
}

function toSnapshotMessage(entry) {
  return {
    messageId: entry.messageId,
    senderJid: entry.senderJid,
    senderName: entry.senderName,
    fromMe: entry.fromMe,
    text: entry.text,
    timestampMs: entry.timestampMs,
  };
}

function fitMessagesWithinByteCap(messages, maxBytes) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const selected = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = toSnapshotMessage(messages[i]);
    const nextPayload = {
      source: 'on_demand_history',
      messages: [candidate, ...selected],
    };
    if (Buffer.byteLength(JSON.stringify(nextPayload), 'utf8') <= maxBytes) {
      selected.unshift(candidate);
      continue;
    }
    if (selected.length === 0) {
      const overhead = Buffer.byteLength(
        JSON.stringify({ source: 'on_demand_history', messages: [{ ...candidate, text: '' }] }),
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
  return selected;
}

function mergeAndSortMessages(lists, { excludeMessageId = null, maxMessages = HISTORY_BACKFILL_LIMITS.MAX_SUMMARY_MESSAGES } = {}) {
  const byId = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const msg of list) {
      if (!msg || typeof msg !== 'object') continue;
      if (!msg.messageId || (excludeMessageId && msg.messageId === excludeMessageId)) continue;
      if (typeof msg.text !== 'string' || msg.text.trim().length === 0) continue;
      if (!Number.isFinite(msg.timestampMs) || msg.timestampMs <= 0) continue;

      const prev = byId.get(msg.messageId);
      if (!prev || (!prev.remoteJid && msg.remoteJid)) {
        byId.set(msg.messageId, msg);
      }
    }
  }

  const sorted = [...byId.values()].sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    return String(a.messageId).localeCompare(String(b.messageId));
  });

  if (sorted.length > maxMessages) {
    return sorted.slice(sorted.length - maxMessages);
  }
  return sorted;
}

/**
 * Bounded, VM-memory-only LRU + TTL cache for backfilled chat messages (>24h older history).
 */
class BackfillMemoryCache {
  constructor({
    maxChats = HISTORY_BACKFILL_LIMITS.CACHE_MAX_CHATS,
    maxPerChat = HISTORY_BACKFILL_LIMITS.CACHE_MAX_PER_CHAT,
    ttlMs = HISTORY_BACKFILL_LIMITS.CACHE_TTL_MS,
    maxTotalBytes = HISTORY_BACKFILL_LIMITS.CACHE_MAX_TOTAL_BYTES,
  } = {}) {
    this.maxChats = maxChats;
    this.maxPerChat = maxPerChat;
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
    this.chats = new Map();
    this.totalBytes = 0;
  }

  estimateEntryBytes(entry) {
    return (
      Buffer.byteLength(entry.text ?? '', 'utf8') +
      Buffer.byteLength(entry.senderName ?? '', 'utf8') +
      Buffer.byteLength(entry.senderJid ?? '', 'utf8') +
      Buffer.byteLength(entry.messageId ?? '', 'utf8') +
      Buffer.byteLength(entry.remoteJid ?? '', 'utf8') +
      64
    );
  }

  pruneExpired(nowMs = Date.now()) {
    const cutoff = nowMs - this.ttlMs;
    for (const [chatJid, bucket] of this.chats) {
      if (bucket.cachedAtMs < cutoff) {
        this.totalBytes -= bucket.bytes;
        this.chats.delete(chatJid);
      }
    }
  }

  upsertMessages(chatJid, entries, nowMs = Date.now()) {
    if (!chatJid || !Array.isArray(entries) || entries.length === 0) return;
    this.pruneExpired(nowMs);

    const existing = this.chats.get(chatJid);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.chats.delete(chatJid);
    }

    const merged = mergeAndSortMessages([existing?.messages ?? [], entries], {
      maxMessages: this.maxPerChat,
    }).map((entry) => ({
      ...entry,
      bytes: this.estimateEntryBytes(entry),
    }));

    const bucketBytes = merged.reduce((sum, e) => sum + e.bytes, 0);
    if (bucketBytes > this.maxTotalBytes) return;

    const bucket = {
      messages: merged,
      bytes: bucketBytes,
      cachedAtMs: nowMs,
    };
    this.chats.set(chatJid, bucket);
    this.totalBytes += bucketBytes;

    while (this.chats.size > this.maxChats) {
      const oldestKey = this.chats.keys().next().value;
      const oldest = this.chats.get(oldestKey);
      this.totalBytes -= oldest.bytes;
      this.chats.delete(oldestKey);
    }

    while (this.totalBytes > this.maxTotalBytes && this.chats.size > 0) {
      const oldestKey = this.chats.keys().next().value;
      const oldest = this.chats.get(oldestKey);
      this.totalBytes -= oldest.bytes;
      this.chats.delete(oldestKey);
    }
  }

  getMessages(chatJid, nowMs = Date.now()) {
    this.pruneExpired(nowMs);
    const bucket = this.chats.get(chatJid);
    if (!bucket) return [];
    // Touch LRU
    this.chats.delete(chatJid);
    this.chats.set(chatJid, bucket);
    return bucket.messages;
  }

  clear() {
    this.chats.clear();
    this.totalBytes = 0;
  }
}

/**
 * Bounded, owner-only on-demand WhatsApp history backfill coordinator using
 * Baileys `fetchMessageHistory` and `messaging-history.set`.
 * Never triggers AI jobs from backfilled messages.
 */
export class HistoryBackfill {
  constructor({
    logger = null,
    nowFn = Date.now,
    isBotMessage = null,
    defaultCount = HISTORY_BACKFILL_LIMITS.DEFAULT_COUNT,
    maxCount = HISTORY_BACKFILL_LIMITS.MAX_COUNT,
    timeoutMs = HISTORY_BACKFILL_LIMITS.DEFAULT_TIMEOUT_MS,
    maxTimeoutMs = HISTORY_BACKFILL_LIMITS.MAX_TIMEOUT_MS,
    chunkSettleMs = HISTORY_BACKFILL_LIMITS.CHUNK_SETTLE_MS,
    maxChunksPerRequest = HISTORY_BACKFILL_LIMITS.MAX_CHUNKS_PER_REQUEST,
    maxRawMessagesPerRequest = HISTORY_BACKFILL_LIMITS.MAX_RAW_MESSAGES_PER_REQUEST,
    cooldownMs = HISTORY_BACKFILL_LIMITS.CHAT_COOLDOWN_MS,
    maxTextBytes = HISTORY_BACKFILL_LIMITS.MAX_TEXT_BYTES,
    maxSnapshotBytes = HISTORY_BACKFILL_LIMITS.MAX_SNAPSHOT_BYTES,
    maxSummaryMessages = HISTORY_BACKFILL_LIMITS.MAX_SUMMARY_MESSAGES,
    cacheMaxChats = HISTORY_BACKFILL_LIMITS.CACHE_MAX_CHATS,
    cacheMaxPerChat = HISTORY_BACKFILL_LIMITS.CACHE_MAX_PER_CHAT,
    cacheTtlMs = HISTORY_BACKFILL_LIMITS.CACHE_TTL_MS,
    cacheMaxTotalBytes = HISTORY_BACKFILL_LIMITS.CACHE_MAX_TOTAL_BYTES,
  } = {}) {
    this.logger = logger;
    this.nowFn = nowFn;
    this.isBotMessage = isBotMessage;
    this.defaultCount = clampInt(defaultCount, HISTORY_BACKFILL_LIMITS.DEFAULT_COUNT, 1, HISTORY_BACKFILL_LIMITS.MAX_COUNT);
    this.maxCount = clampInt(maxCount, HISTORY_BACKFILL_LIMITS.MAX_COUNT, 1, HISTORY_BACKFILL_LIMITS.MAX_COUNT);
    this.maxTimeoutMs = clampInt(maxTimeoutMs, HISTORY_BACKFILL_LIMITS.MAX_TIMEOUT_MS, 100, 60_000);
    this.timeoutMs = clampInt(timeoutMs, HISTORY_BACKFILL_LIMITS.DEFAULT_TIMEOUT_MS, 50, this.maxTimeoutMs);
    this.chunkSettleMs = clampInt(chunkSettleMs, HISTORY_BACKFILL_LIMITS.CHUNK_SETTLE_MS, 0, this.maxTimeoutMs);
    this.maxChunksPerRequest = clampInt(maxChunksPerRequest, HISTORY_BACKFILL_LIMITS.MAX_CHUNKS_PER_REQUEST, 1, 10);
    this.maxRawMessagesPerRequest = clampInt(
      maxRawMessagesPerRequest,
      HISTORY_BACKFILL_LIMITS.MAX_RAW_MESSAGES_PER_REQUEST,
      1,
      500,
    );
    this.cooldownMs = clampInt(cooldownMs, HISTORY_BACKFILL_LIMITS.CHAT_COOLDOWN_MS, 0, 3_600_000);
    this.maxTextBytes = clampInt(maxTextBytes, HISTORY_BACKFILL_LIMITS.MAX_TEXT_BYTES, 64, 4096);
    this.maxSnapshotBytes = clampInt(maxSnapshotBytes, HISTORY_BACKFILL_LIMITS.MAX_SNAPSHOT_BYTES, 512, 20 * 1024);
    this.maxSummaryMessages = clampInt(maxSummaryMessages, HISTORY_BACKFILL_LIMITS.MAX_SUMMARY_MESSAGES, 1, 50);

    this.cache = new BackfillMemoryCache({
      maxChats: cacheMaxChats,
      maxPerChat: cacheMaxPerChat,
      ttlMs: cacheTtlMs,
      maxTotalBytes: cacheMaxTotalBytes,
    });
    this.lastFetchByChat = new Map(); // canonicalChatJid -> epochMs
    this.activeRequest = null;
  }

  getCachedMessages(chatJid, nowMs = this.nowFn()) {
    const canonical = normalizeJid(chatJid) ?? chatJid;
    if (!canonical) return [];
    return this.cache.getMessages(canonical, nowMs).map(toSnapshotMessage);
  }

  cancelPending(reason = 'CANCELLED') {
    const req = this.activeRequest;
    if (!req || req.finished) return false;
    req.finish({
      ok: false,
      status: 'cancelled',
      reason,
    });
    return true;
  }

  clear() {
    this.cancelPending('CLEARED');
    this.cache.clear();
    this.lastFetchByChat.clear();
  }

  /**
   * Handles Baileys `messaging-history.set` events.
   * Only ingests ON_DEMAND chunks matching an active request and scoped to the requested chat.
   * Never triggers AI jobs.
   */
  async handleMessagingHistorySet(historySet) {
    if (!historySet || typeof historySet !== 'object') {
      return { matched: false, reason: 'INVALID_EVENT', ingestedCount: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 };
    }

    if (historySet.syncType !== ON_DEMAND_SYNC_TYPE) {
      return {
        matched: false,
        reason: 'NON_ON_DEMAND_SYNC_TYPE',
        ingestedCount: 0,
        droppedOtherChatCount: 0,
        droppedInvalidCount: 0,
      };
    }

    const req = this.activeRequest;
    if (!req || req.finished) {
      return {
        matched: false,
        reason: 'NO_ACTIVE_REQUEST',
        ingestedCount: 0,
        droppedOtherChatCount: 0,
        droppedInvalidCount: 0,
      };
    }

    const eventSessionId =
      typeof historySet.peerDataRequestSessionId === 'string' && historySet.peerDataRequestSessionId.trim().length > 0
        ? historySet.peerDataRequestSessionId.trim()
        : null;

    if (!req.sessionId && eventSessionId && req.sessionPromisePending && req.sessionPromise) {
      await req.sessionPromise.catch(() => null);
      if (req.finished || this.activeRequest !== req) {
        return {
          matched: false,
          reason: 'NO_ACTIVE_REQUEST',
          ingestedCount: 0,
          droppedOtherChatCount: 0,
          droppedInvalidCount: 0,
        };
      }
    }

    if (req.sessionId && eventSessionId && req.sessionId !== eventSessionId) {
      return {
        matched: false,
        reason: 'SESSION_MISMATCH',
        ingestedCount: 0,
        droppedOtherChatCount: 0,
        droppedInvalidCount: 0,
      };
    }

    // Extend allowed chat aliases ONLY when a lidPnMapping explicitly links one of our existing chat aliases
    if (Array.isArray(historySet.lidPnMappings)) {
      for (const mapping of historySet.lidPnMappings) {
        const lid = normalizeJid(mapping?.lid);
        const pn = normalizeJid(mapping?.pn);
        if (lid && pn && (req.allowedChatAliases.has(lid) || req.allowedChatAliases.has(pn))) {
          req.allowedChatAliases.add(lid);
          req.allowedChatAliases.add(pn);
        }
      }
    }

    req.chunksReceived += 1;
    const nowMs = this.nowFn();
    const contactNames = buildContactNameMap(historySet.contacts);
    const rawMessages = Array.isArray(historySet.messages) ? historySet.messages : [];

    let ingestedCount = 0;
    let droppedOtherChatCount = 0;
    let droppedInvalidCount = 0;

    for (const rawMsg of rawMessages) {
      if (req.rawInspected >= this.maxRawMessagesPerRequest || req.collected.size >= req.targetCount) {
        break;
      }
      req.rawInspected += 1;

      const rawRemoteJid = rawMsg?.key?.remoteJid;
      const messageId = rawMsg?.key?.id;
      if (!rawRemoteJid || !messageId) {
        droppedInvalidCount += 1;
        continue;
      }
      if (isIgnoredChatJid(rawRemoteJid)) {
        droppedOtherChatCount += 1;
        continue;
      }

      const normRemoteJid = normalizeJid(rawRemoteJid);
      const normAltJid = normalizeJid(rawMsg?.key?.remoteJidAlt);
      const belongsToChat =
        (normRemoteJid && req.allowedChatAliases.has(normRemoteJid)) ||
        (normAltJid && req.allowedChatAliases.has(normAltJid));

      if (!belongsToChat) {
        droppedOtherChatCount += 1;
        continue;
      }

      if (req.excludeMessageId && messageId === req.excludeMessageId) {
        droppedInvalidCount += 1;
        continue;
      }
      if (typeof this.isBotMessage === 'function' && this.isBotMessage(messageId)) {
        droppedInvalidCount += 1;
        continue;
      }
      if (!rawMsg.message && rawMsg.messageStubType) {
        droppedInvalidCount += 1;
        continue;
      }

      const text = extractBackfillText(rawMsg);
      if (!text) {
        droppedInvalidCount += 1;
        continue;
      }

      const timestampMs = toEpochMs(
        rawMsg.messageTimestamp,
        req.anchorTimestampMs > 1 ? req.anchorTimestampMs - 1 : nowMs,
      );
      const fromMe = Boolean(rawMsg.key.fromMe);
      const isGroup = normRemoteJid?.endsWith('@g.us') ?? false;
      const groupParticipantJid = isGroup
        ? normalizeJid(rawMsg.key.participant) ??
          normalizeJid(rawMsg.key.participantAlt) ??
          normalizeJid(rawMsg.participant) ??
          normalizeJid(rawMsg.participantAlt) ??
          null
        : null;
      const senderJid = fromMe
        ? req.selfCanonicalJid ?? 'me'
        : isGroup
          ? groupParticipantJid ?? req.canonicalChatJid
          : req.canonicalChatJid;
      // A group subject is a label, never a participant. Never let the chat jid
      // resolve to the group title as if it were a person's name.
      const senderIsChatLabel =
        isGroup && (senderJid === req.canonicalChatJid || senderJid.endsWith('@g.us'));
      const senderName =
        (typeof rawMsg.pushName === 'string' && rawMsg.pushName.trim()) ||
        (!senderIsChatLabel ? contactNames.get(senderJid) : null) ||
        (fromMe ? req.selfName ?? 'Me' : null);

      if (isGroup && !this.lastGroupSample) {
        this.lastGroupSample = {
          key: rawMsg.key,
          participant: rawMsg.participant ?? null,
          participantAlt: rawMsg.participantAlt ?? null,
          pushName: rawMsg.pushName ?? null,
          resolvedSenderJid: senderJid,
          resolvedSenderName: senderName,
          contacts: (historySet.contacts ?? []).slice(0, 6),
          lidPnMappings: (historySet.lidPnMappings ?? []).slice(0, 6),
        };
      }

      const entry = {
        messageId,
        remoteJid: rawRemoteJid,
        senderJid,
        senderName,
        fromMe,
        text: truncateUtf8(text, this.maxTextBytes),
        timestampMs,
      };

      if (!req.collected.has(messageId)) {
        req.collected.set(messageId, entry);
        ingestedCount += 1;
      }
    }

    req.droppedOtherChatCount += droppedOtherChatCount;
    req.droppedInvalidCount += droppedInvalidCount;

    if (ingestedCount > 0) {
      this.cache.upsertMessages(req.canonicalChatJid, [...req.collected.values()], nowMs);
    }

    const isExplicitComplete = historySet.progress === 100;
    const reachedCap =
      req.collected.size >= req.targetCount ||
      req.chunksReceived >= this.maxChunksPerRequest ||
      req.rawInspected >= this.maxRawMessagesPerRequest;

    let completed = false;
    if (isExplicitComplete || reachedCap) {
      completed = true;
      req.finish({
        ok: true,
        status: req.collected.size > 0 ? 'completed' : 'empty',
      });
    } else {
      req.armSettleTimer();
    }

    return {
      matched: true,
      ingestedCount,
      droppedOtherChatCount,
      droppedInvalidCount,
      progress: historySet.progress ?? null,
      completed,
    };
  }

  /**
   * Executes a bounded owner-only `sock.fetchMessageHistory` call and awaits
   * matching `messaging-history.set` chunks up to a hard timeout.
   */
  async fetchOlderHistory({
    sock,
    chatJid,
    originalJid = null,
    chatAliases = [],
    fromMe,
    anchorKey,
    anchorTimestampMs,
    count = this.defaultCount,
    timeoutMs = this.timeoutMs,
    excludeMessageId = null,
    bypassCooldown = false,
    nowMs = this.nowFn(),
  }) {
    if (fromMe !== true) {
      return {
        ok: false,
        status: 'rejected',
        reason: 'OWNER_ONLY',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: [],
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    const canonicalChatJid = normalizeJid(chatJid) ?? normalizeJid(originalJid);
    if (!canonicalChatJid || isIgnoredChatJid(canonicalChatJid)) {
      return {
        ok: false,
        status: 'rejected',
        reason: 'INVALID_CHAT_JID',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: [],
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    if (!sock || typeof sock.fetchMessageHistory !== 'function') {
      return {
        ok: false,
        status: 'unavailable',
        reason: 'FETCH_UNSUPPORTED',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: [],
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    if (!anchorKey?.id || !anchorKey?.remoteJid || !Number.isFinite(anchorTimestampMs) || anchorTimestampMs <= 0) {
      return {
        ok: false,
        status: 'rejected',
        reason: 'MISSING_ANCHOR',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: [],
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    if (this.activeRequest && !this.activeRequest.finished) {
      return {
        ok: false,
        status: 'busy',
        reason: 'REQUEST_IN_FLIGHT',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: [],
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    const lastFetchAt = this.lastFetchByChat.get(canonicalChatJid) ?? 0;
    if (!bypassCooldown && this.cooldownMs > 0 && lastFetchAt > 0 && nowMs - lastFetchAt < this.cooldownMs) {
      const cached = this.getCachedMessages(canonicalChatJid, nowMs);
      return {
        ok: cached.length > 0,
        status: 'cooldown',
        reason: 'COOLDOWN_ACTIVE',
        sessionId: null,
        countRequested: 0,
        fetchedCount: 0,
        messages: cached,
        stats: { chunksReceived: 0, droppedOtherChatCount: 0, droppedInvalidCount: 0 },
      };
    }

    const boundedCount = clampInt(count, this.defaultCount, HISTORY_BACKFILL_LIMITS.MIN_COUNT, this.maxCount);
    const boundedTimeoutMs = clampInt(timeoutMs, this.timeoutMs, 50, this.maxTimeoutMs);

    const allowedChatAliases = new Set([canonicalChatJid]);
    const normOriginal = normalizeJid(originalJid);
    if (normOriginal) allowedChatAliases.add(normOriginal);
    const normAnchor = normalizeJid(anchorKey.remoteJid);
    if (normAnchor) allowedChatAliases.add(normAnchor);
    for (const alias of chatAliases ?? []) {
      const norm = normalizeJid(alias);
      if (norm) allowedChatAliases.add(norm);
    }

    const selfCanonicalJid = normalizeJid(sock.user?.id) ?? normalizeJid(sock.user?.lid) ?? 'me';
    const selfName = sock.user?.name ?? 'Me';

    let resolvePromise;
    const waitPromise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const req = {
      canonicalChatJid,
      allowedChatAliases,
      targetCount: boundedCount,
      anchorTimestampMs: Math.trunc(anchorTimestampMs),
      excludeMessageId: excludeMessageId ?? anchorKey.id,
      selfCanonicalJid,
      selfName,
      sessionId: null,
      sessionPromisePending: true,
      sessionPromise: null,
      chunksReceived: 0,
      rawInspected: 0,
      droppedOtherChatCount: 0,
      droppedInvalidCount: 0,
      collected: new Map(),
      finished: false,
      timeoutTimer: null,
      settleTimer: null,
      armSettleTimer: () => {
        if (req.finished) return;
        if (req.settleTimer) clearTimeout(req.settleTimer);
        req.settleTimer = setTimeout(() => {
          req.finish({
            ok: true,
            status: req.collected.size > 0 ? 'completed' : 'empty',
          });
        }, this.chunkSettleMs);
      },
      finish: ({ ok, status, reason = null }) => {
        if (req.finished) return;
        req.finished = true;
        if (req.timeoutTimer) {
          clearTimeout(req.timeoutTimer);
          req.timeoutTimer = null;
        }
        if (req.settleTimer) {
          clearTimeout(req.settleTimer);
          req.settleTimer = null;
        }
        if (this.activeRequest === req) {
          this.activeRequest = null;
        }
        const sorted = mergeAndSortMessages([[...req.collected.values()]], {
          maxMessages: boundedCount,
        }).map(toSnapshotMessage);

        resolvePromise({
          ok,
          status,
          ...(reason ? { reason } : {}),
          sessionId: req.sessionId,
          countRequested: boundedCount,
          fetchedCount: sorted.length,
          messages: sorted,
          stats: {
            chunksReceived: req.chunksReceived,
            droppedOtherChatCount: req.droppedOtherChatCount,
            droppedInvalidCount: req.droppedInvalidCount,
          },
        });
      },
    };

    req.timeoutTimer = setTimeout(() => {
      const hasPartial = req.collected.size > 0;
      req.finish({
        ok: hasPartial,
        status: hasPartial ? 'partial_timeout' : 'timeout',
        reason: 'FETCH_TIMEOUT',
      });
    }, boundedTimeoutMs);

    this.activeRequest = req;
    this.lastFetchByChat.set(canonicalChatJid, nowMs);

    try {
      const normalizedAnchorKey = {
        remoteJid: anchorKey.remoteJid,
        fromMe: Boolean(anchorKey.fromMe),
        id: anchorKey.id,
      };
      const fetchPromise = Promise.resolve(
        sock.fetchMessageHistory(
          boundedCount,
          normalizedAnchorKey,
          Math.trunc(anchorTimestampMs),
        ),
      );
      req.sessionPromise = fetchPromise.then((sessionId) => {
        req.sessionPromisePending = false;
        if (typeof sessionId === 'string' && sessionId.trim().length > 0 && !req.finished) {
          req.sessionId = sessionId.trim();
        }
        return req.sessionId;
      });
      await req.sessionPromise;
    } catch (err) {
      req.sessionPromisePending = false;
      this.logger?.warn?.(
        { chatJid: canonicalChatJid, err: err?.message ?? String(err) },
        'On-demand fetchMessageHistory failed',
      );
      req.finish({
        ok: false,
        status: 'error',
        reason: err?.message ?? String(err),
      });
    }

    return waitPromise;
  }

  /**
   * Small callable helper for summaries: checks owner-only summary intent,
   * reuses buffered/cached messages, fetches bounded older history when needed,
   * and returns a size-capped chronological context object ready for Worker V2 `quotedContext`.
   */
  async getSummaryContext({
    sock,
    chatJid,
    originalJid = null,
    chatAliases = [],
    fromMe,
    prompt = '',
    triggerMsg = null,
    existingContext = null,
    excludeMessageId = null,
    requireSummaryPrompt = true,
    force = false,
    maxBytes = this.maxSnapshotBytes,
    nowMs = this.nowFn(),
  }) {
    if (fromMe !== true) {
      return existingContext ?? null;
    }

    const canonicalChatJid = normalizeJid(chatJid) ?? normalizeJid(originalJid);
    if (!canonicalChatJid || isIgnoredChatJid(canonicalChatJid)) {
      return existingContext ?? null;
    }

    const parsed = parseSummaryBackfillRequest(prompt, {
      defaultCount: this.defaultCount,
      maxCount: this.maxCount,
    });
    if (requireSummaryPrompt && !force && !parsed.isSummary) {
      return existingContext ?? null;
    }

    const effectiveExcludeId = excludeMessageId ?? triggerMsg?.key?.id ?? null;
    const existingList = Array.isArray(existingContext?.messages) ? existingContext.messages : [];
    const cachedList = this.cache.getMessages(canonicalChatJid, nowMs);

    const preMerged = mergeAndSortMessages([cachedList, existingList], {
      excludeMessageId: effectiveExcludeId,
      maxMessages: this.maxSummaryMessages,
    });

    const realAnchorCandidates = preMerged.filter(
      (m) =>
        m.senderName !== 'Assistant' &&
        !(typeof this.isBotMessage === 'function' && this.isBotMessage(m.messageId)),
    );

    const needFetch =
      force ||
      parsed.explicitOlder ||
      realAnchorCandidates.length < parsed.requestedCount;

    let backfillResult = null;
    if (needFetch && sock) {
      const oldestCandidate = realAnchorCandidates[0] ?? null;
      const anchorKey = oldestCandidate?.messageId
        ? {
            remoteJid: oldestCandidate.remoteJid || originalJid || canonicalChatJid,
            fromMe: Boolean(oldestCandidate.fromMe),
            id: oldestCandidate.messageId,
          }
        : triggerMsg?.key?.id && triggerMsg?.key?.remoteJid
          ? {
              remoteJid: triggerMsg.key.remoteJid,
              fromMe: Boolean(triggerMsg.key.fromMe),
              id: triggerMsg.key.id,
            }
          : null;

      const anchorTimestampMs = oldestCandidate?.timestampMs
        ? oldestCandidate.timestampMs
        : triggerMsg
          ? toEpochMs(triggerMsg.messageTimestamp, nowMs)
          : 0;

      if (anchorKey && anchorTimestampMs > 0) {
        const missingCount = Math.max(1, parsed.requestedCount - realAnchorCandidates.length);
        const fetchCount = parsed.explicitOlder
          ? parsed.requestedCount
          : Math.min(this.maxCount, missingCount);

        backfillResult = await this.fetchOlderHistory({
          sock,
          chatJid: canonicalChatJid,
          originalJid: originalJid ?? anchorKey.remoteJid,
          chatAliases,
          fromMe,
          anchorKey,
          anchorTimestampMs,
          count: fetchCount,
          excludeMessageId: effectiveExcludeId,
          nowMs,
        });
      }
    }

    const freshCached = this.cache.getMessages(canonicalChatJid, nowMs);
    const merged = mergeAndSortMessages(
      [backfillResult?.messages ?? [], freshCached, existingList],
      {
        excludeMessageId: effectiveExcludeId,
        maxMessages: Math.min(this.maxSummaryMessages, Math.max(parsed.requestedCount, existingList.length)),
      },
    );

    const boundedBytes = clampInt(maxBytes, this.maxSnapshotBytes, 512, 20 * 1024);
    const boundedMessages = fitMessagesWithinByteCap(merged, boundedBytes);

    if (boundedMessages.length === 0) {
      return existingContext ?? null;
    }

    const usedBackfill = Boolean(
      (backfillResult && backfillResult.fetchedCount > 0) || freshCached.length > 0,
    );

    return {
      source: usedBackfill ? 'on_demand_history' : (existingContext?.source ?? 'ring_buffer'),
      messages: boundedMessages,
    };
  }
}

/**
 * Small standalone helper for summary backfill callers.
 */
export async function fetchSummaryHistory(backfill, params) {
  if (!backfill || typeof backfill.getSummaryContext !== 'function') {
    return params?.existingContext ?? null;
  }
  return backfill.getSummaryContext(params);
}
