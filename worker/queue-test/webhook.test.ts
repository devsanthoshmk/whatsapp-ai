import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { acceptWebhook, parseLiveUpsert } from './webhook.ts'

const secret = 'a1'.repeat(32)
const eventId = randomUUID()
const envelope = {
  version: 1,
  id: eventId,
  event: 'messages.upsert',
  receivedAt: Date.now(),
  sessionId: randomUUID(),
  data: { type: 'notify', messages: [
    { key: { id: 'one', remoteJid: 'a@s.whatsapp.net' } },
    { key: { id: 'two', remoteJid: 'b@s.whatsapp.net' } },
  ] },
}
const body = JSON.stringify(envelope)

function signedRequest(raw: string, options: { id?: string; timestamp?: string; deliveredBody?: string } = {}) {
  const id = options.id ?? eventId
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', secret).update(`v1.${timestamp}.${id}.${raw}`).digest('hex')
  return new Request('https://queue-test.example/events', {
    method: 'POST',
    headers: {
      'x-bridge-timestamp': timestamp,
      'x-bridge-event-id': id,
      'x-bridge-signature': signature,
    },
    body: options.deliveredBody ?? raw,
  })
}

test('returns 202 only after the queue accepts the original batch bytes', async () => {
  const enqueue = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let responded = false
  const response = acceptWebhook(signedRequest(body), secret, {
    async send(raw, options) {
      started.resolve()
      assert.equal(new TextDecoder().decode(raw), body)
      assert.deepEqual(options, { contentType: 'bytes' })
      await enqueue.promise
    },
  }).then(result => {
    responded = true
    return result
  })
  await started.promise
  assert.equal(responded, false)
  enqueue.resolve()
  assert.equal((await response).status, 202)
})

test('queue failure returns 503', async () => {
  const response = await acceptWebhook(signedRequest(body), secret, {
    async send() { throw new Error('synthetic enqueue failure') },
  })
  assert.equal(response.status, 503)
})

test('rejects tampering, stale timestamps, mismatched IDs and history without enqueueing', async () => {
  const invalid: [Request, number][] = [
    [signedRequest(body, { deliveredBody: body + ' ' }), 401],
    [signedRequest(body, { timestamp: String(Math.floor(Date.now() / 1000) - 301) }), 401],
    [signedRequest(body, { id: randomUUID() }), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, type: 'append' } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, messages: [null] } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, messages: [] } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, messages: [{ key: {} }] } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, messages: [{ key: { id: '' } }] } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, data: { ...envelope.data, messages: [{ key: { remoteJid: 'a@s.whatsapp.net' } }] } })), 400],
    [signedRequest(JSON.stringify({ ...envelope, version: 2 })), 400],
  ]
  for (const [request, status] of invalid) {
    let calls = 0
    const response = await acceptWebhook(request, secret, { async send() { calls++ } })
    assert.equal(response.status, status)
    assert.equal(calls, 0)
  }
})

test('caps the body in UTF-8 bytes', async () => {
  const max = body + 'é'.repeat(60 * 1024)
  const accepted = body + ' '.repeat(120 * 1024 - Buffer.byteLength(body))
  let calls = 0
  const queue = { async send() { calls++ } }
  assert.equal((await acceptWebhook(signedRequest(accepted), secret, queue)).status, 202)
  assert.equal((await acceptWebhook(signedRequest(max), secret, queue)).status, 413)
  assert.equal(calls, 1)
})

test('parses queue bytes returned as an ArrayBuffer or a byte view', () => {
  const bytes = new TextEncoder().encode(' ' + body + ' ')
  const view = bytes.subarray(1, -1)
  const expected = { id: eventId, messageCount: 2 }
  assert.deepEqual(parseLiveUpsert(view), expected)
  assert.deepEqual(parseLiveUpsert(view.slice().buffer), expected)
})
