import crypto from 'node:crypto';
import { jidNormalizedUser } from '@whiskeysockets/baileys';

/**
 * Deterministic idempotency ID so retries never duplicate rows in Cloudflare D1.
 */
export function deterministicId(...parts) {
  return crypto
    .createHash('sha256')
    .update(parts.map((p) => String(p ?? '')).join('|'))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs.
 */
export function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string' || maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/**
 * Normalizes a WhatsApp JID (strips device/agent suffixes and normalizes @c.us -> @s.whatsapp.net).
 */
export function normalizeJid(jid) {
  if (typeof jid !== 'string' || jid.length === 0 || !jid.includes('@')) {
    return null;
  }
  const normalized = jidNormalizedUser(jid);
  return normalized || null;
}

/**
 * Normalizes a policy allowlist/denylist entry (accepts JIDs or raw phone numbers).
 */
export function normalizePolicyJid(entry) {
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    return normalizeJid(trimmed);
  }
  const digits = trimmed.replace(/[^\d]/g, '');
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}

export function isIgnoredChatJid(jid) {
  if (typeof jid !== 'string' || !jid) return true;
  return (
    jid === 'status@broadcast' ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@newsletter') ||
    jid === '0@c.us' ||
    jid === 'server@c.us' ||
    jid.endsWith('@bot')
  );
}

export function toEpochMs(rawTs, fallbackMs = Date.now()) {
  if (rawTs == null) return fallbackMs;
  const val = typeof rawTs?.toNumber === 'function' ? rawTs.toNumber() : Number(rawTs);
  if (!Number.isFinite(val) || val <= 0) return fallbackMs;
  return val > 1e12 ? Math.trunc(val) : Math.trunc(val * 1000);
}

/**
 * Detects view-once or disappearing/ephemeral WhatsApp messages across wrapper layers.
 */
export function isViewOnceOrEphemeral(messageContent) {
  let cur = messageContent;
  for (let depth = 0; depth < 8 && cur && typeof cur === 'object'; depth++) {
    if (
      cur.ephemeralMessage ||
      cur.viewOnceMessage ||
      cur.viewOnceMessageV2 ||
      cur.viewOnceMessageV2Extension ||
      Number(cur.messageContextInfo?.ephemeralExpiration ?? 0) > 0
    ) {
      return true;
    }

    for (const key of [
      'imageMessage',
      'videoMessage',
      'audioMessage',
      'documentMessage',
      'stickerMessage',
      'extendedTextMessage',
      'ptvMessage',
    ]) {
      const inner = cur[key];
      if (!inner || typeof inner !== 'object') continue;
      if (inner.viewOnce) return true;
      if (Number(inner.contextInfo?.expiration ?? 0) > 0) return true;
    }

    const next =
      cur.deviceSentMessage?.message ??
      cur.documentWithCaptionMessage?.message ??
      cur.associatedChildMessage?.message ??
      cur.groupStatusMessage?.message ??
      cur.groupStatusMessageV2?.message ??
      cur.editedMessage?.message?.protocolMessage?.editedMessage ??
      cur.editedMessage?.message;
    if (!next) break;
    cur = next;
  }
  return false;
}

/**
 * Unwraps non-ephemeral/non-view-once containers (deviceSentMessage, documentWithCaptionMessage, etc.).
 */
export function unwrapSafeMessageContent(messageContent) {
  let cur = messageContent;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth++) {
    const next =
      cur.deviceSentMessage?.message ??
      cur.documentWithCaptionMessage?.message ??
      cur.associatedChildMessage?.message;
    if (!next) break;
    cur = next;
  }
  return cur;
}

/**
 * Extracts text, message type, quote ID, and lightweight media metadata without downloading media.
 * Keeping media undownloaded on the VM preserves the 1 GB/month GCP Always Free egress cap.
 */
export function extractMessageDetails(msg) {
  const m = msg?.message;
  if (!m) {
    return {
      messageType: msg?.messageStubType ? 'stub' : 'unknown',
      textContent: msg?.messageStubParameters?.join(' ') ?? null,
      quotedMessageId: null,
      mediaMeta: null,
    };
  }

  // Unwrap nested WhatsApp message containers (deviceSentMessage from phone, ephemeral, viewOnce, edited, etc.)
  let content = m;
  for (let depth = 0; depth < 5 && content; depth++) {
    const next =
      content.deviceSentMessage?.message ??
      content.ephemeralMessage?.message ??
      content.viewOnceMessage?.message ??
      content.viewOnceMessageV2?.message ??
      content.viewOnceMessageV2Extension?.message ??
      content.documentWithCaptionMessage?.message ??
      content.associatedChildMessage?.message ??
      content.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!next) break;
    content = next;
  }

  let messageType = 'unknown';
  let textContent = null;
  let mediaMeta = null;
  let contextInfo = null;

  if (typeof content.conversation === 'string') {
    messageType = 'text';
    textContent = content.conversation;
  } else if (content.extendedTextMessage) {
    messageType = 'text';
    textContent = content.extendedTextMessage.text ?? null;
    contextInfo = content.extendedTextMessage.contextInfo;
  } else if (content.imageMessage) {
    messageType = 'image';
    textContent = content.imageMessage.caption ?? null;
    contextInfo = content.imageMessage.contextInfo;
    mediaMeta = {
      mimetype: content.imageMessage.mimetype ?? null,
      fileLength: Number(content.imageMessage.fileLength ?? 0) || null,
      width: content.imageMessage.width ?? null,
      height: content.imageMessage.height ?? null,
    };
  } else if (content.videoMessage) {
    messageType = 'video';
    textContent = content.videoMessage.caption ?? null;
    contextInfo = content.videoMessage.contextInfo;
    mediaMeta = {
      mimetype: content.videoMessage.mimetype ?? null,
      fileLength: Number(content.videoMessage.fileLength ?? 0) || null,
      seconds: content.videoMessage.seconds ?? null,
      gifPlayback: Boolean(content.videoMessage.gifPlayback),
    };
  } else if (content.audioMessage) {
    messageType = 'audio';
    contextInfo = content.audioMessage.contextInfo;
    mediaMeta = {
      mimetype: content.audioMessage.mimetype ?? null,
      fileLength: Number(content.audioMessage.fileLength ?? 0) || null,
      seconds: content.audioMessage.seconds ?? null,
      ptt: Boolean(content.audioMessage.ptt),
    };
  } else if (content.documentMessage) {
    messageType = 'document';
    textContent = content.documentMessage.caption ?? content.documentMessage.fileName ?? null;
    contextInfo = content.documentMessage.contextInfo;
    mediaMeta = {
      fileName: content.documentMessage.fileName ?? null,
      mimetype: content.documentMessage.mimetype ?? null,
      fileLength: Number(content.documentMessage.fileLength ?? 0) || null,
    };
  } else if (content.stickerMessage) {
    messageType = 'sticker';
    contextInfo = content.stickerMessage.contextInfo;
    mediaMeta = {
      mimetype: content.stickerMessage.mimetype ?? null,
      isAnimated: Boolean(content.stickerMessage.isAnimated),
    };
  } else if (content.reactionMessage) {
    messageType = 'reaction';
    textContent = content.reactionMessage.text ?? null;
  } else if (content.pollCreationMessage || content.pollCreationMessageV3) {
    const poll = content.pollCreationMessage ?? content.pollCreationMessageV3;
    messageType = 'poll';
    textContent = poll.name ?? null;
  } else if (content.protocolMessage) {
    messageType = 'protocol';
    textContent = content.protocolMessage.type != null ? `protocol:${content.protocolMessage.type}` : null;
  } else {
    const keys = Object.keys(content);
    messageType = keys[0] ?? 'unknown';
  }

  return {
    messageType,
    textContent,
    quotedMessageId: contextInfo?.stanzaId ?? null,
    mediaMeta,
  };
}

export function normalizeMessagesUpsert(upsert) {
  const nowMs = Date.now();
  const events = [];
  for (const msg of upsert.messages ?? []) {
    const chatJid = msg.key?.remoteJid ?? null;
    const messageId = msg.key?.id ?? null;
    const fromMe = Boolean(msg.key?.fromMe);
    const senderJid = fromMe ? null : msg.key?.participant ?? chatJid;
    const tsSec = Number(msg.messageTimestamp ?? 0);
    const timestampMs = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : nowMs;
    const details = extractMessageDetails(msg);

    events.push({
      id: deterministicId('messages.upsert', chatJid, messageId, upsert.type),
      eventType: 'messages.upsert',
      timestampMs,
      chatJid,
      actorJid: senderJid,
      messageId,
      fromMe,
      payload: {
        upsertType: upsert.type ?? 'notify',
        chatJid,
        senderJid,
        senderName: msg.pushName ?? null,
        messageId,
        fromMe,
        timestampMs,
        ...details,
        messageStubType: msg.messageStubType ?? null,
        messageStubParameters: msg.messageStubParameters ?? null,
      },
    });
  }
  return events;
}

const STATUS_MAP = {
  0: 'error',
  1: 'pending',
  2: 'server_ack',
  3: 'delivery_ack',
  4: 'read',
  5: 'played',
};

export function normalizeMessagesUpdate(updates) {
  const nowMs = Date.now();
  return (updates ?? []).map((u) => {
    const chatJid = u.key?.remoteJid ?? null;
    const messageId = u.key?.id ?? null;
    const rawStatus = u.update?.status;
    const status = typeof rawStatus === 'number' ? STATUS_MAP[rawStatus] ?? String(rawStatus) : null;
    const editedMsg = u.update?.message?.editedMessage?.message;
    const editedText =
      editedMsg?.conversation ??
      editedMsg?.extendedTextMessage?.text ??
      editedMsg?.imageMessage?.caption ??
      editedMsg?.videoMessage?.caption ??
      editedMsg?.documentMessage?.caption ??
      null;

    return {
      id: deterministicId('messages.update', chatJid, messageId, status, editedText, nowMs),
      eventType: 'messages.update',
      timestampMs: nowMs,
      chatJid,
      actorJid: u.key?.participant ?? null,
      messageId,
      fromMe: u.key?.fromMe ?? null,
      payload: {
        chatJid,
        messageId,
        status,
        editedText,
        update: u.update ?? {},
      },
    };
  });
}

export function normalizeCalls(calls) {
  const nowMs = Date.now();
  return (calls ?? []).map((c) => {
    const timestampMs = c.date ? new Date(c.date).getTime() : nowMs;
    return {
      id: deterministicId('call', c.id, c.status, c.from, timestampMs),
      eventType: 'call',
      timestampMs,
      chatJid: c.chatId ?? c.from ?? null,
      actorJid: c.from ?? null,
      messageId: c.id ?? null,
      fromMe: null,
      payload: {
        callId: c.id,
        chatId: c.chatId ?? null,
        callerJid: c.from ?? null,
        isVideo: Boolean(c.isVideo),
        isGroup: Boolean(c.isGroup),
        status: c.status ?? 'unknown', // offer | ringing | timeout | reject | accept | terminate
        offline: Boolean(c.offline),
        latencyMs: c.latencyMs ?? null,
      },
    };
  });
}
