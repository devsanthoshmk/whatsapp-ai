import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { proto } from '@whiskeysockets/baileys';
import {
  HISTORY_BACKFILL_LIMITS,
  HistoryBackfill,
  fetchSummaryHistory,
  parseSummaryBackfillRequest,
} from '../src/history-backfill.js';

const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND;
const RECENT = proto.HistorySync.HistorySyncType.RECENT;
const INITIAL_BOOTSTRAP = proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP;
const FULL = proto.HistorySync.HistorySyncType.FULL;

const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function makeBackfillSock({
  selfId = '919000000000:1@s.whatsapp.net',
  selfName = 'Owner',
  onFetch = null,
} = {}) {
  const ev = new EventEmitter();
  const fetchCalls = [];
  const sentMessages = [];

  const sock = {
    user: { id: selfId, name: selfName },
    ev,
    async fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp) {
      fetchCalls.push({ count, oldestMsgKey, oldestMsgTimestamp });
      if (onFetch) {
        return await onFetch({ count, oldestMsgKey, oldestMsgTimestamp, ev, fetchCalls });
      }
      return `PDO_${fetchCalls.length}`;
    },
    async sendMessage(jid, content, options) {
      sentMessages.push({ jid, content, options });
      return { key: { remoteJid: jid, id: `SENT_${sentMessages.length}`, fromMe: true } };
    },
  };

  return { sock, ev, fetchCalls, sentMessages };
}

function makeTextWaMsg({ remoteJid, id, fromMe = false, text = 'hello', timestampSec, participant = null, pushName = null }) {
  return {
    key: {
      remoteJid,
      id,
      fromMe,
      ...(participant ? { participant } : {}),
    },
    ...(pushName ? { pushName } : {}),
    messageTimestamp: timestampSec,
    message: {
      conversation: text,
    },
  };
}

test('parseSummaryBackfillRequest detects summary prompts and clamps counts', () => {
  assert.deepEqual(parseSummaryBackfillRequest('!ai hello there'), {
    isSummary: false,
    requestedCount: HISTORY_BACKFILL_LIMITS.DEFAULT_COUNT,
    explicitOlder: false,
  });

  assert.deepEqual(parseSummaryBackfillRequest('!ai summarize last 40'), {
    isSummary: true,
    requestedCount: 40,
    explicitOlder: false,
  });

  assert.deepEqual(parseSummaryBackfillRequest('!ai --serious summarize last 500'), {
    isSummary: true,
    requestedCount: HISTORY_BACKFILL_LIMITS.MAX_COUNT,
    explicitOlder: false,
  });

  assert.deepEqual(parseSummaryBackfillRequest('!ai recap earlier messages'), {
    isSummary: true,
    requestedCount: HISTORY_BACKFILL_LIMITS.DEFAULT_COUNT,
    explicitOlder: true,
  });
});

test('HistoryBackfill rejects non-owner requests without calling fetchMessageHistory', async () => {
  const { sock, fetchCalls } = makeBackfillSock();
  const backfill = new HistoryBackfill({ logger: silentLogger });

  const res = await backfill.fetchOlderHistory({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: false,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: false, id: 'MSG_1' },
    anchorTimestampMs: 1_750_000_000_000,
    count: 20,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'OWNER_ONLY');
  assert.equal(fetchCalls.length, 0);

  const existing = {
    source: 'ring_buffer',
    messages: [{ messageId: 'M1', senderJid: '919111111111@s.whatsapp.net', senderName: 'Bob', fromMe: false, text: 'hi', timestampMs: 1_750_000_000_000 }],
  };
  const summaryCtx = await backfill.getSummaryContext({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: false,
    prompt: '!ai summarize last 30',
    existingContext: existing,
  });
  assert.deepEqual(summaryCtx, existing);
  assert.equal(fetchCalls.length, 0);
});

test('HistoryBackfill ignores non-ON_DEMAND, unsolicited, and session-mismatched messaging-history.set events', async () => {
  const backfill = new HistoryBackfill({ logger: silentLogger, timeoutMs: 250, chunkSettleMs: 30 });

  // Unsolicited ON_DEMAND with no active request
  const noReq = await backfill.handleMessagingHistorySet({
    syncType: ON_DEMAND,
    peerDataRequestSessionId: 'PDO_99',
    messages: [makeTextWaMsg({ remoteJid: '919111111111@s.whatsapp.net', id: 'M1', timestampSec: 1_750_000_000 })],
  });
  assert.equal(noReq.matched, false);
  assert.equal(noReq.reason, 'NO_ACTIVE_REQUEST');

  // Non-ON_DEMAND types ignored even when request is active
  const { sock } = makeBackfillSock({
    onFetch: async ({ ev }) => {
      queueMicrotask(() => {
        for (const syncType of [INITIAL_BOOTSTRAP, RECENT, FULL, undefined]) {
          ev.emit('messaging-history.set', {
            syncType,
            peerDataRequestSessionId: 'PDO_1',
            messages: [makeTextWaMsg({ remoteJid: '919111111111@s.whatsapp.net', id: `IGN_${String(syncType)}`, timestampSec: 1_750_000_000 })],
          });
        }
        // Mismatched session ID ignored
        ev.emit('messaging-history.set', {
          syncType: ON_DEMAND,
          peerDataRequestSessionId: 'PDO_OTHER',
          messages: [makeTextWaMsg({ remoteJid: '919111111111@s.whatsapp.net', id: 'WRONG_SESS', timestampSec: 1_750_000_000 })],
        });
        // Matching session + ON_DEMAND accepted
        ev.emit('messaging-history.set', {
          syncType: ON_DEMAND,
          peerDataRequestSessionId: 'PDO_1',
          progress: 100,
          messages: [makeTextWaMsg({ remoteJid: '919111111111@s.whatsapp.net', id: 'VALID_1', text: 'older message', timestampSec: 1_750_000_010 })],
        });
      });
      return 'PDO_1';
    },
  });

  sock.ev.on('messaging-history.set', (historySet) => {
    backfill.handleMessagingHistorySet(historySet);
  });

  const res = await backfill.fetchOlderHistory({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: true, id: 'TRIG_1' },
    anchorTimestampMs: 1_750_000_100_000,
    count: 10,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.fetchedCount, 1);
  assert.deepEqual(res.messages.map((m) => m.messageId), ['VALID_1']);
});

test('HistoryBackfill filters to current chat aliases only, drops cross-chat/view-once/bot/protocol messages, and never triggers jobs', async () => {
  const triggerJobsCalled = [];
  const targetPn = '919111111111@s.whatsapp.net';
  const targetLid = '123456789@lid';
  const otherChat = '919222222222@s.whatsapp.net';
  const botMsgId = 'BOT_MSG_1';

  const { sock } = makeBackfillSock({
    onFetch: async ({ ev }) => {
      queueMicrotask(() => {
        ev.emit('messaging-history.set', {
          syncType: ON_DEMAND,
          peerDataRequestSessionId: 'PDO_1',
          progress: 50,
          lidPnMappings: [
            { lid: targetLid, pn: targetPn },
            { lid: '999999@lid', pn: otherChat }, // unrelated mapping must NOT allow otherChat
          ],
          contacts: [{ id: targetPn, name: 'Alice' }],
          messages: [
            // Cross-chat must be dropped
            makeTextWaMsg({ remoteJid: otherChat, id: 'OTHER_1', text: '!ai hijack', timestampSec: 1_749_999_000 }),
            makeTextWaMsg({ remoteJid: 'status@broadcast', id: 'STATUS_1', text: 'status', timestampSec: 1_749_999_001 }),
            // View-once / ephemeral must be dropped
            {
              key: { remoteJid: targetPn, id: 'VO_1', fromMe: false },
              messageTimestamp: 1_749_999_002,
              message: { viewOnceMessage: { message: { conversation: 'secret' } } },
            },
            {
              key: { remoteJid: targetPn, id: 'EPH_1', fromMe: false },
              messageTimestamp: 1_749_999_003,
              message: { ephemeralMessage: { message: { conversation: 'disappearing' } } },
            },
            // Bot message must be dropped
            makeTextWaMsg({ remoteJid: targetPn, id: botMsgId, fromMe: true, text: 'bot reply', timestampSec: 1_749_999_004 }),
            // Protocol/reaction must be dropped
            {
              key: { remoteJid: targetPn, id: 'REACT_1', fromMe: false },
              messageTimestamp: 1_749_999_005,
              message: { reactionMessage: { text: '👍' } },
            },
            // Valid messages in current chat (both PN and linked LID) including one starting with !ai
            makeTextWaMsg({ remoteJid: targetLid, id: 'HIST_1', fromMe: false, text: '!ai old command must not run', timestampSec: 1_749_999_100 }),
          ],
        });
        ev.emit('messaging-history.set', {
          syncType: ON_DEMAND,
          peerDataRequestSessionId: 'PDO_1',
          progress: 100,
          messages: [
            makeTextWaMsg({ remoteJid: targetPn, id: 'HIST_2', fromMe: true, text: 'owner older note', timestampSec: 1_749_999_200 }),
          ],
        });
      });
      return 'PDO_1';
    },
  });

  const backfill = new HistoryBackfill({
    logger: silentLogger,
    isBotMessage: (id) => id === botMsgId,
  });

  sock.ev.on('messages.upsert', (u) => {
    triggerJobsCalled.push(u);
  });
  sock.ev.on('messaging-history.set', (historySet) => {
    backfill.handleMessagingHistorySet(historySet);
  });

  const res = await backfill.fetchOlderHistory({
    sock,
    chatJid: targetPn,
    originalJid: targetPn,
    fromMe: true,
    anchorKey: { remoteJid: targetPn, fromMe: true, id: 'TRIG_NOW' },
    anchorTimestampMs: 1_750_000_000_000,
    count: 25,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.fetchedCount, 2);
  assert.deepEqual(res.messages.map((m) => m.messageId), ['HIST_1', 'HIST_2']);
  assert.equal(res.messages[0].senderName, 'Alice');
  assert.equal(res.stats.droppedOtherChatCount, 2);
  assert.equal(res.stats.droppedInvalidCount, 4);
  assert.equal(triggerJobsCalled.length, 0);
});

test('HistoryBackfill enforces count cap, timeout, busy lock, cooldown, and error recovery', async () => {
  let now = 1_750_000_000_000;
  const { sock, fetchCalls } = makeBackfillSock({
    onFetch: async () => 'PDO_SLOW',
  });
  const backfill = new HistoryBackfill({
    logger: silentLogger,
    nowFn: () => now,
    timeoutMs: 80,
    maxCount: 50,
    cooldownMs: 30_000,
  });

  // Count clamped to 50 and timeout returns gracefully
  const timedOut = await backfill.fetchOlderHistory({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: true, id: 'TRIG_1' },
    anchorTimestampMs: now,
    count: 999,
  });
  assert.equal(fetchCalls[0].count, 50);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.reason, 'FETCH_TIMEOUT');

  // Cooldown active within 30s
  now += 5_000;
  const cooldownRes = await backfill.fetchOlderHistory({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: true, id: 'TRIG_2' },
    anchorTimestampMs: now,
    count: 10,
  });
  assert.equal(cooldownRes.status, 'cooldown');
  assert.equal(fetchCalls.length, 1);

  // Busy lock rejects concurrent request across chats while one is active
  now += 40_000;
  const slowP = backfill.fetchOlderHistory({
    sock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: true, id: 'TRIG_3' },
    anchorTimestampMs: now,
    count: 10,
  });
  const busyRes = await backfill.fetchOlderHistory({
    sock,
    chatJid: '919222222222@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919222222222@s.whatsapp.net', fromMe: true, id: 'TRIG_4' },
    anchorTimestampMs: now,
    count: 10,
  });
  assert.equal(busyRes.status, 'busy');
  assert.equal(busyRes.reason, 'REQUEST_IN_FLIGHT');
  await slowP;

  // Error from fetchMessageHistory cleans up activeRequest
  const { sock: errSock } = makeBackfillSock({
    onFetch: async () => {
      throw new Error('Not authenticated');
    },
  });
  now += 40_000;
  const errRes = await backfill.fetchOlderHistory({
    sock: errSock,
    chatJid: '919111111111@s.whatsapp.net',
    fromMe: true,
    anchorKey: { remoteJid: '919111111111@s.whatsapp.net', fromMe: true, id: 'TRIG_5' },
    anchorTimestampMs: now,
    count: 10,
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 'error');
  assert.equal(errRes.reason, 'Not authenticated');
  assert.equal(backfill.activeRequest, null);
});

test('getSummaryContext / fetchSummaryHistory anchors on oldest non-bot message, merges >24h history, and caps bytes', async () => {
  const now = 1_750_000_000_000;
  const threeDaysAgoSec = Math.floor((now - 3 * 86_400_000) / 1000);
  const chatJid = '919333333333@s.whatsapp.net';

  const { sock, fetchCalls } = makeBackfillSock({
    onFetch: async ({ ev }) => {
      queueMicrotask(() => {
        ev.emit('messaging-history.set', {
          syncType: ON_DEMAND,
          peerDataRequestSessionId: 'PDO_SUM',
          progress: 100,
          messages: [
            makeTextWaMsg({ remoteJid: chatJid, id: 'OLD_1', fromMe: false, text: 'Three days ago part 1', timestampSec: threeDaysAgoSec }),
            makeTextWaMsg({ remoteJid: chatJid, id: 'OLD_2', fromMe: true, text: 'Three days ago part 2', timestampSec: threeDaysAgoSec + 60 }),
          ],
        });
      });
      return 'PDO_SUM';
    },
  });

  const backfill = new HistoryBackfill({
    logger: silentLogger,
    nowFn: () => now,
    cooldownMs: 30_000,
    maxSnapshotBytes: 14 * 1024,
  });
  sock.ev.on('messaging-history.set', (historySet) => {
    backfill.handleMessagingHistorySet(historySet);
  });

  // Non-summary prompt skips backfill and preserves existing ring buffer snapshot
  const existingContext = {
    source: 'ring_buffer',
    messages: [
      {
        messageId: 'BOT_OLDEST',
        senderJid: null,
        senderName: 'Assistant',
        fromMe: false,
        text: 'Previous bot reply',
        timestampMs: now - 120_000,
      },
      {
        messageId: 'RECENT_1',
        senderJid: chatJid,
        senderName: 'Friend',
        fromMe: false,
        text: 'Recent human turn',
        timestampMs: now - 60_000,
      },
    ],
  };

  const nonSummary = await fetchSummaryHistory(backfill, {
    sock,
    chatJid,
    fromMe: true,
    prompt: '!ai explain recursion',
    triggerMsg: makeTextWaMsg({ remoteJid: chatJid, id: 'TRIG_NON', fromMe: true, text: '!ai explain recursion', timestampSec: Math.floor(now / 1000) }),
    existingContext,
  });
  assert.deepEqual(nonSummary, existingContext);
  assert.equal(fetchCalls.length, 0);

  // Summary prompt skips BOT_OLDEST and anchors on RECENT_1
  const summaryCtx = await fetchSummaryHistory(backfill, {
    sock,
    chatJid,
    originalJid: chatJid,
    fromMe: true,
    prompt: '!ai summarize last 10',
    triggerMsg: makeTextWaMsg({ remoteJid: chatJid, id: 'TRIG_SUM', fromMe: true, text: '!ai summarize last 10', timestampSec: Math.floor(now / 1000) }),
    existingContext,
    excludeMessageId: 'TRIG_SUM',
    nowMs: now,
  });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].count, 9); // requested 10 - 1 real human message already buffered
  assert.equal(fetchCalls[0].oldestMsgKey.id, 'RECENT_1');
  assert.equal(fetchCalls[0].oldestMsgTimestamp, now - 60_000);

  assert.equal(summaryCtx.source, 'on_demand_history');
  assert.deepEqual(
    summaryCtx.messages.map((m) => m.messageId),
    ['OLD_1', 'OLD_2', 'BOT_OLDEST', 'RECENT_1'],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(summaryCtx.messages), 'utf8') <= 14 * 1024);

  // Follow-up summary within cache reuses >24h cached messages without hitting WhatsApp again
  const followUp = await backfill.getSummaryContext({
    sock,
    chatJid,
    fromMe: true,
    prompt: '!ai summarize last 3',
    triggerMsg: makeTextWaMsg({ remoteJid: chatJid, id: 'TRIG_SUM_2', fromMe: true, text: '!ai summarize last 3', timestampSec: Math.floor(now / 1000) }),
    existingContext,
    excludeMessageId: 'TRIG_SUM_2',
    nowMs: now + 1000,
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(followUp.messages.length, 3);
  assert.deepEqual(followUp.messages.map((m) => m.messageId), ['OLD_2', 'BOT_OLDEST', 'RECENT_1']);
});

test('getSummaryContext falls back to triggerMsg anchor when ringBuffer is empty and preserves existingContext on timeout', async () => {
  const now = 1_750_000_000_000;
  const chatJid = '919444444444@s.whatsapp.net';
  const { sock, fetchCalls } = makeBackfillSock({
    onFetch: async () => 'PDO_TIMEOUT',
  });
  const backfill = new HistoryBackfill({
    logger: silentLogger,
    nowFn: () => now,
    timeoutMs: 60,
  });

  const res = await backfill.getSummaryContext({
    sock,
    chatJid,
    fromMe: true,
    prompt: '!ai summarize',
    triggerMsg: makeTextWaMsg({
      remoteJid: chatJid,
      id: 'TRIG_EMPTY',
      fromMe: true,
      text: '!ai summarize',
      timestampSec: Math.floor(now / 1000),
    }),
    existingContext: null,
    excludeMessageId: 'TRIG_EMPTY',
  });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].oldestMsgKey.id, 'TRIG_EMPTY');
  assert.equal(fetchCalls[0].oldestMsgTimestamp, Math.floor(now / 1000) * 1000);
  assert.equal(res, null);
});

test('src/index.js wires messaging-history.set and one-shot AI_DISCOVER_GROUP_NAME lookup', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const indexPath = path.resolve(here, '../src/index.js');
  const source = await fs.readFile(indexPath, 'utf8');

  assert.match(source, /sock\.ev\.on\('messaging-history\.set'/);
  assert.match(source, /handleMessagingHistorySet/);
  assert.match(source, /AI_DISCOVER_GROUP_NAME/);
  assert.match(source, /groupFetchAllParticipating/);
  assert.match(source, /groupDiscoveryRan/);
});
