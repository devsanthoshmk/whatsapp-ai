import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractMessageDetails,
  normalizeCalls,
  normalizeMessagesUpdate,
  normalizeMessagesUpsert,
} from '../src/normalize.js';

test('extractMessageDetails handles text, quotes, and media metadata without downloading', () => {
  const res = extractMessageDetails({
    message: {
      imageMessage: {
        caption: 'Look at this',
        mimetype: 'image/jpeg',
        fileLength: 42000,
        width: 800,
        height: 600,
        contextInfo: { stanzaId: 'QUOTED_123' },
      },
    },
  });

  assert.equal(res.messageType, 'image');
  assert.equal(res.textContent, 'Look at this');
  assert.equal(res.quotedMessageId, 'QUOTED_123');
  assert.deepEqual(res.mediaMeta, {
    mimetype: 'image/jpeg',
    fileLength: 42000,
    width: 800,
    height: 600,
  });
});

test('extractMessageDetails unwraps deviceSentMessage from primary phone', () => {
  const res = extractMessageDetails({
    message: {
      deviceSentMessage: {
        destinationJid: '917904127446@s.whatsapp.net',
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: { text: 'hi' },
            },
          },
        },
      },
    },
  });

  assert.equal(res.messageType, 'text');
  assert.equal(res.textContent, 'hi');
});

test('normalizeMessagesUpsert captures incoming and outgoing messages', () => {
  const events = normalizeMessagesUpsert({
    type: 'notify',
    messages: [
      {
        key: { remoteJid: '12345@g.us', id: 'MSG_1', fromMe: false, participant: '9199999@s.whatsapp.net' },
        pushName: 'Alice',
        messageTimestamp: 1700000000,
        message: { conversation: 'hello group' },
      },
      {
        key: { remoteJid: '9188888@s.whatsapp.net', id: 'MSG_2', fromMe: true },
        messageTimestamp: 1700000005,
        message: { extendedTextMessage: { text: 'sent reply' } },
      },
    ],
  });

  assert.equal(events.length, 2);
  assert.equal(events[0].eventType, 'messages.upsert');
  assert.equal(events[0].fromMe, false);
  assert.equal(events[0].actorJid, '9199999@s.whatsapp.net');
  assert.equal(events[0].payload.textContent, 'hello group');

  assert.equal(events[1].fromMe, true);
  assert.equal(events[1].payload.textContent, 'sent reply');
});

test('normalizeMessagesUpdate maps numeric status and edits', () => {
  const events = normalizeMessagesUpdate([
    {
      key: { remoteJid: '9188888@s.whatsapp.net', id: 'MSG_2', fromMe: true },
      update: { status: 4 },
    },
  ]);

  assert.equal(events.length, 1);
  assert.equal(events[0].payload.status, 'read');
});

test('normalizeCalls captures missed/incoming calls', () => {
  const events = normalizeCalls([
    {
      id: 'CALL_1',
      chatId: '9199999@s.whatsapp.net',
      from: '9199999@s.whatsapp.net',
      isVideo: false,
      isGroup: false,
      status: 'timeout',
      date: '2026-12-10T15:00:00Z',
    },
  ]);

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'call');
  assert.equal(events[0].payload.status, 'timeout');
  assert.equal(events[0].payload.callerJid, '9199999@s.whatsapp.net');
});
