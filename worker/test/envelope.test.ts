import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_HANDOFF_BODY_BYTES } from '../src/config.ts'
import { MAX_ITEM_METADATA_CHARS, parseHandoffEnvelope, readBoundedJson } from '../src/envelope.ts'
import { CHAT, SESSION, envelope, item } from './support.ts'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function body(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!
}

test('accepts a normalized text upsert envelope', () => {
  const value = envelope([item()])
  const result = parseHandoffEnvelope(clone(value))
  assert.deepEqual(result, { ok: true, value })
})

test('accepts a missing session as null and an empty item list for a marker', () => {
  const value = envelope([], { event: 'messages.reaction', itemCount: 1 })
  const parsed = parseHandoffEnvelope(clone({ ...value, sessionId: undefined }))
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.value.sessionId, null)
  assert.equal(parseHandoffEnvelope(clone(value)).ok, true)
})

test('rejects unknown fields, versions and envelope ids', () => {
  const value = envelope([item()])
  assert.deepEqual(
    parseHandoffEnvelope({ ...clone(value), extra: true }),
    { ok: false, code: 'invalid_envelope' },
  )
  assert.equal(parseHandoffEnvelope({ ...clone(value), version: 2 }).ok, false)
  assert.deepEqual(
    parseHandoffEnvelope({ ...clone(value), envelopeId: 'not-a-uuid' }),
    { ok: false, code: 'invalid_envelope' },
  )
  assert.deepEqual(
    parseHandoffEnvelope({ ...clone(value), receivedAt: 0 }),
    { ok: false, code: 'invalid_envelope' },
  )
  assert.deepEqual(
    parseHandoffEnvelope({ ...clone(value), itemCount: 0 }),
    { ok: false, code: 'invalid_envelope' },
  )
})

test('bounds items, text and the item count relationship', () => {
  const value = envelope([item()])
  assert.equal(
    parseHandoffEnvelope({
      ...clone(value),
      items: Array.from({ length: 6 }, () => clone(item())),
      itemCount: 6,
    }).ok,
    false,
  )
  assert.equal(
    parseHandoffEnvelope({ ...clone(value), items: [], itemCount: 2 }).ok,
    false,
  )
  assert.equal(
    parseHandoffEnvelope({
      ...clone(value),
      items: [clone(item({ text: 'x'.repeat(2001) }))],
    }).ok,
    false,
  )
  assert.equal(
    parseHandoffEnvelope({
      ...clone(value),
      items: [clone(item({ text: 'x'.repeat(2000) }))],
    }).ok,
    true,
  )
})

test('items are never accepted on a non-upsert event', () => {
  const value = envelope([item()], { event: 'messages.reaction' })
  assert.deepEqual(parseHandoffEnvelope(clone(value)), {
    ok: false,
    code: 'invalid_shape',
  })
})

test('rejects malformed keys, text and timestamps', () => {
  const base = envelope([item()])
  const cases: unknown[] = [
    { ...clone(base), items: [{ ...clone(item()), key: { id: 'x', extra: 'y' } }] },
    { ...clone(base), items: [{ ...clone(item()), key: { id: 'x', fromMe: 'no' } }] },
    { ...clone(base), items: [{ ...clone(item()), kind: 'text', text: null }] },
    { ...clone(base), items: [{ ...clone(item()), timestamp: -1 }] },
    { ...clone(base), items: [{ ...clone(item()), timestamp: 1.5 }] },
    { ...clone(base), items: [{ ...clone(item()), extra: true }] },
  ]
  for (const value of cases) {
    assert.deepEqual(parseHandoffEnvelope(value), { ok: false, code: 'invalid_shape' })
  }
})

test('collapses whitespace-only text into an unsupported item', () => {
  const value = envelope([item({ kind: 'unsupported', text: null })])
  assert.equal(parseHandoffEnvelope(clone(value)).ok, true)
})

test('readBoundedJson enforces the body bound and valid UTF-8 JSON', async () => {
  assert.deepEqual(await readBoundedJson(body('{"a":1}'), 64), { ok: true, value: { a: 1 } })
  assert.deepEqual(
    await readBoundedJson(body('x'.repeat(65)), 64),
    { ok: false, code: 'body_too_large' },
  )
  assert.deepEqual(
    await readBoundedJson(body('{nope'), 64),
    { ok: false, code: 'invalid_json' },
  )
  const invalid = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0xff, 0xfe]))
      controller.close()
    },
  })
  assert.deepEqual(await readBoundedJson(invalid, 64), { ok: false, code: 'invalid_json' })
  assert.deepEqual(await readBoundedJson(null, 64), { ok: true, value: undefined })
})

test('the handoff body bound stays far below the queue message ceiling', () => {
  assert.ok(MAX_HANDOFF_BODY_BYTES <= 64 * 1024)
  assert.ok(MAX_HANDOFF_BODY_BYTES > 8 * 1024)
})

test('the fixture identity fields survive parsing', () => {
  const value = envelope([item({
    key: {
      remoteJid: CHAT,
      participant: '222222222222@s.whatsapp.net',
      participantAlt: '333333333333@lid',
      remoteJidAlt: '444444444444@lid',
    },
  })])
  const parsed = parseHandoffEnvelope(clone(value))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.sessionId, SESSION)
  assert.equal(parsed.value.items[0]?.key.participant, '222222222222@s.whatsapp.net')
  assert.equal(parsed.value.items[0]?.key.remoteJidAlt, '444444444444@lid')
})

test('accepts valid optional senderContactName and chatTitle and rejects malformed values', () => {
  const withMetadata = envelope([{
    ...clone(item({ text: '@ai hi' })),
    senderContactName: 'Alice Saved',
    chatTitle: 'Ops Group',
  }])
  const parsed = parseHandoffEnvelope(clone(withMetadata))
  assert.deepEqual(parsed, { ok: true, value: withMetadata })

  const maxLen = 'a'.repeat(MAX_ITEM_METADATA_CHARS)
  assert.equal(
    parseHandoffEnvelope(clone(envelope([{
      ...clone(item({ text: '@ai hi' })),
      chatTitle: maxLen,
    }]))).ok,
    true,
  )

  const absent = parseHandoffEnvelope(clone(envelope([item()])))
  assert.equal(absent.ok, true)
  if (absent.ok) {
    assert.equal('senderContactName' in absent.value.items[0]!, false)
    assert.equal('chatTitle' in absent.value.items[0]!, false)
  }

  const invalidCases: unknown[] = [
    envelope([{ ...clone(item()), senderContactName: '' }]),
    envelope([{ ...clone(item()), senderContactName: '   ' }]),
    envelope([{ ...clone(item()), senderContactName: 'bad\nname' }]),
    envelope([{ ...clone(item()), senderContactName: 'x'.repeat(MAX_ITEM_METADATA_CHARS + 1) }]),
    envelope([{ ...clone(item()), chatTitle: '' }]),
    envelope([{ ...clone(item()), chatTitle: 'bad\tname' }]),
    envelope([{ ...clone(item()), chatTitle: 'x'.repeat(MAX_ITEM_METADATA_CHARS + 1) }]),
    { ...clone(envelope([item()])), items: [{ ...clone(item()), senderContactName: 123 }] },
    { ...clone(envelope([item()])), items: [{ ...clone(item()), chatTitle: null }] },
    envelope([{ ...clone(item({ kind: 'unsupported', text: null })), chatTitle: 'Ops Group' }]),
    envelope([{ ...clone(item({ key: { fromMe: true }, text: '@ai hi' })), senderContactName: 'Alice' }]),
  ]
  for (const value of invalidCases) {
    assert.deepEqual(parseHandoffEnvelope(value), { ok: false, code: 'invalid_shape' })
  }
})
