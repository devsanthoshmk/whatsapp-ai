import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ASSISTANT_LIMITS,
  AssistantBridge,
  AssistantStateStore,
  RingBufferStore,
} from '../src/assistant.js';
import { deterministicId } from '../src/normalize.js';
import { postSignedV2Json, signWebhookV2 } from '../src/webhook.js';

const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function makeFakeFetch(routes) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const pathname = new URL(url).pathname;
    const rawBody = opts?.body ?? '';
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;
    calls.push({ url, pathname, headers: opts?.headers ?? {}, rawBody, body: parsedBody });
    const handler = routes[pathname];
    if (!handler) {
      return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 });
    }
    const result = await handler(parsedBody, { url, pathname, headers: opts?.headers ?? {}, rawBody });
    if (result instanceof Error) throw result;
    const status = typeof result.httpStatus === 'number'
      ? result.httpStatus
      : typeof result.status === 'number'
        ? result.status
        : 200;
    const body = result.body ?? result;
    return new Response(JSON.stringify(body), { status });
  };
  return { fetchFn, calls };
}

function makeFakeSock({ selfId = '919000000000:1@s.whatsapp.net', lidMap = {} } = {}) {
  const sentMessages = [];
  const reactions = [];
  const presences = [];
  const sock = {
    user: { id: selfId, name: 'Owner' },
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid) => lidMap[lid] ?? null,
        getLIDForPN: async (pn) => lidMap[pn] ?? null,
      },
    },
    async sendMessage(jid, content, options = {}) {
      if (content?.react) {
        reactions.push({ jid, ...content.react });
        return { key: { remoteJid: jid, id: `REACT_${reactions.length}`, fromMe: true } };
      }
      sentMessages.push({ jid, content, options });
      return {
        key: {
          remoteJid: jid,
          id: options.messageId ?? `GEN_${sentMessages.length}`,
          fromMe: true,
        },
      };
    },
    async sendPresenceUpdate(type, jid) {
      presences.push({ type, jid });
    },
  };
  return { sock, sentMessages, reactions, presences };
}

test('signWebhookV2 and postSignedV2Json follow exact V2 canonical format', async () => {
  const secret = 'super-secret-v2';
  const ts = '1796924000000';
  const rawBody = '{"instanceId":"vm-1","knownRevision":null}';
  const sig = signWebhookV2({
    webhookSecret: secret,
    pathname: '/bridge/v2/config',
    timestamp: ts,
    rawBody,
  });
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`v2\nPOST\n/bridge/v2/config\n${ts}\n${rawBody}`)
    .digest('hex');
  assert.equal(sig, `sha256=${expectedHex}`);

  let seenHeaders;
  const res = await postSignedV2Json({
    url: 'https://worker.example.com/bridge/v2/config',
    webhookSecret: secret,
    body: { instanceId: 'vm-1', knownRevision: null },
    nowFn: () => 1796924000000,
    fetchFn: async (_url, opts) => {
      seenHeaders = opts.headers;
      return new Response(JSON.stringify({ ok: true, revision: 1 }), { status: 200 });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(seenHeaders['x-webhook-timestamp'], ts);
  assert.equal(seenHeaders['x-webhook-signature'], sig);
});

test('RingBufferStore enforces 50 msgs/chat, 100 chats LRU, 24h TTL, 8 MiB cap, and 16 KiB snapshot', () => {
  const now = 1_700_000_000_000;
  const rb = new RingBufferStore({
    maxPerChat: 50,
    maxChats: 100,
    ttlMs: 24 * 60 * 60 * 1000,
    maxTotalBytes: 20 * 1024, // smaller test cap to exercise global byte eviction deterministically
  });

  // 60 messages in one chat -> keeps latest 50
  for (let i = 1; i <= 60; i++) {
    rb.record({
      chatJid: 'chat0@s.whatsapp.net',
      messageId: `M_${i}`,
      senderJid: 'chat0@s.whatsapp.net',
      senderName: 'Alice',
      fromMe: false,
      text: `msg ${i}`,
      timestampMs: now - (60 - i) * 1000,
      nowMs: now,
    });
  }
  const snap0 = rb.getSnapshot('chat0@s.whatsapp.net', { nowMs: now });
  assert.equal(snap0.messages.length, 50);
  assert.equal(snap0.messages[0].text, 'msg 11');
  assert.equal(snap0.messages[49].text, 'msg 60');

  // Exceeding 20 KiB global cap evicts oldest messages
  const rbBig = new RingBufferStore({ maxTotalBytes: 8 * 1024 * 1024 });
  for (let c = 1; c <= 105; c++) {
    rbBig.record({
      chatJid: `chat_${c}@s.whatsapp.net`,
      messageId: `ID_${c}`,
      senderJid: `chat_${c}@s.whatsapp.net`,
      senderName: 'User',
      fromMe: false,
      text: 'hello',
      timestampMs: now,
      nowMs: now,
    });
  }
  assert.equal(rbBig.chats.size, 100);
  assert.equal(rbBig.chats.has('chat_1@s.whatsapp.net'), false);
  assert.equal(rbBig.chats.has('chat_105@s.whatsapp.net'), true);

  // 24h TTL eviction
  rbBig.record({
    chatJid: 'ttl@s.whatsapp.net',
    messageId: 'OLD_1',
    senderJid: 'ttl@s.whatsapp.net',
    senderName: 'Old',
    fromMe: false,
    text: 'expired',
    timestampMs: now - 25 * 60 * 60 * 1000,
    nowMs: now,
  });
  assert.equal(rbBig.getSnapshot('ttl@s.whatsapp.net', { nowMs: now }), null);

  // 16 KiB snapshot cap
  const rbSnap = new RingBufferStore();
  for (let i = 1; i <= 30; i++) {
    rbSnap.record({
      chatJid: 'unlisted@g.us',
      messageId: `S_${i}`,
      senderJid: '91111@s.whatsapp.net',
      senderName: 'Bob',
      fromMe: false,
      text: `line ${i}: ` + 'x'.repeat(1000),
      timestampMs: now - (30 - i) * 1000,
      nowMs: now,
    });
  }
  const capped = rbSnap.getSnapshot('unlisted@g.us', {
    excludeMessageId: 'S_30',
    maxBytes: 16 * 1024,
    nowMs: now,
  });
  assert.ok(capped.messages.length > 0 && capped.messages.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= 16 * 1024);
  assert.equal(capped.messages.some((m) => m.messageId === 'S_30'), false);
});

test('AssistantBridge policy enforces owner !ai, DM allowlist/denylist, PN/LID aliases, group rules, live window, and staleness', async () => {
  let now = 1_700_000_000_000;
  const { fetchFn, calls } = makeFakeFetch({
    '/bridge/v2/config': () => ({
      ok: true,
      revision: 3,
      settings: {
        allowedDms: ['919111111111@s.whatsapp.net', '919222222222@s.whatsapp.net'],
        allowedGroups: ['1203630001@g.us'],
        deniedJids: ['919222222222@s.whatsapp.net'],
      },
    }),
    '/bridge/v2/archive': () => ({ ok: true }),
    '/bridge/v2/jobs/prepare': (body) => ({
      ok: true,
      allowed: true,
      runToken: `tok_${body.jobId}`,
      allowMediaDownload: false,
    }),
    '/bridge/v2/jobs/run': (body) => ({
      ok: true,
      status: 'completed',
      replyText: `Reply for ${body.jobId}`,
    }),
  });

  const { sock, sentMessages } = makeFakeSock({
    lidMap: {
      '555000111@lid': '919111111111:0@s.whatsapp.net',
    },
  });

  const bridge = new AssistantBridge({
    webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
    webhookSecret: 'sec',
    instanceId: 'vm-test',
    dbPath: ':memory:',
    logger: silentLogger,
    fetchFn,
    nowFn: () => now,
    typingDelayMs: 0,
    statusRecoveryDelaysMs: [1, 1],
  });
  await bridge.init();
  bridge.attachSocket(sock);
  await bridge.onConnected();

  // Seed a bot message ID for group quote trigger & loop prevention
  bridge.store.recordBotMessage('BOT_MSG_99', '1203630001@g.us', now);

  const tsSec = Math.floor(now / 1000);

  // 1. Append history upsert -> ignored
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'append',
      messages: [{ key: { remoteJid: '919111111111@s.whatsapp.net', id: 'IGN_APPEND', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'hi' } }],
    }),
  );

  // 2. Stale timestamp (> 2 min old) -> ignored
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: '919111111111@s.whatsapp.net', id: 'IGN_OLD', fromMe: false }, messageTimestamp: tsSec - 180, message: { conversation: 'old' } }],
    }),
  );

  // 3. View-once and disappearing -> ignored
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [
        { key: { remoteJid: '919111111111@s.whatsapp.net', id: 'IGN_VO', fromMe: false }, messageTimestamp: tsSec, message: { viewOnceMessageV2: { message: { imageMessage: { caption: '!ai' } } } } },
        { key: { remoteJid: '919111111111@s.whatsapp.net', id: 'IGN_EPH', fromMe: false }, messageTimestamp: tsSec, message: { ephemeralMessage: { message: { conversation: 'secret' } } } },
        { key: { remoteJid: 'status@broadcast', id: 'IGN_ST', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'status' } },
        { key: { remoteJid: '123@newsletter', id: 'IGN_NL', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'news' } },
        { key: { remoteJid: '919111111111@s.whatsapp.net', id: 'BOT_MSG_99', fromMe: true }, messageTimestamp: tsSec, message: { conversation: '!ai echo' } },
      ],
    }),
  );

  // 4. Denied DM (in both allowlist and denylist) -> ignored
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: '919222222222@s.whatsapp.net', id: 'DENY_DM', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'please help' } }],
    }),
  );

  // 5. Owner non-!ai message in unlisted chat -> does NOT trigger AI, goes to ring buffer only
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: '919888888888@s.whatsapp.net', id: 'OWN_CHAT_1', fromMe: true }, messageTimestamp: tsSec, message: { conversation: 'remember pizza at 8pm' } }],
    }),
  );
  assert.equal(sentMessages.length, 0);

  // 6. Incoming DM via verified LID mapping (`555000111@lid` -> `919111111111@s.whatsapp.net`) -> triggers!
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: '555000111@lid', id: 'LID_DM_1', fromMe: false }, pushName: 'Alice', messageTimestamp: tsSec, message: { conversation: 'hello from lid' } }],
    }),
  );
  assert.equal(sentMessages.length, 1);
  // Reply sent to original wire JID, while prepare canonicalized to PN
  assert.equal(sentMessages[0].jid, '555000111@lid');
  const lidPrep = calls.find((c) => c.pathname === '/bridge/v2/jobs/prepare' && c.body.messageId === 'LID_DM_1');
  assert.equal(lidPrep.body.chatJid, '919111111111@s.whatsapp.net');
  assert.ok(lidPrep.body.chatAliases.includes('555000111@lid'));

  // 7. Incoming DM via remoteJidAlt -> triggers!
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [{ key: { remoteJid: '777@lid', remoteJidAlt: '919111111111@s.whatsapp.net', id: 'ALT_DM_1', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'hi alt' } }],
    }),
  );
  assert.equal(sentMessages.length, 2);

  // 8. Group: non-!ai non-bot-quote -> ignored; !ai -> triggers; quote BOT_MSG_99 -> triggers
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [
        { key: { remoteJid: '1203630001@g.us', id: 'GRP_IGNORE', fromMe: false, participant: '919333@s.whatsapp.net' }, messageTimestamp: tsSec, message: { conversation: 'random chatter' } },
        { key: { remoteJid: '1203630001@g.us', id: 'GRP_AI', fromMe: false, participant: '919333@s.whatsapp.net' }, messageTimestamp: tsSec, message: { conversation: '  !Ai what is this?' } },
        {
          key: { remoteJid: '1203630001@g.us', id: 'GRP_QUOTE', fromMe: false, participant: '919333@s.whatsapp.net' },
          messageTimestamp: tsSec,
          message: { extendedTextMessage: { text: 'follow up', contextInfo: { stanzaId: 'BOT_MSG_99' } } },
        },
        // Unlisted group from non-owner with !ai -> ignored
        { key: { remoteJid: '1203639999@g.us', id: 'GRP_UNLISTED', fromMe: false, participant: '919333@s.whatsapp.net' }, messageTimestamp: tsSec, message: { conversation: '!ai hi' } },
      ],
    }),
  );
  assert.equal(sentMessages.length, 4);

  // 9. Owner !ai summarise in unlisted chat sends ring-buffer context snapshot
  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '919888888888@s.whatsapp.net', id: 'OWN_SUM', fromMe: true },
          messageTimestamp: tsSec,
          message: { deviceSentMessage: { destinationJid: '919888888888@s.whatsapp.net', message: { conversation: '!AI summarise' } } },
        },
      ],
    }),
  );
  assert.equal(sentMessages.length, 5);
  const sumPrep = calls.find((c) => c.pathname === '/bridge/v2/jobs/prepare' && c.body.messageId === 'OWN_SUM');
  assert.equal(sumPrep.body.context.messages.length, 1);
  assert.equal(sumPrep.body.context.messages[0].text, 'remember pizza at 8pm');

  // 10. Advance clock > 15 min so config becomes stale:
  //     Non-owner triggers & archive uploads MUST suspend, while owner !ai STILL works!
  now += 16 * 60 * 1000;
  const staleTsSec = Math.floor(now / 1000);
  const archiveCallsBefore = calls.filter((c) => c.pathname === '/bridge/v2/archive').length;

  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [
        { key: { remoteJid: '919111111111@s.whatsapp.net', id: 'STALE_DM', fromMe: false }, messageTimestamp: staleTsSec, message: { conversation: 'hello while stale' } },
        { key: { remoteJid: '919888888888@s.whatsapp.net', id: 'STALE_OWN', fromMe: true }, messageTimestamp: staleTsSec, message: { conversation: '!ai ping' } },
      ],
    }),
  );
  await bridge.flushArchive();
  assert.equal(sentMessages.length, 6);
  const lastPrep = calls.filter((c) => c.pathname === '/bridge/v2/jobs/prepare').pop();
  assert.equal(lastPrep.body.messageId, 'STALE_OWN');
  assert.equal(calls.filter((c) => c.pathname === '/bridge/v2/archive').length, archiveCallsBefore);

  await bridge.shutdown();
});

test('AssistantBridge routes compact V2 archive in batches <= 20 events and <= 32 KiB', async () => {
  const now = 1_700_000_000_000;
  const { fetchFn, calls } = makeFakeFetch({
    '/bridge/v2/config': () => ({
      ok: true,
      revision: 7,
      settings: { allowedDms: ['919111111111@s.whatsapp.net'] },
    }),
    '/bridge/v2/archive': () => ({ ok: true }),
  });

  const bridge = new AssistantBridge({
    webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
    webhookSecret: 'sec',
    instanceId: 'vm-arch',
    dbPath: ':memory:',
    logger: silentLogger,
    fetchFn,
    nowFn: () => now,
  });
  await bridge.init();
  await bridge.syncConfig();

  // Send 25 large edits (~1.5 KB each -> > 32 KiB total, and > 20 count) + 1 status-only update (ignored) + 1 long message truncated to 1024B
  const updates = [];
  for (let i = 0; i < 25; i++) {
    updates.push({
      key: { remoteJid: '919111111111@s.whatsapp.net', id: `ED_${i}`, fromMe: false },
      update: { message: { editedMessage: { message: { conversation: `E${i}_` + 'z'.repeat(1500) } } } },
    });
  }
  updates.push({
    key: { remoteJid: '919111111111@s.whatsapp.net', id: 'ACK_ONLY', fromMe: true },
    update: { status: 4 },
  });

  bridge.handleMessagesUpdate(updates);
  bridge.handleMessagesDelete({ keys: [{ remoteJid: '919111111111@s.whatsapp.net', id: 'DEL_1', fromMe: false }] });
  bridge.handleCalls([{ id: 'CALL_1', from: '919111111111@s.whatsapp.net', status: 'timeout', date: new Date(now).toISOString() }]);
  bridge.handleGroupParticipantsUpdate({ id: '1203630001@g.us', action: 'add', author: '919000@s.whatsapp.net', participants: ['919111111111@s.whatsapp.net'] });

  await bridge.flushArchive();

  const archivePosts = calls.filter((c) => c.pathname === '/bridge/v2/archive');
  assert.ok(archivePosts.length >= 2);
  for (const post of archivePosts) {
    assert.equal(post.body.revision, 7);
    assert.ok(post.body.events.length <= 20);
    assert.ok(Buffer.byteLength(post.rawBody, 'utf8') <= 32 * 1024);
  }
  const allArchived = archivePosts.flatMap((p) => p.body.events);
  assert.equal(allArchived.some((e) => e.messageId === 'ACK_ONLY'), false);
  assert.equal(allArchived.filter((e) => e.eventType === 'messages.update').length, 25);
  assert.ok(Buffer.byteLength(allArchived[0].payload.editedText, 'utf8') <= 1024);
  assert.equal(allArchived.some((e) => e.eventType === 'messages.delete'), true);
  assert.equal(allArchived.some((e) => e.eventType === 'call'), true);
  assert.equal(allArchived.some((e) => e.eventType === 'group-participants.update'), true);

  await bridge.shutdown();
});

test('AssistantBridge persists outboundId before sendMessage, prevents self-trigger, recovers on network drop, and enforces concurrency caps', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-assist-db-'));
  const dbPath = path.join(tmpDir, 'assistant.sqlite');
  try {
    const now = 1_700_000_000_000;
    const tsSec = Math.floor(now / 1000);
    let runCount = 0;
    let statusPolls = 0;
    let activeGlobal = 0;
    let maxGlobal = 0;
    const activeByChat = new Map();
    let maxPerChat = 0;

    const { fetchFn } = makeFakeFetch({
      '/bridge/v2/config': () => ({
        ok: true,
        revision: 1,
        settings: { allowedDms: ['919111@s.whatsapp.net', '919222@s.whatsapp.net', '919333@s.whatsapp.net'] },
      }),
      '/bridge/v2/jobs/prepare': (body) => ({
        ok: true,
        allowed: true,
        runToken: `tok_${body.jobId}`,
        allowMediaDownload: false,
      }),
      '/bridge/v2/jobs/run': async (body) => {
        const myRun = ++runCount;
        activeGlobal += 1;
        maxGlobal = Math.max(maxGlobal, activeGlobal);
        // Track concurrency via messageId prefix mapped back to chat
        const chatKey = body.jobId;
        activeByChat.set(chatKey, (activeByChat.get(chatKey) ?? 0) + 1);
        maxPerChat = Math.max(maxPerChat, activeByChat.get(chatKey));
        await new Promise((r) => setTimeout(r, 25));
        activeGlobal -= 1;
        activeByChat.set(chatKey, activeByChat.get(chatKey) - 1);

        if (myRun === 1) {
          // Simulate network drop -> must trigger bounded status recovery!
          throw new Error('ECONNRESET');
        }
        return { ok: true, status: 'completed', replyText: `Done ${body.jobId}` };
      },
      '/bridge/v2/jobs/status': (body) => {
        statusPolls += 1;
        if (statusPolls === 1) return { ok: true, status: 'running' };
        return { ok: true, status: 'completed', replyText: `Recovered ${body.jobId}` };
      },
    });

    const { sock, sentMessages, reactions, presences } = makeFakeSock();

    const bridge = new AssistantBridge({
      webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
      webhookSecret: 'sec',
      instanceId: 'vm-dur',
      dbPath,
      logger: silentLogger,
      fetchFn,
      nowFn: () => now,
      typingDelayMs: 5,
      statusRecoveryDelaysMs: [2, 2, 2, 2],
    });

    // Wrap sock.sendMessage to simulate WhatsApp synchronously emitting our own bot message back via messages.upsert!
    const origSend = sock.sendMessage.bind(sock);
    let prePersistedDuringSend = false;
    sock.sendMessage = async (jid, content, options = {}) => {
      if (!content?.react) {
        // Must ALREADY exist in sent_bot_messages & job_journal BEFORE sendMessage emits!
        prePersistedDuringSend =
          bridge.store.isBotMessage(options.messageId) &&
          bridge.store.db
            .prepare('SELECT state, outbound_id FROM job_journal WHERE outbound_id = ?')
            .get(options.messageId)?.state === 'sending';
      }
      const res = await origSend(jid, content, options);
      if (!content?.react && res?.key?.id && bridge.store.db) {
        await bridge.handleMessagesUpsert({
          type: 'notify',
          messages: [
            {
              key: { remoteJid: jid, id: res.key.id, fromMe: true },
              messageTimestamp: tsSec,
              message: { conversation: '!ai fake loop inside reply' },
            },
          ],
        });
      }
      return res;
    };

    await bridge.init();
    bridge.attachSocket(sock);
    await bridge.onConnected();

    // Fire 4 concurrent jobs across 3 chats (2 in same chat)
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          { key: { remoteJid: '919111@s.whatsapp.net', id: 'C1_M1', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'first' } },
          { key: { remoteJid: '919111@s.whatsapp.net', id: 'C1_M2', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'second same chat' } },
          { key: { remoteJid: '919222@s.whatsapp.net', id: 'C2_M1', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'chat 2' } },
          { key: { remoteJid: '919333@s.whatsapp.net', id: 'C3_M1', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'chat 3' } },
        ],
      }),
    );

    assert.equal(prePersistedDuringSend, true);
    assert.equal(sentMessages.length, 4);
    assert.equal(statusPolls, 2);
    assert.ok(maxGlobal <= ASSISTANT_LIMITS.MAX_CONCURRENT_JOBS);
    assert.ok(maxPerChat <= 1);
    assert.ok(reactions.some((r) => r.text === '👀'));
    assert.ok(reactions.some((r) => r.text === '✅'));
    assert.ok(presences.some((p) => p.type === 'paused'));

    const botOutboundId = sentMessages[0].options.messageId;
    await bridge.shutdown();

    // Reopen SQLite DB across restart: bot ID must STILL be blocked & completed job must NOT re-run
    const bridge2 = new AssistantBridge({
      webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
      webhookSecret: 'sec',
      instanceId: 'vm-dur',
      dbPath,
      logger: silentLogger,
      fetchFn,
      nowFn: () => now,
      typingDelayMs: 0,
    });
    await bridge2.init();
    assert.equal(bridge2.store.isBotMessage(botOutboundId), true);

    // Simulate a crashed 'sending' job AND a crashed 'running' job in journal before restart
    const crashSendingId = deterministicId('vm-dur', '919111@s.whatsapp.net', 'CRASH_SENDING');
    const crashRunningId = deterministicId('vm-dur', '919222@s.whatsapp.net', 'CRASH_RUNNING');
    bridge2.store.insertJobIfAbsent({
      jobId: crashSendingId,
      chatJid: '919111@s.whatsapp.net',
      triggerMessageId: 'CRASH_SENDING',
      triggerKeyJson: JSON.stringify({ remoteJid: '919111@s.whatsapp.net', id: 'CRASH_SENDING', fromMe: false }),
      state: 'pending',
      updatedAt: now,
    });
    bridge2.store.reserveOutboundBeforeSend({
      jobId: crashSendingId,
      chatJid: '919111@s.whatsapp.net',
      outboundId: 'PREALLOC_CRASH_1',
      replyText: 'Crashed mid-send reply',
      updatedAt: now,
    });

    bridge2.store.insertJobIfAbsent({
      jobId: crashRunningId,
      chatJid: '919222@s.whatsapp.net',
      triggerMessageId: 'CRASH_RUNNING',
      triggerKeyJson: JSON.stringify({ remoteJid: '919222@s.whatsapp.net', id: 'CRASH_RUNNING', fromMe: false }),
      state: 'running',
      updatedAt: now,
    });

    const beforeCount = sentMessages.length;
    bridge2.attachSocket(sock);
    await bridge2.onConnected();

    assert.equal(sentMessages.length, beforeCount + 2);
    const recoveredSendMsg = sentMessages.find((m) => m.options.messageId === 'PREALLOC_CRASH_1');
    assert.equal(recoveredSendMsg.content.text, 'Crashed mid-send reply');
    assert.equal(bridge2.store.getJob(crashSendingId).state, 'sent');
    assert.equal(bridge2.store.getJob(crashRunningId).state, 'sent');

    await bridge2.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AssistantBridge enforces max 1 concurrent media job globally and handles MediaError cleanly', async () => {
  const now = 1_700_000_000_000;
  const tsSec = Math.floor(now / 1000);
  let activeMedia = 0;
  let maxActiveMedia = 0;

  const { fetchFn } = makeFakeFetch({
    '/bridge/v2/config': () => ({
      ok: true,
      revision: 1,
      settings: { allowedDms: ['919111@s.whatsapp.net', '919222@s.whatsapp.net'] },
    }),
    '/bridge/v2/jobs/prepare': (body) => ({
      ok: true,
      allowed: true,
      runToken: `tok_${body.jobId}`,
      allowMediaDownload: true,
    }),
    '/bridge/v2/jobs/run': (body) => ({
      ok: true,
      status: 'completed',
      replyText: `Media result: ${body.attachment?.kind}`,
    }),
  });

  const { sock, sentMessages, reactions } = makeFakeSock();

  const bridge = new AssistantBridge({
    webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
    webhookSecret: 'sec',
    instanceId: 'vm-media',
    dbPath: ':memory:',
    logger: silentLogger,
    fetchFn,
    nowFn: () => now,
    typingDelayMs: 0,
    extractMediaFn: async ({ target }) => {
      activeMedia += 1;
      maxActiveMedia = Math.max(maxActiveMedia, activeMedia);
      await new Promise((r) => setTimeout(r, 20));
      activeMedia -= 1;
      if (target.targetMsg.key.id === 'IMG_FAIL') {
        const { MediaError: ME } = await import('../src/media.js');
        throw new ME('PDF_ENCRYPTED', 'PDF is encrypted or password-protected');
      }
      return { kind: 'image', mimetype: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AA==' };
    },
  });
  await bridge.init();
  bridge.attachSocket(sock);
  await bridge.onConnected();

  await Promise.all(
    await bridge.handleMessagesUpsert({
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '919111@s.whatsapp.net', id: 'IMG_OK', fromMe: false },
          messageTimestamp: tsSec,
          message: { imageMessage: { caption: 'check this', mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/1' } },
        },
        {
          key: { remoteJid: '919222@s.whatsapp.net', id: 'IMG_FAIL', fromMe: false },
          messageTimestamp: tsSec,
          message: { documentMessage: { caption: 'read pdf', fileName: 'secret.pdf', mimetype: 'application/pdf', url: 'https://mmg.whatsapp.net/2' } },
        },
      ],
    }),
  );

  assert.equal(maxActiveMedia, 1);
  assert.equal(sentMessages.length, 2);
  assert.ok(sentMessages.some((m) => m.content.text === 'Media result: image'));
  assert.ok(sentMessages.some((m) => m.content.text.includes('PDF is encrypted or password-protected')));
  assert.ok(reactions.some((r) => r.text === '❌'));
  assert.ok(reactions.some((r) => r.text === '✅'));

  await bridge.shutdown();
});

test('AssistantStateStore prunes sent_bot_messages older than 7 days on startup', () => {
  const now = 1_700_000_000_000;
  const store = new AssistantStateStore(':memory:');
  store.init(now);
  store.recordBotMessage('OLD_BOT', '123@s.whatsapp.net', now - 8 * 24 * 60 * 60 * 1000);
  store.recordBotMessage('NEW_BOT', '123@s.whatsapp.net', now - 1 * 24 * 60 * 60 * 1000);
  store.pruneOldRecords(now);

  assert.equal(store.isBotMessage('OLD_BOT'), false);
  assert.equal(store.isBotMessage('NEW_BOT'), true);
  store.close();
});

test('AssistantBridge handles Worker V2 contract (allowlistSeed/overrides, decision/state, media mapping, 600 MiB media block)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-egress-marker-'));
  try {
    const now = Date.UTC(2026, 11, 10, 18, 0, 0);
    const tsSec = Math.floor(now / 1000);
    let capturedPrepare = null;
    let capturedRun = null;

    const { fetchFn } = makeFakeFetch({
      '/bridge/v2/config': () => ({
        ok: true,
        unchanged: false,
        revision: 4,
        settings: {
          aiEnabled: true,
          mediaEnabled: true,
          allowlistSeed: ['919888777666@s.whatsapp.net'],
          overrides: [
            { chatJid: '919777666555@s.whatsapp.net', allowState: 'allow', mode: 'serious', archiveSinceMs: 0 },
          ],
        },
      }),
      '/bridge/v2/jobs/prepare': (body) => {
        capturedPrepare = body;
        return {
          ok: true,
          decision: 'prepared',
          jobId: body.jobId,
          runToken: 'tok-worker-v2',
          allowMediaDownload: Boolean(body.attachment),
          configRevision: 4,
        };
      },
      '/bridge/v2/jobs/run': (body) => {
        capturedRun = body;
        return {
          ok: true,
          decision: 'ready',
          jobId: body.jobId,
          replyText: `Worker V2 reply (${body.media?.kind ?? 'text'})`,
        };
      },
    });

    const { sock, sentMessages } = makeFakeSock();
    let downloadCalled = 0;
    const bridge = new AssistantBridge({
      webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
      webhookSecret: 'sec',
      instanceId: 'whatsapp-baileys-vm',
      dbPath: ':memory:',
      egressStateDir: tmpDir,
      logger: silentLogger,
      fetchFn,
      nowFn: () => now,
      typingDelayMs: 0,
      extractMediaFn: async () => {
        downloadCalled += 1;
        return { kind: 'pdf', mimetype: 'application/pdf', fileName: 'report.pdf', text: 'PDF text', pages: 1 };
      },
    });

    await bridge.init();
    bridge.attachSocket(sock);
    await bridge.onConnected();

    // 1. Worker V2 contract: PDF document maps to attachment.kind='document' and media.kind='document'
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '919777666555@s.whatsapp.net', id: 'W_PDF_1', fromMe: true },
            messageTimestamp: tsSec,
            message: {
              documentMessage: {
                caption: '!ai read this',
                fileName: 'report.pdf',
                mimetype: 'application/pdf',
                url: 'https://mmg.whatsapp.net/pdf',
              },
            },
          },
        ],
      }),
    );

    assert.equal(downloadCalled, 1);
    assert.equal(capturedPrepare.triggerMessageId, 'W_PDF_1');
    assert.equal(capturedPrepare.attachment.kind, 'document');
    assert.equal(capturedRun.media.kind, 'document');
    assert.equal(capturedRun.media.textContent, 'PDF text');
    assert.equal(sentMessages[0].content.text, 'Worker V2 reply (document)');

    // 2. 600 MiB egress guard marker blocks subsequent media downloads cleanly
    await fs.writeFile(path.join(tmpDir, 'media-blocked-2026-12'), '');
    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '919888777666@s.whatsapp.net', id: 'W_IMG_BLOCKED', fromMe: true },
            messageTimestamp: tsSec,
            message: {
              imageMessage: {
                caption: '!ai what is this',
                mimetype: 'image/jpeg',
                url: 'https://mmg.whatsapp.net/img',
              },
            },
          },
        ],
      }),
    );

    assert.equal(downloadCalled, 1); // Did NOT download media when 600 MiB marker exists
    assert.match(sentMessages[1].content.text, /600 MiB media guardrail/);
    await bridge.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('RingBufferStore prunes out-of-order expired messages and transient sendMessage failure keeps sending state recoverable', async () => {
  const baseNow = 1_700_000_000_000;
  const ring = new RingBufferStore({ ttlMs: 24 * 60 * 60 * 1000 });
  // Record newer first, then older 60s earlier
  ring.record({
    chatJid: '919111@s.whatsapp.net',
    messageId: 'NEW_1',
    senderJid: '919111@s.whatsapp.net',
    text: 'newer',
    timestampMs: baseNow,
    nowMs: baseNow,
  });
  ring.record({
    chatJid: '919111@s.whatsapp.net',
    messageId: 'OLD_1',
    senderJid: '919111@s.whatsapp.net',
    text: 'older',
    timestampMs: baseNow - 60_000,
    nowMs: baseNow,
  });
  const checkNow = baseNow + 24 * 60 * 60 * 1000 - 1;
  const snap = ring.getSnapshot('919111@s.whatsapp.net', { nowMs: checkNow });
  assert.deepEqual(
    snap.messages.map((m) => m.messageId),
    ['NEW_1'],
  );

  // Transient sendMessage rejection leaves job in 'sending' for restart recovery
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baileys-v2-send-fail-'));
  try {
    const dbPath = path.join(tmpDir, 'assistant.sqlite');
    let now = 1_700_000_000_000;
    const tsSec = Math.floor(now / 1000);
    const { fetchFn } = makeFakeFetch({
      '/bridge/v2/config': () => ({
        ok: true,
        revision: 1,
        settings: { allowedDms: ['919111@s.whatsapp.net'] },
      }),
      '/bridge/v2/jobs/prepare': (body) => ({
        ok: true,
        decision: 'prepared',
        runToken: `tok_${body.jobId}`,
      }),
      '/bridge/v2/jobs/run': () => ({
        ok: true,
        decision: 'ready',
        replyText: 'Persisted through send failure',
      }),
    });

    let failOutboundOnce = true;
    const { sock, sentMessages } = makeFakeSock();
    const origSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options = {}) => {
      if (!content?.react && failOutboundOnce) {
        failOutboundOnce = false;
        throw new Error('Socket temporarily disconnected');
      }
      return origSend(jid, content, options);
    };

    const bridge = new AssistantBridge({
      webhookUrl: 'https://bot.example.workers.dev/webhook/whatsapp',
      webhookSecret: 'sec',
      instanceId: 'vm-send-fail',
      dbPath,
      logger: silentLogger,
      fetchFn,
      nowFn: () => now,
      typingDelayMs: 0,
    });
    await bridge.init();
    bridge.attachSocket(sock);
    await bridge.onConnected();

    await Promise.all(
      await bridge.handleMessagesUpsert({
        type: 'notify',
        messages: [
          { key: { remoteJid: '919111@s.whatsapp.net', id: 'SEND_FAIL_1', fromMe: false }, messageTimestamp: tsSec, message: { conversation: 'hello' } },
        ],
      }),
    );

    const jobId = deterministicId('vm-send-fail', '919111@s.whatsapp.net', 'SEND_FAIL_1');
    assert.equal(sentMessages.length, 0);
    assert.equal(bridge.store.getJob(jobId)?.state, 'sending');
    assert.equal(bridge.store.getJob(jobId)?.reply_text, 'Persisted through send failure');

    // Simulate reconnect/restart recovery
    now += 1000;
    await bridge.recoverUnfinishedJobs();
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].content.text, 'Persisted through send failure');
    assert.equal(bridge.store.getJob(jobId)?.state, 'sent');

    await bridge.shutdown();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
