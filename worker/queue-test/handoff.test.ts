import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_HANDOFF_BYTES, MAX_HANDOFF_ITEMS, MAX_HANDOFF_METADATA_CHARS, MAX_HANDOFF_TEXT_CHARS,
  MAX_HANDOFF_TOTAL_ITEMS, normalizeForWork,
} from './handoff.ts'
import type { HandoffEnvelope } from './handoff.ts'
import { encode, envelope, receivedEvents } from './test-support.ts'

function upsert(messages: unknown[], type = 'notify') {
  return envelope('messages.upsert', { type, messages })
}

async function values(
  raw: Uint8Array<ArrayBuffer>, itemCount: number,
): Promise<HandoffEnvelope[]> {
  const result = await normalizeForWork(raw, itemCount)
  assert.equal(result.ok, true)
  if (!result.ok) throw new Error('normalize failed')
  return result.values
}

test('normalizes text messages into a bounded handoff envelope', async () => {
  const value = upsert([
    {
      key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm1' },
      message: { conversation: 'hello' },
      messageTimestamp: 1700000000,
    },
    {
      key: {
        remoteJid: 'b@g.us', fromMe: false, id: 'm2', participant: 'c@s.whatsapp.net',
      },
      message: { extendedTextMessage: { text: '  extended  ' } },
      messageTimestamp: { low: 1700000001, high: 0 },
    },
  ])
  const [handoff] = await values(encode(value), 2)
  assert.ok(handoff)
  assert.equal(handoff.envelopeId, value.id)
  assert.equal(handoff.sessionId, 'synthetic-test-session')
  assert.equal(handoff.itemCount, 2)
  assert.deepEqual(handoff.items.map(item => item.kind), ['text', 'text'])
  assert.deepEqual(handoff.items.map(item => item.text), ['hello', 'extended'])
  assert.equal(handoff.items[1]?.timestamp, 1_700_000_001)
  assert.equal(handoff.items[1]?.key.participant, 'c@s.whatsapp.net')
})

test('media and reactions become unsupported items with no payload', async () => {
  const value = upsert([{
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm1' },
    message: { imageMessage: { url: 'https://secret.example', caption: 'caption' } },
    messageTimestamp: '1700000000',
  }])
  const [handoff] = await values(encode(value), 1)
  assert.deepEqual(handoff?.items[0], {
    key: {
      id: 'm1',
      remoteJid: 'a@s.whatsapp.net',
      fromMe: false,
      participant: null,
      participantAlt: null,
      remoteJidAlt: null,
    },
    kind: 'unsupported',
    text: null,
    timestamp: 1_700_000_000,
  })
})

test('caps text at the handoff limit and splits a large batch into bounded chunks', async () => {
  const value = upsert(Array.from({ length: 5 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm' + index },
    message: { conversation: 'x'.repeat(5000) },
  })))
  const [handoff] = await values(encode(value), 5)
  assert.equal(handoff?.items.length, MAX_HANDOFF_ITEMS)
  assert.equal(handoff?.items[0]?.text?.length, MAX_HANDOFF_TEXT_CHARS)

  const six = upsert(Array.from({ length: 6 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm' + index },
    message: { conversation: 'hi' },
  })))
  const chunks = await values(encode(six), 6)
  assert.deepEqual(chunks.map(chunk => chunk.items.length), [5, 1])
  assert.deepEqual(chunks.flatMap(chunk => chunk.items.map(item => item.key.id)),
    ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
  assert.notEqual(chunks[0]?.envelopeId, chunks[1]?.envelopeId)
  assert.equal(chunks[0]?.envelopeId, six.id)
  assert.deepEqual(chunks.map(chunk => chunk.itemCount), [5, 1])
})

test('packs chunks by encoded bytes and caps the total per delivery', async () => {
  const escaped = '\u0001'.repeat(MAX_HANDOFF_TEXT_CHARS)
  const value = upsert(Array.from({ length: 10 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'esc' + index },
    message: { conversation: escaped },
  })))
  const chunks = await values(encode(value), 10)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.flatMap(chunk => chunk.items).length, 10)
  for (const chunk of chunks) {
    assert.ok(chunk.items.length <= MAX_HANDOFF_ITEMS)
    assert.ok(new TextEncoder().encode(JSON.stringify(chunk)).byteLength <= MAX_HANDOFF_BYTES)
  }

  const forty = upsert(Array.from({ length: MAX_HANDOFF_TOTAL_ITEMS }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 't' + index },
    message: { conversation: 'hi' },
  })))
  const many = await values(encode(forty), MAX_HANDOFF_TOTAL_ITEMS)
  assert.equal(many.length, MAX_HANDOFF_TOTAL_ITEMS / MAX_HANDOFF_ITEMS)

  const over = upsert(Array.from({ length: MAX_HANDOFF_TOTAL_ITEMS + 1 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'o' + index },
    message: { conversation: 'hi' },
  })))
  assert.deepEqual(
    await normalizeForWork(encode(over), MAX_HANDOFF_TOTAL_ITEMS + 1),
    { ok: false, code: 'too_many_items' },
  )
})

test('non-upsert events carry no items and keep the event and item count', async () => {
  const [handoff] = await values(
    encode(envelope(receivedEvents.reaction.event, receivedEvents.reaction.data)),
    receivedEvents.reaction.items,
  )
  assert.equal(handoff?.event, 'messages.reaction')
  assert.equal(handoff?.itemCount, 1)
  assert.deepEqual(handoff?.items, [])
})

test('a missing session is normalized to null and the queue id is kept', async () => {
  const value = envelope('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm1' },
      message: { conversation: 'hi' },
    }],
  }, { sessionId: null })
  const [handoff] = await values(encode(value), 1)
  assert.equal(handoff?.sessionId, null)
  assert.equal(handoff?.envelopeId, value.id)
  assert.equal(handoff?.items.length, 1)
})

test('an empty optional identity field is canonicalized like an absent one', async () => {
  const text = 'hello'
  const [empty] = await values(encode(upsert([{
    key: {
      remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm1', participant: '',
    },
    message: { conversation: text },
  }])), 1)
  const [absent] = await values(encode(upsert([{
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'm1' },
    message: { conversation: text },
  }])), 1)
  assert.deepEqual(empty?.items[0]?.key, absent?.items[0]?.key)
  assert.equal(empty?.items[0]?.key.participant, null)
  assert.equal(empty?.items[0]?.text, text)
})

test('an out-of-range item count is rejected before the handoff', async () => {
  assert.deepEqual(
    await normalizeForWork(encode(upsert([])), 0),
    { ok: false, code: 'invalid_shape' },
  )
  assert.deepEqual(
    await normalizeForWork(encode(upsert([])), 1001),
    { ok: false, code: 'invalid_shape' },
  )
})

test('invalid JSON, unknown event shapes and malformed messages are rejected', async () => {
  assert.deepEqual(await normalizeForWork(new Uint8Array([0xff]), 1), {
    ok: false,
    code: 'invalid_body',
  })
  assert.deepEqual(await normalizeForWork(encode({ version: 1 }), 1), {
    ok: false,
    code: 'invalid_shape',
  })
  const keyOnly = await normalizeForWork(
    encode(upsert([{ key: { id: 'x' }, message: {} }])), 1,
  )
  assert.equal(keyOnly.ok, true)
  if (keyOnly.ok) {
    assert.equal(keyOnly.values[0]?.items[0]?.kind, 'unsupported')
    assert.equal(keyOnly.values[0]?.items[0]?.key.remoteJid, null)
  }
  assert.deepEqual(await normalizeForWork(encode(envelope('messages.upsert', { type: 'notify' })), 1), {
    ok: false,
    code: 'invalid_shape',
  })
  assert.deepEqual(await normalizeForWork(encode(upsert([{ message: {} }])), 1), {
    ok: false,
    code: 'invalid_shape',
  })
})

test('an oversized identity key is rejected instead of silently truncated', async () => {
  const value = upsert([{
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'i'.repeat(513) },
    message: { conversation: 'hi' },
  }])
  assert.deepEqual(await normalizeForWork(encode(value), 1), {
    ok: false,
    code: 'invalid_shape',
  })
})

test('the handoff key carries only the documented identity fields', async () => {
  const [handoff] = await values(encode(upsert([{
    key: {
      remoteJid: 'a@s.whatsapp.net',
      fromMe: false,
      id: 'm1',
      participant: 'p@s.whatsapp.net',
      participantAlt: 'p@lid',
      remoteJidAlt: 'a@lid',
      serverId: 'secret',
    },
    message: { conversation: 'hi' },
  }])), 1)
  assert.deepEqual(Object.keys(handoff?.items[0]!.key ?? {}).sort(), [
    'fromMe', 'id', 'participant', 'participantAlt', 'remoteJid', 'remoteJidAlt',
  ])
  assert.ok(!JSON.stringify(handoff).includes('secret'))
})

test('forwards optional senderContactName and chatTitle only for possible triggers and never pushName', async () => {
  const [handoff] = await values(encode(upsert([
    {
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'm1', participant: '1@s.whatsapp.net' },
      message: { conversation: '@Assist status?' },
      pushName: 'Untrusted Push',
      senderContactName: '  Alice\nSaved  ',
      chatTitle: 'Ops\tGroup',
    },
    {
      key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id: 'm2' },
      message: { conversation: 'regular chat' },
      pushName: 'Untrusted Push',
      senderContactName: 'Should Omit',
      chatTitle: 'Should Omit',
    },
    {
      key: { remoteJid: '1@s.whatsapp.net', fromMe: true, id: 'm3' },
      message: { conversation: '@ai note to self' },
      senderContactName: 'Wrong Outgoing Sender',
      chatTitle: 'Alice Saved',
    },
    {
      key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id: 'm4' },
      message: { conversation: '@ai check push only' },
      pushName: 'Only Push Name',
      senderContactName: 42,
      chatTitle: 'x'.repeat(MAX_HANDOFF_METADATA_CHARS - 1) + '😀z',
    },
    {
      key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id: 'm5' },
      message: { conversation: '@ai empty metadata' },
      senderContactName: '\n\t\u0000',
      chatTitle: '',
    },
  ])), 5)
  assert.equal(handoff?.items[0]?.senderContactName, 'Alice Saved')
  assert.equal(handoff?.items[0]?.chatTitle, 'Ops Group')
  assert.equal('senderContactName' in handoff!.items[1]!, false)
  assert.equal('chatTitle' in handoff!.items[1]!, false)
  assert.equal('senderContactName' in handoff!.items[2]!, false)
  assert.equal(handoff?.items[2]?.chatTitle, 'Alice Saved')
  assert.equal('senderContactName' in handoff!.items[3]!, false)
  assert.equal(handoff?.items[3]?.chatTitle, 'x'.repeat(MAX_HANDOFF_METADATA_CHARS - 1))
  assert.equal('senderContactName' in handoff!.items[4]!, false)
  assert.equal('chatTitle' in handoff!.items[4]!, false)
})

test('unsupported media captions with trigger text never forward metadata', async () => {
  const [handoff] = await values(encode(upsert([
    {
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'u1', participant: '1@s.whatsapp.net' },
      message: { imageMessage: { caption: '@ai describe' } },
      senderContactName: 'Alice Saved',
      chatTitle: 'Ops Group',
    },
    {
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'u2', participant: '1@s.whatsapp.net' },
      message: { videoMessage: { caption: '@assist clip' } },
      senderContactName: 'Alice Saved',
      chatTitle: 'Ops Group',
    },
    {
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'u3', participant: '1@s.whatsapp.net' },
      message: { conversation: '   ' },
      senderContactName: 'Alice Saved',
      chatTitle: 'Ops Group',
    },
  ])), 3)
  assert.deepEqual(handoff?.items.map(item => [item.kind, item.text]), [
    ['unsupported', null],
    ['unsupported', null],
    ['unsupported', null],
  ])
  for (const item of handoff?.items ?? []) {
    assert.equal('senderContactName' in item, false)
    assert.equal('chatTitle' in item, false)
  }
})

test('optional metadata cannot shift chunk boundaries, envelope ids, keys, or cause too_large', async () => {
  const baseText = '@ai ' + '\u0001'.repeat(MAX_HANDOFF_TEXT_CHARS - 4)
  const envelopeId = '00000000-0000-4000-8000-000000000099'
  const withoutMetaMessages = Array.from({ length: 5 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'near' + index },
    message: { conversation: baseText },
  }))
  const baseChunks = await values(
    encode(envelope('messages.upsert', { type: 'notify', messages: withoutMetaMessages }, { id: envelopeId })),
    5,
  )
  // Force chunk 0 just under MAX_HANDOFF_BYTES without metadata by padding key IDs (each <= 512).
  let remaining = MAX_HANDOFF_BYTES - new TextEncoder().encode(JSON.stringify(baseChunks[0])).byteLength - 10
  const tightMessages = withoutMetaMessages.map(message => {
    const add = Math.max(0, Math.min(remaining, 512 - message.key.id.length))
    remaining -= add
    return { ...message, key: { ...message.key, id: message.key.id + 'k'.repeat(add) } }
  })
  const tightBase = await values(
    encode(envelope('messages.upsert', { type: 'notify', messages: tightMessages }, {
      id: envelopeId,
      receivedAt: 1_700_000_000_000,
    })),
    5,
  )
  const tightBytes = new TextEncoder().encode(JSON.stringify(tightBase[0])).byteLength
  assert.ok(tightBytes <= MAX_HANDOFF_BYTES)
  assert.ok(tightBytes > MAX_HANDOFF_BYTES - 100)

  const tightMeta = await values(
    encode(envelope('messages.upsert', {
      type: 'notify',
      messages: tightMessages.map(message => ({
        ...message,
        senderContactName: 'Alice '.repeat(20),
        chatTitle: 'Group '.repeat(20),
      })),
    }, { id: envelopeId, receivedAt: 1_700_000_000_000 })),
    5,
  )
  assert.equal(tightMeta.length, tightBase.length)
  assert.deepEqual(tightMeta[0], tightBase[0])
  assert.equal('senderContactName' in tightMeta[0]!.items[0]!, false)
  assert.equal('chatTitle' in tightMeta[0]!.items[0]!, false)

  // Retrying the same multi-chunk batch with changed cache metadata keeps identical chunk
  // counts, envelope IDs, item counts, and message keys.
  const tenBase = Array.from({ length: 10 }, (_, index) => ({
    key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'r' + index },
    message: { conversation: baseText },
  }))
  const tenNoMeta = await values(
    encode(envelope('messages.upsert', { type: 'notify', messages: tenBase }, { id: envelopeId })),
    10,
  )
  const tenChangedMeta = await values(
    encode(envelope('messages.upsert', {
      type: 'notify',
      messages: tenBase.map((message, index) => ({
        ...message,
        senderContactName: index % 2 === 0 ? 'Renamed Alice' : 'S'.repeat(120),
        chatTitle: 'T'.repeat(120),
      })),
    }, { id: envelopeId })),
    10,
  )
  assert.equal(tenChangedMeta.length, tenNoMeta.length)
  for (let i = 0; i < tenNoMeta.length; i++) {
    assert.equal(tenChangedMeta[i]?.envelopeId, tenNoMeta[i]?.envelopeId)
    assert.equal(tenChangedMeta[i]?.itemCount, tenNoMeta[i]?.itemCount)
    assert.deepEqual(
      tenChangedMeta[i]?.items.map(item => item.key),
      tenNoMeta[i]?.items.map(item => item.key),
    )
    assert.ok(new TextEncoder().encode(JSON.stringify(tenChangedMeta[i])).byteLength <= MAX_HANDOFF_BYTES)
  }
})
