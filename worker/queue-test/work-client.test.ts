import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkClient } from './work-client.ts'
import type { HandoffEnvelope } from './handoff.ts'

const envelopeValue: HandoffEnvelope = {
  version: 1,
  envelopeId: '00000000-0000-4000-8000-000000000001',
  event: 'messages.upsert',
  receivedAt: 1_760_000_000_000,
  sessionId: 'synthetic-test-session',
  itemCount: 1,
  items: [{
    key: {
      id: 'm1',
      remoteJid: '111111111111@s.whatsapp.net',
      fromMe: false,
      participant: null,
      participantAlt: null,
      remoteJidAlt: null,
    },
    kind: 'text',
    text: 'hello',
    timestamp: 1_760_000_000,
  }],
}

function fetcher(
  respond: (request: Request) => Response | Promise<Response>,
): { fetcher: Fetcher; requests: Request[] } {
  const requests: Request[] = []
  return {
    requests,
    fetcher: {
      async fetch(input: string | Request, init?: RequestInit) {
        const request = new Request(input, init)
        requests.push(request)
        return respond(request)
      },
    } as unknown as Fetcher,
  }
}

test('no binding means receipt-only behavior', () => {
  assert.equal(createWorkClient(undefined), undefined)
})

test('posts the normalized envelope to the internal handoff path', async () => {
  const fake = fetcher(() => new Response(JSON.stringify({
    accepted: true,
    created: 1,
    duplicates: 0,
    skipped: 0,
    states: ['ready'],
  }), { status: 200 }))
  const client = createWorkClient(fake.fetcher)!
  const result = await client.handoff(envelopeValue)

  assert.deepEqual(result, { ok: true, status: 200, jobs: 1 })
  assert.equal(fake.requests.length, 1)
  const request = fake.requests[0]!
  assert.equal(new URL(request.url).pathname, '/v1/handoff')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.get('content-type'), 'application/json')
  assert.deepEqual(await request.json(), envelopeValue)
})

test('a non-2xx or unaccepted response is retryable', async () => {
  const failing = createWorkClient(fetcher(() => new Response(
    JSON.stringify({ accepted: false, code: 'internal' }),
    { status: 500 },
  )).fetcher)!
  assert.deepEqual(await failing.handoff(envelopeValue), {
    ok: false,
    status: 500,
    code: 'internal',
    jobs: 0,
  })

  const unaccepted = createWorkClient(fetcher(() => new Response(
    JSON.stringify({ accepted: false, code: 'invalid_shape' }),
    { status: 200 },
  )).fetcher)!
  assert.deepEqual(await unaccepted.handoff(envelopeValue), {
    ok: false,
    status: 200,
    code: 'invalid_shape',
    jobs: 0,
  })
})

test('a work_incomplete response asks for a delayed retry', async () => {
  const client = createWorkClient(fetcher(() => new Response(JSON.stringify({
    accepted: false,
    code: 'work_incomplete',
  }), { status: 200 })).fetcher)!
  assert.deepEqual(await client.handoff(envelopeValue), {
    ok: false,
    status: 200,
    code: 'work_incomplete',
    jobs: 0,
    retryAfterSeconds: 30,
  })
})

test('a malformed body is a handoff failure, not a silent ack', async () => {
  const client = createWorkClient(fetcher(() => new Response('html', { status: 200 })).fetcher)!
  assert.deepEqual(await client.handoff(envelopeValue), {
    ok: false,
    status: 200,
    jobs: 0,
  })
})

test('a network failure or abort is reported as unreachable', async () => {
  const client = createWorkClient(fetcher(() => {
    throw new Error('connection reset')
  }).fetcher)!
  assert.deepEqual(await client.handoff(envelopeValue), {
    ok: false,
    status: 0,
    code: 'work_unreachable',
    jobs: 0,
  })
})

test('only a fixed code from the work Worker may reach a log line', async () => {
  const client = createWorkClient(fetcher(() => new Response(JSON.stringify({
    accepted: false,
    code: 'x'.repeat(200),
  }), { status: 503 })).fetcher)!
  const result = await client.handoff(envelopeValue)
  assert.equal(result.code, undefined)

  const known = createWorkClient(fetcher(() => new Response(JSON.stringify({
    accepted: false,
    code: 'daily_cap',
  }), { status: 503 })).fetcher)!
  assert.equal((await known.handoff(envelopeValue)).code, 'daily_cap')
})

test('a Pi resource rejection preserves the reason and backs off for an hour', async () => {
  const client = createWorkClient(fetcher(() => Response.json({
    accepted: false, code: 'pi_resource_budget',
  }, { status: 429 })).fetcher)!
  assert.deepEqual(await client.handoff(envelopeValue), {
    ok: false, status: 429, code: 'pi_resource_budget', jobs: 0, retryAfterSeconds: 3600,
  })
})
