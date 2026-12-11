import fs from 'node:fs/promises';
import os from 'node:os';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { AssistantBridge, DEFAULT_AI_STATE_DB } from './assistant.js';
import {
  deterministicId,
  normalizeCalls,
  normalizeMessagesUpdate,
  normalizeMessagesUpsert,
} from './normalize.js';
import { startSandboxState } from './sandbox-state.js';
import { WebhookDispatcher } from './webhook.js';

const WEBHOOK_URL = process.env.WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const AUTH_DIR = process.env.BAILEYS_AUTH_DIR ?? '/var/lib/whatsapp-baileys/auth';
const QUEUE_FILE = process.env.WEBHOOK_QUEUE_FILE ?? '/var/lib/whatsapp-baileys/queue.jsonl';
const QR_FILE = process.env.QR_FILE ?? '/var/lib/whatsapp-baileys/latest-qr.txt';
const LOG_PRESENCE = process.env.LOG_PRESENCE === 'true';
const AI_ENABLED = process.env.AI_ENABLED === 'true';
const AI_STATE_DB = process.env.AI_STATE_DB ?? DEFAULT_AI_STATE_DB;
const EGRESS_STATE_DIR = process.env.EGRESS_STATE_DIR ?? '/var/lib/whatsapp-egress';
const BOOTSTRAP_HISTORY = process.env.WHATSAPP_BOOTSTRAP_HISTORY === 'true';
const DISCOVER_GROUP_NAME = process.env.AI_DISCOVER_GROUP_NAME ?? '';

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  console.error('Missing required env vars: WEBHOOK_URL and WEBHOOK_SECRET');
  process.exit(1);
}

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
});

const instanceId = process.env.AI_BRIDGE_INSTANCE_ID || os.hostname();
const assistant = AI_ENABLED
  ? new AssistantBridge({
      webhookUrl: WEBHOOK_URL,
      webhookSecret: WEBHOOK_SECRET,
      instanceId,
      dbPath: AI_STATE_DB,
      egressStateDir: EGRESS_STATE_DIR,
      logger,
    })
  : null;

const dispatcher = !AI_ENABLED
  ? new WebhookDispatcher({
      webhookUrl: WEBHOOK_URL,
      webhookSecret: WEBHOOK_SECRET,
      instanceId,
      queueFile: QUEUE_FILE,
      logger,
    })
  : null;

if (assistant) {
  await assistant.init();
} else if (dispatcher) {
  await dispatcher.init();
}
await fs.mkdir(AUTH_DIR, { recursive: true });

let reconnectDelayMs = 2000;
let currentSocket = null;
let connectedSocket = null;
const sandboxState = assistant ? await startSandboxState(assistant, () => connectedSocket) : null;
let shuttingDown = false;
let groupDiscoveryRan = false;

async function startSocket() {
  if (shuttingDown) return;

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info({ version, isLatest }, 'Starting Baileys WhatsApp socket');

  const sock = makeWASocket({
    version,
    auth: state,
    logger: logger.child({ module: 'baileys' }, { level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' }),
    browser: BOOTSTRAP_HISTORY ? Browsers.windows('Desktop') : Browsers.ubuntu('WhatsApp-AI-Bridge'),
    syncFullHistory: BOOTSTRAP_HISTORY,
    ...(BOOTSTRAP_HISTORY ? { shouldSyncHistoryMessage: () => true } : {}),
    markOnlineOnConnect: false, // Keep phone push notifications unaffected
    generateHighQualityLinkPreview: false,
    // Never fetch/cache media blobs automatically on the VM
    getMessage: async () => undefined,
  });

  currentSocket = sock;
  if (assistant) {
    assistant.attachSocket(sock);
  }
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const nowMs = Date.now();

    if (qr) {
      if (!BOOTSTRAP_HISTORY) qrcode.generate(qr, { small: true });
      await fs.writeFile(QR_FILE, `${qr}\n`, { mode: 0o600 }).catch(() => {});
      logger.info({ qrFile: QR_FILE }, 'New WhatsApp QR generated; scan in Linked Devices');
    }

    const reasonCode =
      lastDisconnect?.error instanceof Boom
        ? lastDisconnect.error.output?.statusCode
        : undefined;

    if (!AI_ENABLED && (connection || qr)) {
      dispatcher.enqueue([
        {
          id: deterministicId('connection.update', connection ?? 'qr', reasonCode, nowMs),
          eventType: 'connection.update',
          timestampMs: nowMs,
          chatJid: null,
          actorJid: sock.user?.id ?? null,
          messageId: null,
          fromMe: null,
          payload: {
            status: qr ? 'qr' : connection ?? 'unknown',
            lastReason: reasonCode != null ? String(reasonCode) : lastDisconnect?.error?.message ?? null,
            selfJid: sock.user?.id ?? null,
            selfName: sock.user?.name ?? null,
            hasQr: Boolean(qr),
          },
        },
      ]);
    }

    if (connection === 'open' && currentSocket === sock) {
      connectedSocket = sock;
      reconnectDelayMs = 2000;
      await fs.rm(QR_FILE, { force: true }).catch(() => {});
      logger.info({ selfJid: sock.user?.id, selfName: sock.user?.name, aiEnabled: AI_ENABLED }, 'WhatsApp Web connected');
      if (assistant) {
        void assistant.onConnected();
      }
      if (DISCOVER_GROUP_NAME && !groupDiscoveryRan) {
        groupDiscoveryRan = true;
        void (async () => {
          try {
            const groups = await sock.groupFetchAllParticipating();
            const matchingGroupJids = Object.values(groups ?? {})
              .filter((group) => group?.subject === DISCOVER_GROUP_NAME && group?.id)
              .map((group) => group.id);
            logger.info(
              {
                matchCount: matchingGroupJids.length,
                matchingGroupJids,
              },
              'Completed one-shot AI_DISCOVER_GROUP_NAME lookup',
            );
          } catch (err) {
            logger.warn(
              { err: err?.message ?? String(err) },
              'One-shot AI_DISCOVER_GROUP_NAME lookup failed',
            );
          }
        })();
      }
    }

    if (connection === 'close') {
      if (connectedSocket === sock) connectedSocket = null;
      const shouldReconnect = reasonCode !== DisconnectReason.loggedOut;
      logger.warn({ reasonCode, shouldReconnect }, 'WhatsApp connection closed');
      if (shouldReconnect && !shuttingDown) {
        const delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 60000);
        setTimeout(() => void startSocket(), delay);
      } else if (!shouldReconnect) {
        logger.error('Session logged out from WhatsApp; clear AUTH_DIR and re-pair via QR');
      }
    }
  });

  // History events only populate the bridge cache or resolve an on-demand request.
  sock.ev.on('messaging-history.set', (historySet) => {
    if (!assistant || currentSocket !== sock) return;
    void assistant.handleMessagingHistorySet(historySet, { bootstrap: BOOTSTRAP_HISTORY })
      .catch(() => logger.warn({ syncType: historySet.syncType }, 'Could not ingest WhatsApp history batch'));
  });

  // Incoming & outgoing messages (DMs, groups, quotes, reactions, stubs)
  sock.ev.on('messages.upsert', (upsert) => {
    if (assistant) {
      void assistant.handleMessagesUpsert(upsert);
    } else {
      dispatcher.enqueue(normalizeMessagesUpsert(upsert));
    }
  });

  // Message delivery/read acks, edits
  sock.ev.on('messages.update', (updates) => {
    if (assistant) {
      assistant.handleMessagesUpdate(updates);
    } else {
      dispatcher.enqueue(normalizeMessagesUpdate(updates));
    }
  });

  // Message deletions
  sock.ev.on('messages.delete', (del) => {
    if (assistant) {
      assistant.handleMessagesDelete(del);
      return;
    }
    const nowMs = Date.now();
    if ('all' in del && del.all) {
      dispatcher.enqueue([
        {
          id: deterministicId('messages.delete', del.jid, 'all', nowMs),
          eventType: 'messages.delete',
          timestampMs: nowMs,
          chatJid: del.jid,
          payload: { all: true, chatJid: del.jid },
        },
      ]);
    } else if ('keys' in del && Array.isArray(del.keys)) {
      dispatcher.enqueue(
        del.keys.map((k) => ({
          id: deterministicId('messages.delete', k.remoteJid, k.id, nowMs),
          eventType: 'messages.delete',
          timestampMs: nowMs,
          chatJid: k.remoteJid ?? null,
          messageId: k.id ?? null,
          fromMe: k.fromMe ?? null,
          payload: { chatJid: k.remoteJid ?? null, messageId: k.id ?? null, fromMe: k.fromMe ?? null },
        })),
      );
    }
  });

  // Incoming / missed / rejected / accepted voice & video calls
  sock.ev.on('call', (calls) => {
    if (assistant) {
      assistant.handleCalls(calls);
    } else {
      dispatcher.enqueue(normalizeCalls(calls));
    }
  });

  // Group events
  sock.ev.on('groups.upsert', (groups) => {
    if (assistant) {
      assistant.handleGroupUpsert(groups);
      return;
    }
    const nowMs = Date.now();
    dispatcher.enqueue(
      groups.map((g) => ({
        id: deterministicId('groups.upsert', g.id, g.subject, nowMs),
        eventType: 'groups.upsert',
        timestampMs: nowMs,
        chatJid: g.id,
        payload: { groupJid: g.id, action: 'upsert', subject: g.subject ?? null, group: g },
      })),
    );
  });

  sock.ev.on('groups.update', (updates) => {
    if (assistant) {
      assistant.handleGroupUpdate(updates);
      return;
    }
    const nowMs = Date.now();
    dispatcher.enqueue(
      updates.map((g) => ({
        id: deterministicId('groups.update', g.id, g.subject, nowMs),
        eventType: 'groups.update',
        timestampMs: nowMs,
        chatJid: g.id ?? null,
        payload: { groupJid: g.id ?? null, action: 'update', subject: g.subject ?? null, update: g },
      })),
    );
  });

  sock.ev.on('group-participants.update', (ev) => {
    if (assistant) {
      assistant.handleGroupParticipantsUpdate(ev);
      return;
    }
    const nowMs = Date.now();
    dispatcher.enqueue([
      {
        id: deterministicId('group-participants.update', ev.id, ev.action, ev.participants?.join(','), nowMs),
        eventType: 'group-participants.update',
        timestampMs: nowMs,
        chatJid: ev.id,
        actorJid: ev.author ?? null,
        payload: {
          groupJid: ev.id,
          action: `participant_${ev.action}`,
          actorJid: ev.author ?? null,
          participants: ev.participants ?? [],
        },
      },
    ]);
  });

  if (!AI_ENABLED) {
    // Per-participant group message receipts (Phase 1 full capture only)
    sock.ev.on('message-receipt.update', (receipts) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        receipts.map((r) => ({
          id: deterministicId('message-receipt.update', r.key?.remoteJid, r.key?.id, r.receipt?.userJid, nowMs),
          eventType: 'message-receipt.update',
          timestampMs: nowMs,
          chatJid: r.key?.remoteJid ?? null,
          actorJid: r.receipt?.userJid ?? null,
          messageId: r.key?.id ?? null,
          fromMe: r.key?.fromMe ?? null,
          payload: {
            chatJid: r.key?.remoteJid ?? null,
            messageId: r.key?.id ?? null,
            receipt: r.receipt,
            status: r.receipt?.readTimestamp
              ? 'read'
              : r.receipt?.playedTimestamp
                ? 'played'
                : r.receipt?.receiptTimestamp
                  ? 'delivery_ack'
                  : null,
          },
        })),
      );
    });

    // Reactions
    sock.ev.on('messages.reaction', (reactions) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        reactions.map((r) => ({
          id: deterministicId('messages.reaction', r.key?.remoteJid, r.key?.id, r.reaction?.key?.id, nowMs),
          eventType: 'messages.reaction',
          timestampMs: nowMs,
          chatJid: r.key?.remoteJid ?? null,
          actorJid: r.reaction?.key?.participant ?? r.reaction?.key?.remoteJid ?? null,
          messageId: r.key?.id ?? null,
          fromMe: r.reaction?.key?.fromMe ?? null,
          payload: r,
        })),
      );
    });

    // Chats & contacts metadata sync
    sock.ev.on('chats.upsert', (chats) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        chats.map((c) => ({
          id: deterministicId('chats.upsert', c.id, c.name, nowMs),
          eventType: 'chats.upsert',
          timestampMs: nowMs,
          chatJid: c.id,
          payload: { chatJid: c.id, name: c.name ?? null, unreadCount: c.unreadCount ?? null },
        })),
      );
    });

    sock.ev.on('chats.update', (chats) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        chats.map((c) => ({
          id: deterministicId('chats.update', c.id, c.name, nowMs),
          eventType: 'chats.update',
          timestampMs: nowMs,
          chatJid: c.id ?? null,
          payload: { chatJid: c.id ?? null, name: c.name ?? null, unreadCount: c.unreadCount ?? null },
        })),
      );
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        contacts.map((c) => ({
          id: deterministicId('contacts.upsert', c.id, c.notify, c.verifiedName, nowMs),
          eventType: 'contacts.upsert',
          timestampMs: nowMs,
          actorJid: c.id,
          payload: {
            jid: c.id,
            lid: c.lid ?? null,
            phone: c.phoneNumber ?? null,
            pushName: c.notify ?? c.name ?? null,
            verifiedName: c.verifiedName ?? null,
          },
        })),
      );
    });

    sock.ev.on('contacts.update', (contacts) => {
      const nowMs = Date.now();
      dispatcher.enqueue(
        contacts.map((c) => ({
          id: deterministicId('contacts.update', c.id, c.notify, c.verifiedName, nowMs),
          eventType: 'contacts.update',
          timestampMs: nowMs,
          actorJid: c.id ?? null,
          payload: {
            jid: c.id ?? null,
            lid: c.lid ?? null,
            phone: c.phoneNumber ?? null,
            pushName: c.notify ?? c.name ?? null,
            verifiedName: c.verifiedName ?? null,
          },
        })),
      );
    });

    if (LOG_PRESENCE) {
      sock.ev.on('presence.update', (presence) => {
        const nowMs = Date.now();
        dispatcher.enqueue([
          {
            id: deterministicId('presence.update', presence.id, nowMs),
            eventType: 'presence.update',
            timestampMs: nowMs,
            chatJid: presence.id,
            payload: presence,
          },
        ]);
      });
    }
  }
}

async function shutdown(signal) {
  shuttingDown = true;
  sandboxState?.close();
  logger.info({ signal }, 'Shutting down Baileys bridge');
  if (assistant) {
    await assistant.shutdown();
  } else if (dispatcher) {
    await dispatcher.flush();
  }
  try {
    currentSocket?.end(undefined);
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await startSocket();
