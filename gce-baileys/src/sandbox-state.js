import { createServer } from 'node:http';
import { chmod, rm } from 'node:fs/promises';
import { normalizeJid } from './normalize.js';

const CHAT_JID = /^[0-9-]+(?:@g\.us|@s\.whatsapp\.net|@lid)$/;

export const SANDBOX_STATE_SOCKET = '/var/lib/whatsapp-baileys/sandbox-state.sock';

function participantNameMap(meta) {
  const names = new Map();
  for (const participant of meta?.participants ?? []) {
    const name =
      participant?.name || participant?.notify || participant?.displayName || participant?.verifiedName;
    if (typeof name !== 'string' || !name.trim()) continue;
    for (const raw of [participant?.id, participant?.lid, participant?.jid, participant?.phoneNumber]) {
      const jid = normalizeJid(raw);
      if (jid) names.set(jid, name.trim());
    }
  }
  return names;
}

function fillSenderNames(messages, names) {
  if (names.size === 0) return messages;
  return messages.map((message) => {
    if (message.senderName) return message;
    const name = names.get(normalizeJid(message.senderJid));
    return name ? { ...message, senderName: name } : message;
  });
}

function recentJournalAnchors(assistant, chatJids) {
  const db = assistant?.store?.db;
  if (!db || chatJids.length === 0) return [];
  const placeholders = chatJids.map(() => '?').join(',');
  return db.prepare(
    `SELECT trigger_message_id, trigger_key_json, outbound_id, state, updated_at
       FROM job_journal
      WHERE chat_jid IN (${placeholders})
        AND json_valid(trigger_key_json)
      ORDER BY updated_at DESC
      LIMIT 3`,
  ).all(...chatJids).flatMap(row => {
    const key = JSON.parse(row.trigger_key_json);
    const timestampMs = Number(row.updated_at);
    const trigger = { key, messageId: row.trigger_message_id, timestampMs };
    if (row.state !== 'sent' || !row.outbound_id || !key?.remoteJid) return [trigger];
    // A delivered reply is newer than its trigger. It can still be present on
    // the phone when the trigger has been deleted or the earlier lookup is empty.
    return [{
      key: { remoteJid: key.remoteJid, fromMe: true, id: row.outbound_id },
      messageId: row.outbound_id,
      timestampMs,
    }, trigger];
  });
}

function mergeMessages(primary, secondary, limit = 50) {
  const byId = new Map();
  for (const message of [...primary, ...secondary]) {
    if (!message || typeof message !== 'object') continue;
    if (!message.messageId || typeof message.text !== 'string' || !message.text.trim()) continue;
    if (!Number.isFinite(Number(message.timestampMs))) continue;
    const prev = byId.get(message.messageId);
    if (!prev) byId.set(message.messageId, message);
  }
  return [...byId.values()]
    .sort((a, b) => Number(a.timestampMs) - Number(b.timestampMs))
    .slice(-limit);
}

export async function startSandboxState(assistant, getConnectedSocket, path = SANDBOX_STATE_SOCKET) {
  await rm(path, { force: true });
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    const respond = (status, body) => {
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };
    const url = new URL('http://localhost' + req.url);
    if (req.method === 'GET' && url.pathname === '/names') {
      const jids = [...new Set(url.searchParams.getAll('jid'))];
      const sock = getConnectedSocket();
      if (!sock) return respond(503, { error: 'WhatsApp is disconnected' });
      if (jids.length > 100 || jids.some(jid => !CHAT_JID.test(jid))) {
        return respond(400, { error: 'Invalid chat IDs' });
      }
      const ownerName = sock.user?.name?.trim() || null;
      const selfJids = new Set([normalizeJid(sock.user?.id), normalizeJid(sock.user?.lid)]);
      const mapping = sock.signalRepository?.lidMapping;
      const names = await Promise.all(jids.map(async jid => {
        try {
          if (jid.endsWith('@g.us')) {
            const group = await assistant.getGroupMetadata?.(jid);
            return { jid, name: group?.subject?.trim() || null, isSelf: false };
          }
          const alias = jid.endsWith('@lid')
            ? await mapping?.getPNForLID(jid)
            : await mapping?.getLIDForPN(jid);
          const isSelf = selfJids.has(jid) || Boolean(alias && selfJids.has(normalizeJid(alias)));
          const name = isSelf ? ownerName : assistant.store?.getContactName?.(jid)
            || (alias && assistant.store?.getContactName?.(normalizeJid(alias)));
          return { jid, name: name || null, isSelf };
        } catch {
          return { jid, name: null, isSelf: selfJids.has(jid) };
        }
      }));
      if (getConnectedSocket() !== sock) return respond(503, { error: 'WhatsApp connection changed' });
      const supplied = new Set(jids);
      const synced = assistant.store?.db?.prepare(
        `SELECT m.chat_jid AS jid, c.name
           FROM live_messages m LEFT JOIN contact_names c ON c.jid = m.chat_jid
          GROUP BY m.chat_jid ORDER BY MAX(m.timestamp_ms) DESC LIMIT 300`,
      ).all() ?? [];
      for (const { jid, name } of synced) {
        if (CHAT_JID.test(jid) && !supplied.has(jid)) {
          const isSelf = selfJids.has(jid);
          names.push({ jid, name: isSelf ? ownerName : name, isSelf });
        }
      }
      return respond(200, { ownerName, names });
    }
    const match = /^\/chat\/([0-9-]+(?:@g\.us|@s\.whatsapp\.net|@lid))$/.exec(req.url?.split('?')[0] ?? '');
    if (req.method !== 'GET' || !match) return respond(404, { error: 'Unknown endpoint' });
    const sock = getConnectedSocket();
    if (!sock) return respond(503, { error: 'WhatsApp is disconnected' });
    try {
      const requested = match[1];
      const wantHistory = url.searchParams.get('history') === '1';
      const debug = url.searchParams.get('debug') === '1';
      const requestedCount = Math.min(Math.max(Number(url.searchParams.get('count') ?? '25') || 25, 1), 50);
      const mapping = sock.signalRepository?.lidMapping;
      const mapped = requested.endsWith('@lid')
        ? await mapping?.getPNForLID(requested)
        : requested.endsWith('@s.whatsapp.net') ? await mapping?.getLIDForPN(requested) : null;
      const alias = typeof mapped === 'string' && /^[0-9]+@(lid|s\.whatsapp\.net)$/.test(mapped) ? mapped : null;
      const chatJids = [...new Set([requested, alias].filter(Boolean))];
      // Group history sync often omits pushName, so resolve participant labels
      // from group metadata instead of ever using the group title as a person.
      const groupMeta = requested.endsWith('@g.us')
        ? await assistant.getGroupMetadata?.(requested)
        : null;
      const groupNames = participantNameMap(groupMeta);

      const ringMessages = chatJids
        .flatMap(jid => assistant.ringBuffer.getSnapshot(jid)?.messages ?? []);
      const cachedMessages = fillSenderNames(
        assistant.store?.getLiveMessages?.(chatJids, requestedCount) ?? [],
        groupNames,
      );
      let messages = mergeMessages(ringMessages, cachedMessages, requestedCount);

      // The sandbox reads only the live WhatsApp view. The ring is memory-only,
      // so after a bridge restart it is empty; the local SQLite cache carries
      // what the bridge already received. When even that is short, ask WhatsApp
      // for bounded older history using a real cached message as the anchor and
      // persist whatever comes back. Nothing is written to D1.
      let history = { status: 'skipped' };
      if (wantHistory && assistant.historyBackfill && messages.length < requestedCount) {
        const seen = new Set();
        const candidates = [];
        const pushCandidate = (candidate) => {
          const id = candidate?.key?.id;
          const jid = candidate?.key?.remoteJid;
          if (!id || !chatJids.includes(normalizeJid(jid))) return;
          const address = `${jid}:${id}`;
          if (seen.has(address)) return;
          seen.add(address);
          candidates.push(candidate);
        };
        for (const candidate of assistant.store?.getLiveMessageKeys?.(chatJids, 8) ?? []) {
          pushCandidate(candidate);
        }
        for (const anchor of recentJournalAnchors(assistant, chatJids)) {
          pushCandidate(anchor);
          // Direct chats can be addressed by either a phone JID or its linked LID.
          for (const jid of chatJids) {
            pushCandidate({ ...anchor, key: { ...anchor.key, remoteJid: jid } });
          }
        }

        if (candidates.length === 0) {
          history = { status: 'no_anchor' };
        } else {
          let last = null;
          let anchorsTried = 0;
          for (const anchor of candidates.slice(0, 3)) {
            anchorsTried += 1;
            const result = await assistant.historyBackfill.fetchOlderHistory({
              sock,
              chatJid: requested,
              originalJid: anchor.key.remoteJid,
              chatAliases: chatJids,
              fromMe: true,
              anchorKey: anchor.key,
              anchorTimestampMs: anchor.timestampMs,
              count: requestedCount,
              timeoutMs: 7_000,
              excludeMessageId: anchor.messageId,
              bypassCooldown: true,
              nowMs: Date.now(),
            });
            last = result;
            const fetched = fillSenderNames(
              Array.isArray(result?.messages) ? result.messages : [],
              groupNames,
            );
            if (fetched.length === 0) continue;
            for (const message of fetched) {
              assistant.store?.recordLiveMessage?.({
                chatJid: requested,
                messageId: message.messageId,
                remoteJid: requested,
                fromMe: message.fromMe,
                anchorFromMe: message.fromMe,
                senderJid: message.senderJid,
                senderName: message.senderName,
                text: message.text,
                timestampMs: message.timestampMs,
                isAssistant: message.senderName === 'Assistant',
              });
            }
            messages = mergeMessages(messages, fetched, requestedCount);
            break;
          }
          history = {
            status: last?.status ?? 'unknown',
            reason: last?.reason ?? null,
            fetchedCount: last?.fetchedCount ?? 0,
            anchorsTried,
            stats: last?.stats ?? null,
          };
        }
      }

      messages = fillSenderNames(messages, groupNames);
      if (getConnectedSocket() !== sock) return respond(503, { error: 'WhatsApp connection changed' });
      return respond(200, {
        jid: requested,
        alias,
        self: sock.user?.id,
        ownerName: sock.user?.name?.trim() || null,
        messages,
        ...(wantHistory ? { historyStatus: history.status } : {}),
        ...(debug
          ? {
              liveRingCount: ringMessages.length,
              cachedCount: cachedMessages.length,
              history,
              groupSample: assistant.historyBackfill?.lastGroupSample ?? null,
              groupMeta: groupMeta
                ? {
                    subject: groupMeta.subject ?? null,
                    participants: (groupMeta.participants ?? []).slice(0, 4),
                  }
                : null,
            }
          : {}),
      });
    } catch {
      return respond(503, { error: 'WhatsApp state unavailable' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  await chmod(path, 0o600);
  return server;
}
