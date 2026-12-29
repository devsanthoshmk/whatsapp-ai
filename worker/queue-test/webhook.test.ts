import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { acceptWebhook } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'
import {
  capturingLogger, encode, envelope, receivedEvents, signedRequest, testSecret,
} from './test-support.ts'

const acceptedEvents = Object.values(receivedEvents)

function captureQueue() {
  const sent: Uint8Array<ArrayBuffer>[] = []
  return {
    sent,
    queue: {
      async send(raw: Uint8Array<ArrayBuffer>) {
        const copy = new Uint8Array(raw.byteLength)
        copy.set(raw)
        sent.push(copy)
        // Queues may transfer the buffer; the intake must not read it after send.
        structuredClone(raw, { transfer: [raw.buffer] })
      },
    },
  }
}

function logFields(lines: ReturnType<typeof capturingLogger>['lines']) {
  return lines.map(line => ({ ...line.fields }))
}

test('accepts every supported event and enqueues the exact signed bytes', async () => {
  for (const { event, data, items } of acceptedEvents) {
    const value = envelope(event, data)
    const body = JSON.stringify(value)
    const { sent, queue } = captureQueue()
    const { logger, lines } = capturingLogger()
    const response = await acceptWebhook(
      signedRequest(body, { id: value.id }), testSecret, queue, logger,
    )
    assert.equal(response.status, 202, event)
    assert.equal(response.body, null)
    assert.equal(sent.length, 1, event)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(sent[0])), value, event)
    assert.deepEqual(logFields(lines), [
      { name: event, items, bytes: Buffer.byteLength(body) },
    ], event)
  }
})

test('returns 202 only after the queue accepts the exact bytes', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const body = JSON.stringify(value)
  const enqueue = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let responded = false
  const response = acceptWebhook(signedRequest(body, { id: value.id }), testSecret, {
    async send(raw: QueueBytes, options: QueueSendOptions) {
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

test('a duplicate delivery is still accepted by intake', async () => {
  const value = envelope('messages.reaction', receivedEvents.reaction.data)
  const body = JSON.stringify(value)
  const { sent, queue } = captureQueue()
  const first = signedRequest(body, { id: value.id })
  const second = signedRequest(body, { id: value.id })
  assert.equal((await acceptWebhook(first, testSecret, queue)).status, 202)
  assert.equal((await acceptWebhook(second, testSecret, queue)).status, 202)
  assert.deepEqual(sent[0], sent[1])
})

test('queue failure returns 503 and logs the code', async () => {
  const value = envelope('messages.update', receivedEvents.update.data)
  const { logger, lines } = capturingLogger()
  const response = await acceptWebhook(
    signedRequest(JSON.stringify(value), { id: value.id }), testSecret,
    { async send() { throw new Error('synthetic enqueue failure') } }, logger,
  )
  assert.equal(response.status, 503)
  assert.deepEqual(logFields(lines), [{ code: 'enqueue_failed', status: 503 }])
})

test('rejects unknown events, bad shapes and bad envelopes without enqueueing', async () => {
  const good = envelope('messages.upsert', receivedEvents.upsert.data)
  const invalid: [string, number][] = [
    [JSON.stringify(envelope('chats.upsert', [])), 400],
    [JSON.stringify(envelope('creds.update', { updated: true })), 400],
    [JSON.stringify(envelope('messaging-history.set', { messages: [] })), 400],
    [JSON.stringify(envelope('messages.media-update', [])), 400],
    [JSON.stringify(envelope('connection.update', {})), 400],
    [JSON.stringify(envelope('messages.update', [])), 400],
    [JSON.stringify(envelope('messages.update', {})), 400],
    [JSON.stringify(envelope('messages.delete', { keys: [] })), 400],
    [JSON.stringify(envelope('messages.delete', { all: true })), 400],
    [JSON.stringify(envelope('messages.reaction', [{ key: { id: 'x' }, reaction: { text: 5 } }])), 400],
    [JSON.stringify(envelope('message-receipt.update', [{ key: { id: 'x' }, receipt: null }])), 400],
    [JSON.stringify(envelope('messages.upsert', {
      ...receivedEvents.upsert.data,
      messages: [{ key: { id: 'x' }, mediaData: {} }],
    })), 400],
    [JSON.stringify({ ...good, version: 2 }), 400],
    [JSON.stringify({ ...good, data: undefined }), 400],
    [JSON.stringify({ ...good, extra: true }), 400],
    ['{"version":1', 400],
    ['', 400],
  ]
  for (const [body, status] of invalid) {
    const { sent, queue } = captureQueue()
    const { logger, lines } = capturingLogger()
    let id: string = randomUUID()
    try {
      const parsed = JSON.parse(body) as { id?: unknown }
      if (typeof parsed.id === 'string') id = parsed.id
    } catch {}
    const response = await acceptWebhook(
      signedRequest(body, { id }), testSecret, queue, logger,
    )
    assert.equal(response.status, status, body.slice(0, 120))
    assert.equal(sent.length, 0, body.slice(0, 120))
    assert.equal(lines.length, 1, body.slice(0, 120))
    assert.equal(lines[0].at, 'event_rejected')
  }
})

test('rejects tampered bodies, stale timestamps, bad IDs and mismatched envelopes', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const body = JSON.stringify(value)
  const now = Math.floor(Date.now() / 1000)
  const otherId = randomUUID()
  const invalid: [Request, number, string][] = [
    [signedRequest(body, { id: value.id, signature: '0'.repeat(64) }), 401, 'bad_signature'],
    [signedRequest(body, { id: value.id, timestamp: String(now - 3600) }), 401, 'bad_timestamp'],
    [signedRequest(body, { id: value.id, timestamp: String(now + 3600) }), 401, 'bad_timestamp'],
    [signedRequest(body, { id: value.id, timestamp: 'now' }), 401, 'bad_timestamp'],
    [signedRequest(body, { id: 'not-a-uuid' }), 401, 'bad_event_id'],
    [signedRequest(body, { id: value.id, signature: 'short' }), 401, 'bad_signature'],
    [signedRequest(body, { id: otherId }), 400, 'event_id_mismatch'],
    [signedRequest(body, { id: value.id, deliveredBody: body + ' ' }), 401, 'bad_signature'],
  ]
  for (const [request, status, code] of invalid) {
    const { sent, queue } = captureQueue()
    const { logger, lines } = capturingLogger()
    const response = await acceptWebhook(request, testSecret, queue, logger)
    assert.equal(response.status, status, code)
    assert.equal(sent.length, 0, code)
    assert.equal(lines[0]?.fields.code, code)
  }
})

test('caps the body at 120 KiB of exact UTF-8 bytes', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const body = JSON.stringify(value)
  const padding = 120 * 1024 - Buffer.byteLength(body)
  assert.ok(padding > 0)
  const accepted = body + ' '.repeat(padding)
  const rejected = body + ' '.repeat(padding + 1)
  const { sent, queue } = captureQueue()
  const quiet = capturingLogger().logger
  assert.equal((await acceptWebhook(
    signedRequest(accepted, { id: value.id }), testSecret, queue, quiet,
  )).status, 202)
  const { logger, lines } = capturingLogger()
  assert.equal((await acceptWebhook(
    signedRequest(rejected, { id: value.id }), testSecret, queue, logger,
  )).status, 413)
  assert.equal(sent.length, 1)
  assert.deepEqual(logFields(lines), [{ code: 'body_too_large', status: 413 }])
})

test('returns 503 when the signing secret is missing or malformed', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const request = signedRequest(JSON.stringify(value), { id: value.id })
  for (const secret of [undefined, '', 'not-hex']) {
    const { sent, queue } = captureQueue()
    const { logger } = capturingLogger()
    assert.equal((await acceptWebhook(request, secret, queue, logger)).status, 503)
    assert.equal(sent.length, 0)
  }
})

test('rejects non-POST methods and unknown paths without logging', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const { queue } = captureQueue()
  const { logger, lines } = capturingLogger()
  const body = JSON.stringify(value)
  const get = new Request('https://queue-test.example/events', {
    method: 'GET',
    headers: {
      'x-bridge-timestamp': '1', 'x-bridge-event-id': value.id, 'x-bridge-signature': 'a'.repeat(64),
    },
  })
  assert.equal((await acceptWebhook(get, testSecret, queue, logger)).status, 405)
  const wrongPath = signedRequest(body, { id: value.id, path: '/other' })
  assert.equal((await acceptWebhook(wrongPath, testSecret, queue, logger)).status, 404)
  assert.equal(lines.length, 0)
})

test('logged fields never carry identifiers or payload content', async () => {
  const value = envelope('messages.upsert', receivedEvents.upsert.data)
  const body = JSON.stringify(value)
  const { logger, lines } = capturingLogger()
  await acceptWebhook(signedRequest(body, { id: value.id }), testSecret, captureQueue().queue, logger)
  await acceptWebhook(signedRequest(body, { id: value.id, signature: '0'.repeat(64) }),
    testSecret, captureQueue().queue, logger)
  const allowed = new Set(['name', 'items', 'bytes', 'code', 'status', 'attempt', 'deliveries'])
  for (const line of lines) {
    assert.deepEqual(new Set(Object.keys(line.fields)) , new Set(
      Object.keys(line.fields).filter(key => allowed.has(key)),
    ))
  }
  const serialized = JSON.stringify(lines)
  for (const privateValue of [value.id, 'synthetic-test-session', 'msg-one', 'msg-two', 'a@s.whatsapp.net']) {
    assert.equal(serialized.includes(privateValue), false, privateValue)
  }
})

test('signed triggers reach Work after durable enqueue without waiting for consumer delivery', async () => {
  const { earlyHandoff } = await import('./early-handoff.ts')
  const { consumeMessages } = await import('./consumer.ts')
  const value = envelope('messages.upsert', { type: 'notify', messages: [{
    key: { remoteJid: '123456789@s.whatsapp.net', fromMe: false, id: 'trigger' },
    message: { conversation: '@Assist hello' },
  }] })
  const { sent, queue } = captureQueue()
  const receipts: string[] = []
  const jobs: string[] = []
  const writer = { async record(input: { digest: string }) {
    assert.equal(sent.length, 1)
    receipts.push(input.digest)
    return receipts.length === 1 ? 'recorded' as const : 'duplicate' as const
  } }
  const work = { async handoff(input: { envelopeId: string }) {
    jobs.push(input.envelopeId)
    return { ok: true, status: 200, jobs: 1 }
  } }
  const { logger } = capturingLogger()
  let pending: Promise<void> | undefined
  const request = () => signedRequest(JSON.stringify(value), { id: value.id })
  const early = (raw: ArrayBuffer, count: number) => { pending = earlyHandoff(raw, count, writer, work) }
  assert.equal((await acceptWebhook(request(), testSecret, {
    async send() { throw new Error('offline') },
  }, logger, early)).status, 503)
  assert.equal(pending, undefined)
  assert.equal((await acceptWebhook(request(), testSecret, queue, logger, early)).status, 202)
  await pending
  assert.equal(jobs.length, 1)
  let acked = false
  await consumeMessages([{ body: sent[0], attempts: 1, ack() { acked = true }, retry() { assert.fail() } }],
    writer, work, logger)
  assert.ok(acked)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[0], jobs[1])
  assert.equal(receipts[0], receipts[1])
  await earlyHandoff(sent[0].buffer, 1, writer, work)
  assert.equal(jobs.length, 2)
})
