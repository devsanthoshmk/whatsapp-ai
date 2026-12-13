import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { ARCHIVE_PATH, forwardArchive } from './legacy-archive.ts'
import { parseEvent } from './webhook.ts'

const secret = 'synthetic-v2-secret'
const inbound = {
  id: 'legacy-message-id',
  eventType: 'messages.upsert',
  timestampMs: 1_760_000_000_000,
  chatJid: 'synthetic-chat',
  actorJid: 'synthetic-sender',
  messageId: 'synthetic-message',
  fromMe: false,
  payload: { upsertType: 'notify', textContent: 'synthetic private café text', senderName: 'Synthetic name' },
}

function signedRequest(
  body: string,
  options: { timestamp?: string; path?: string; signaturePath?: string; deliveredBody?: string } = {},
): Request {
  const timestamp = options.timestamp ?? String(Date.now())
  const prefix = `v2\nPOST\n${options.signaturePath ?? ARCHIVE_PATH}\n${timestamp}\n`
  const signature = createHmac('sha256', secret).update(prefix + body).digest('hex')
  return new Request(`https://queue-test.example${options.path ?? ARCHIVE_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': `sha256=${signature}`,
    },
    body: options.deliveredBody ?? body,
  })
}

function envelope(events = [inbound], revision = 1, instanceId = 'test-bridge'): string {
  return JSON.stringify({ instanceId, revision, events })
}

test('forwards exact signed bytes and waits for the queue before returning the original success', async () => {
  const pending = Promise.withResolvers<void>()
  const enqueueStarted = Promise.withResolvers<void>()
  const body = envelope([inbound, inbound,
    { ...inbound, id: 'sent-by-me', fromMe: true },
    { ...inbound, id: 'historical', payload: { ...inbound.payload, upsertType: 'append' } },
  ]) + '\r\n'
  const request = signedRequest(body)
  const upstreamResponse = new Response('{"ok":true,"disabled":true}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  let forwarded = false
  let finished = false

  const response = forwardArchive(request, secret, {
    async sendBatch(batch) {
      enqueueStarted.resolve()
      assert.ok(forwarded)
      assert.equal(batch.length, 1)
      assert.equal(batch[0].contentType, 'bytes')
      const raw = new TextDecoder().decode(batch[0].body)
      const parsed = parseEvent(batch[0].body)
      assert.ok(parsed.ok)
      assert.deepEqual(JSON.parse(raw), {
        version: 1, id: parsed.value.id, event: 'messages.upsert', receivedAt: inbound.timestampMs,
        data: { type: 'notify', messages: [{ key: { id: parsed.value.id } }] },
      })
      await pending.promise
    },
  }, async (url, init) => {
    forwarded = true
    assert.equal(url, `https://whatsapp-ai-worker.sanpro.workers.dev${ARCHIVE_PATH}`)
    assert.equal(init?.method, 'POST')
    assert.equal(new TextDecoder().decode(init?.body as ArrayBuffer), body)
    assert.deepEqual(new Headers(init?.headers), request.headers)
    return upstreamResponse
  }).then(result => {
    finished = true
    return result
  })
  await enqueueStarted.promise
  assert.equal(finished, false)
  pending.resolve()
  assert.equal(await response, upstreamResponse)
})

test('keeps queue bytes stable across retries and scopes IDs by instance', async () => {
  const queued: string[] = []
  const queue = {
    async sendBatch(batch: MessageSendRequest<Uint8Array<ArrayBuffer>>[]) {
      queued.push(new TextDecoder().decode(batch[0].body))
    },
  }
  const ok = async () => new Response(null, { status: 204 })
  const now = Date.now()
  await forwardArchive(signedRequest(envelope([inbound], 1), { timestamp: String(now - 30_000) }), secret, queue, ok)
  await forwardArchive(signedRequest(envelope([inbound], 9), { timestamp: String(now) }), secret, queue, ok)
  await forwardArchive(signedRequest(envelope([inbound], 9, 'another-instance')), secret, queue, ok)
  assert.equal(queued.length, 3)
  assert.equal(queued[0], queued[1])
  assert.notEqual(queued[1], queued[2])
})

test('passes upstream rejection through without enqueue and returns 503 on enqueue failure', async () => {
  const retryLater = new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } })
  const queue = { async sendBatch() { throw new Error('unexpected queue access') } }
  assert.equal(await forwardArchive(signedRequest(envelope()), secret, queue, async () => retryLater), retryLater)
  assert.equal((await forwardArchive(signedRequest(envelope()), secret, queue, async () => new Response())).status, 503)
  assert.equal((await forwardArchive(signedRequest(envelope()), secret, queue, async () => {
    throw new Error('synthetic network problem')
  })).status, 502)
  const empty = await forwardArchive(signedRequest(envelope([{ ...inbound, fromMe: true }])), secret, queue, async () =>
    new Response(null, { status: 204 }))
  assert.equal(empty.status, 204)
})

test('rejects wrong path, body tampering, stale UTC timestamp, compression and byte overrun', async () => {
  let forwarded = 0
  let enqueued = 0
  const body = envelope()
  const compressed = signedRequest(body)
  compressed.headers.set('content-encoding', 'gzip')
  const checks: [Request, number][] = [
    [signedRequest(body, { path: '/bridge/v2/jobs/run' }), 404],
    [signedRequest(body, { signaturePath: '/bridge/v2/jobs/run' }), 401],
    [signedRequest(body, { deliveredBody: body + ' ' }), 401],
    [signedRequest(body, { timestamp: String(Date.now() - 301_000) }), 401],
    [compressed, 415],
    [signedRequest(body + 'é'.repeat(16 * 1024)), 413],
    [signedRequest('{invalidJson}'), 400],
    [signedRequest(envelope(Array.from({ length: 51 }, () => inbound))), 400],
  ]
  for (const [request, status] of checks) {
    const response = await forwardArchive(request, secret, {
      async sendBatch() { enqueued++ },
    }, async () => {
      forwarded++
      return new Response()
    })
    assert.equal(response.status, status)
  }
  assert.equal(forwarded, 0)
  assert.equal(enqueued, 0)
})
