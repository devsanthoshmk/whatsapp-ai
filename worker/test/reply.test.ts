import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import {
  composeReply, createRelaySender, deriveCallerToken, deriveWorkToken, normalizeRelayKey,
} from '../src/reply.ts'
import type { ServiceFetcher } from '../src/types.ts'

const KEY = 'a'.repeat(64)

function fetcher(respond: (request: Request) => Response | Promise<Response>): ServiceFetcher & {
  requests: Request[]
} {
  const requests: Request[] = []
  return {
    requests,
    async fetch(input, init) {
      const request = new Request(input, init)
      requests.push(request)
      return respond(request)
    },
  }
}

test('composes a bounded reply without control characters', () => {
  assert.equal(composeReply('  hello\r\n\r\n\r\nworld  '), 'hello\n\nworld')
  assert.equal(composeReply('a\u0000b\u0007c\u001fd'), 'abcd')
  assert.equal(composeReply('x'.repeat(1500))?.length, 1000)
  assert.equal(composeReply('\u0000 \n\n'), null)
  assert.equal(composeReply(''), null)
})

test('accepts only the relay caller key shape, quoted or plain', () => {
  assert.equal(normalizeRelayKey(KEY), KEY)
  assert.equal(normalizeRelayKey('"' + KEY + '"'), KEY)
  assert.equal(normalizeRelayKey(' ' + KEY + ' '), KEY)
  assert.equal(normalizeRelayKey(KEY.toUpperCase()), undefined)
  assert.equal(normalizeRelayKey('a'.repeat(63)), undefined)
  assert.equal(normalizeRelayKey(undefined), undefined)
})

test('derives the caller token the relay expects', async () => {
  const expected = createHmac('sha256', KEY).update('v1.caller').digest('hex')
  assert.equal(await deriveCallerToken(KEY), expected)
})

test('send skips the relay entirely without a key or binding', () => {
  assert.equal(createRelaySender(undefined, KEY), null)
  assert.equal(createRelaySender(fetcher(() => new Response('{}')), undefined), null)
  assert.equal(createRelaySender(fetcher(() => new Response('{}')), 'not-a-key'), null)
})

test('a 200 sends the exact relay contract and reads the outbound message id', async () => {
  const service = fetcher(() => new Response(JSON.stringify({
    ok: true,
    result: { key: { id: 'OUT-1' } },
  }), { status: 200 }))
  const sender = createRelaySender(service, KEY)!
  const result = await sender.send({
    jid: '111111111111@s.whatsapp.net',
    text: 'Hello',
    sessionId: 'session-1',
    idempotencyKey: 'wa-work-job-1',
  })

  assert.deepEqual(result, { kind: 'sent', messageId: 'OUT-1' })
  const request = service.requests[0]!
  assert.equal(new URL(request.url).pathname, '/work/v1/operations/messages.text')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.get('x-bridge-session-id'), 'session-1')
  assert.equal(request.headers.get('idempotency-key'), 'wa-work-job-1')
  assert.equal(request.headers.get('authorization'), 'Bearer ' + await deriveCallerToken(KEY))
  assert.equal(request.headers.get('x-work-caller'), await deriveWorkToken(KEY))
  assert.deepEqual(await request.json(), {
    jid: '111111111111@s.whatsapp.net',
    text: 'Hello',
  })
})

test('a malformed 200 body is an unknown outcome, not a silent sent', async () => {
  const sender = createRelaySender(fetcher(() => new Response('not json', { status: 200 })), KEY)!
  assert.deepEqual(
    await sender.send({
      jid: 'j', text: 't', sessionId: 's', idempotencyKey: 'idempotency-key-0001',
    }),
    { kind: 'stopped', code: 'outcome_unknown' },
  )
})

test('a successful body with a null result still counts as sent', async () => {
  const sender = createRelaySender(fetcher(() => new Response(
    JSON.stringify({ result: null }), { status: 200 },
  )), KEY)!
  assert.deepEqual(
    await sender.send({
      jid: 'j', text: 't', sessionId: 's', idempotencyKey: 'idempotency-key-0001',
    }),
    { kind: 'sent', messageId: null },
  )
})

test('statuses map to retry, gate closed and stopped outcomes', async () => {
  const cases: {
    status: number
    body: string
    expected: { kind: string; code?: string }
  }[] = [
    { status: 503, body: '{"error":"whatsapp_unavailable"}', expected: { kind: 'retry', code: 'whatsapp_unavailable' } },
    { status: 429, body: '{}', expected: { kind: 'retry', code: 'whatsapp_unavailable' } },
    { status: 403, body: '{"error":"mutations_disabled"}', expected: { kind: 'gate_closed', code: 'mutations_disabled' } },
    { status: 403, body: '{"error":"operation_not_allowed"}', expected: { kind: 'stopped', code: 'operation_not_allowed' } },
    { status: 401, body: '{}', expected: { kind: 'stopped', code: 'relay_unauthorized' } },
    { status: 428, body: '{}', expected: { kind: 'stopped', code: 'session_required' } },
    { status: 409, body: '{"error":"session_changed"}', expected: { kind: 'stopped', code: 'session_changed' } },
    { status: 409, body: '{"error":"outcome_unknown"}', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 409, body: '{"error":"idempotency_conflict"}', expected: { kind: 'stopped', code: 'idempotency_conflict' } },
    { status: 409, body: '{}', expected: { kind: 'stopped', code: 'relay_conflict' } },
    { status: 502, body: '', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 504, body: '', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 500, body: '{"error":"internal"}', expected: { kind: 'stopped', code: 'relay_500' } },
  ]
  for (const { status, body, expected } of cases) {
    const sender = createRelaySender(
      fetcher(() => new Response(body, { status })), KEY,
    )!
    const result = await sender.send({
      jid: 'j', text: 't', sessionId: 's', idempotencyKey: 'k',
    })
    assert.deepEqual(result, expected, String(status) + ' ' + body)
  }
})

test('a network failure is retryable, never a crash', async () => {
  const sender = createRelaySender(fetcher(() => {
    throw new Error('socket closed')
  }), KEY)!
  assert.deepEqual(
    await sender.send({ jid: 'j', text: 't', sessionId: 's', idempotencyKey: 'k' }),
    { kind: 'retry', code: 'relay_unreachable' },
  )
})
