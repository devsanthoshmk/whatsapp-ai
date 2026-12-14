import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { parseEvent } from './events.ts'
import { encode, envelope, receivedEvents } from './test-support.ts'

test('parses every accepted event and reports its item count', () => {
  for (const { event, data, items } of Object.values(receivedEvents)) {
    const value = envelope(event, data)
    const parsed = parseEvent(encode(value))
    assert.deepEqual(parsed, {
      ok: true,
      value: { id: value.id, event, itemCount: items },
    })
  }
})

test('accepts ArrayBuffer and byte views', () => {
  const bytes = encode(envelope('messages.update', receivedEvents.update.data))
  const expected = {
    ok: true,
    value: { id: JSON.parse(new TextDecoder().decode(bytes)).id, event: 'messages.update', itemCount: 1 },
  }
  assert.deepEqual(parseEvent(bytes), expected)
  assert.deepEqual(parseEvent(bytes.slice().buffer), expected)
  const padded = new Uint8Array(bytes.byteLength + 2)
  padded.set(bytes, 1)
  padded[0] = 0x20
  padded[padded.length - 1] = 0x20
  assert.deepEqual(parseEvent(padded.subarray(1, padded.length - 1)), expected)
})

test('keeps the UUID grammar used by the bridge and the legacy archive', () => {
  const v4 = envelope('messages.reaction', receivedEvents.reaction.data)
  const v8id = randomUUID().replace(/^[0-9a-f]/, '8')
  const v8 = { ...v4, id: v8id }
  assert.equal(parseEvent(encode(v8)).ok, true)
  assert.deepEqual(parseEvent(encode({ ...v4, id: v4.id.toUpperCase() })),
    { ok: false, code: 'invalid_envelope' })
  assert.deepEqual(parseEvent(encode({ ...v4, id: 'not-a-uuid' })),
    { ok: false, code: 'invalid_envelope' })
})

test('rejects everything outside the five accepted events', () => {
  const rejected = [
    'creds.update',
    'connection.update',
    'messaging-history.set',
    'messages.media-update',
    'chats.upsert',
    'contacts.update',
    'groups.update',
    'call',
    'unknown.event',
  ]
  for (const event of rejected) {
    assert.deepEqual(parseEvent(encode(envelope(event, []))),
      { ok: false, code: 'unknown_event' }, event)
  }
})

test('rejects credential, history, QR and inline media material nested in an accepted event', () => {
  const upsert = receivedEvents.upsert.data
  const nested: [string, unknown][] = [
    ['messages.upsert', { ...upsert, messages: [{ key: { id: 'x' }, mediaData: { type: 'Buffer' } }] }],
    ['messages.upsert', { ...upsert, messages: [{ key: { id: 'x' }, message: { conversation: 'hi' }, historySync: {} }] }],
    ['messages.upsert', { ...upsert, messages: [{ key: { id: 'x' }, qr: 'pairing' }] }],
    ['messages.upsert', { ...upsert, messages: [{ key: { id: 'x' }, advSecretKey: 'secret' }] }],
    ['messages.upsert', {
      ...upsert,
      messages: [{
        key: { id: 'x' },
        message: {
          protocolMessage: {
            type: 6,
            historySyncNotification: { directPath: '/history', fileSha256: 'AAAA' },
          },
        },
      }],
    }],
    ['messages.upsert', {
      ...upsert,
      messages: [{
        key: { id: 'x' },
        message: {
          protocolMessage: {
            type: 14,
            appStateSyncKeyShare: { keys: [{ keyId: { id: 'k' }, keyData: 'AAAA' }] },
          },
        },
      }],
    }],
    ['messages.reaction', [{ key: { id: 'x' }, reaction: { text: '👍', qr: 'pairing' } }]],
    ['message-receipt.update', [{ key: { id: 'x' }, receipt: { userJid: 'a@s.whatsapp.net', rootKey: {} } }]],
  ]
  for (const [event, data] of nested) {
    assert.deepEqual(parseEvent(encode(envelope(event, data))),
      { ok: false, code: 'forbidden_payload' }, event)
  }
})

test('accepts ordinary message content, thumbnails and receipts', () => {
  for (const data of [
    {
      type: 'notify',
      messages: [{
        key: { id: 'x', remoteJid: 'a@s.whatsapp.net' },
        message: { conversation: 'hello' },
        messageTimestamp: 1700000000,
        pushName: 'Synthetic',
      }],
    },
    {
      type: 'notify',
      messages: [{
        key: { id: 'y' },
        message: { imageMessage: { jpegThumbnail: 'c2t5', mimetype: 'image/jpeg' } },
      }],
    },
    {
      type: 'notify',
      messages: [{
        key: { id: 'z' },
        message: {
          protocolMessage: {
            type: 0,
            key: { id: 'target', remoteJid: 'a@s.whatsapp.net' },
          },
        },
      }],
    },
  ]) {
    assert.equal(parseEvent(encode(envelope('messages.upsert', data))).ok, true)
  }
})

test('rejects malformed envelopes', () => {
  const good = envelope('messages.upsert', receivedEvents.upsert.data)
  const invalid: unknown[] = [
    { ...good, version: 2 },
    { ...good, id: 'x' },
    { ...good, receivedAt: 1.5 },
    { ...good, receivedAt: 0 },
    { ...good, receivedAt: 'now' },
    { ...good, sessionId: '' },
    { ...good, sessionId: 5 },
    { ...good, sessionId: 'x'.repeat(129) },
    { ...good, extra: true },
    { ...good, data: undefined },
    [],
    null,
    42,
  ]
  for (const value of invalid) {
    assert.deepEqual(parseEvent(encode(value)), { ok: false, code: 'invalid_envelope' }, JSON.stringify(value))
  }
  assert.deepEqual(parseEvent(new Uint8Array([0xff, 0xfe])), { ok: false, code: 'invalid_envelope' })
})

test('accepts the empty participant Baileys emits for a direct message', () => {
  // Observed live shape: cleanMessage() normalizes the absent direct-message participant to
  // ''. The queue must accept it and the handoff canonicalizes it back to null.
  const value = envelope('messages.upsert', {
    type: 'notify',
    messages: [{
      key: {
        remoteJid: '1234567890@s.whatsapp.net',
        fromMe: false,
        id: 'msg-direct',
        participant: '',
      },
      message: { conversation: 'hi' },
    }],
  })
  assert.deepEqual(parseEvent(encode(value)), {
    ok: true,
    value: { id: value.id, event: 'messages.upsert', itemCount: 1 },
  })
})

test('accepts a missing sessionId and nullable key fields', () => {
  const value = envelope('messages.update', [{
    key: { remoteJid: null, fromMe: null, id: 'msg-one', participant: null },
    update: { message: null },
  }], { sessionId: null })
  assert.equal(parseEvent(encode(value)).ok, true)
})

test('accepts every reaction removal form', () => {
  for (const reaction of [{}, { text: '' }, { text: null }, { text: '👍' }]) {
    const value = envelope('messages.reaction', [{
      key: { id: 'msg-one' }, reaction,
    }])
    assert.equal(parseEvent(encode(value)).ok, true, JSON.stringify(reaction))
  }
})

test('rejects invalid upsert shapes', () => {
  const base = receivedEvents.upsert.data
  const invalid = [
    { ...base, type: 'append' },
    { ...base, messages: [] },
    { ...base, messages: [null] },
    { ...base, messages: [{ key: {} }] },
    { ...base, messages: [{ key: { id: '' } }] },
    { ...base, messages: [{ key: { id: 5 } }] },
    { ...base, messages: [{ key: { id: 'x', participant: 5 } }] },
    { ...base, messages: [{ key: { id: 'x', participant: 'p'.repeat(513) } }] },
    { ...base, messages: [{ key: { id: 'x' }, message: 'text' }] },
    { ...base, requestId: 5 },
    { ...base, history: [] },
  ]
  for (const data of invalid) {
    assert.deepEqual(parseEvent(encode(envelope('messages.upsert', data))),
      { ok: false, code: 'invalid_shape' }, JSON.stringify(data))
  }
})

test('rejects invalid update, delete, reaction and receipt shapes', () => {
  const cases: [string, unknown][] = [
    ['messages.update', {}],
    ['messages.update', []],
    ['messages.update', [null]],
    ['messages.update', [{ key: { id: 'x' } }]],
    ['messages.update', [{ key: { id: 'x' }, update: null }]],
    ['messages.update', [{ update: {} }]],
    ['messages.delete', {}],
    ['messages.delete', { keys: [] }],
    ['messages.delete', { keys: [{ id: '' }] }],
    ['messages.delete', { keys: [null] }],
    ['messages.delete', { jid: 'a@s.whatsapp.net', all: false }],
    ['messages.delete', { jid: '', all: true }],
    ['messages.delete', { all: true }],
    ['messages.delete', { keys: [{ id: 'x' }], jid: 'a@s.whatsapp.net', all: true }],
    ['messages.delete', { jid: 'a@s.whatsapp.net', all: true, extra: 1 }],
    ['messages.reaction', []],
    ['messages.reaction', [null]],
    ['messages.reaction', [{ key: { id: 'x' } }]],
    ['messages.reaction', [{ key: { id: 'x' }, reaction: null }]],
    ['messages.reaction', [{ key: { id: 'x' }, reaction: { text: 5 } }]],
    ['messages.reaction', [{ key: { id: 'x' }, reaction: { key: { id: '' } } }]],
    ['message-receipt.update', []],
    ['message-receipt.update', [null]],
    ['message-receipt.update', [{ key: { id: 'x' } }]],
    ['message-receipt.update', [{ key: { id: 'x' }, receipt: null }]],
    ['message-receipt.update', [{ key: { id: 'x' }, receipt: { userJid: '' } }]],
    ['message-receipt.update', [{ key: { id: 'x' }, receipt: { userJid: 5 } }]],
  ]
  for (const [event, data] of cases) {
    assert.deepEqual(parseEvent(encode(envelope(event, data))),
      { ok: false, code: 'invalid_shape' }, `${event} ${JSON.stringify(data)}`)
  }
})
