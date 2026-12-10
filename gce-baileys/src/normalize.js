import crypto from 'node:crypto';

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
      editedMsg?.conversation ?? editedMsg?.extendedTextMessage?.text ?? null;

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
