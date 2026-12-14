import assert from 'node:assert/strict'
import { test } from 'node:test'
import { utcDay } from '../src/config.ts'
import worker from '../src/index.ts'
import { readUsage } from '../src/repository.ts'
import type { ServiceFetcher, WorkEnv } from '../src/types.ts'
import { sqliteDb } from './support.ts'

const KEY = 'a'.repeat(64)
const PARTICIPANT = '111111111111@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const SESSION = 'session-1'
const IDEMPOTENCY = 'wa-work-group-0000001'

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

function env(overrides: Partial<WorkEnv> = {}): WorkEnv {
  return {
    DB: sqliteDb().db,
    AI: {} as WorkEnv['AI'],
    ...overrides,
  }
}

function request(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request('https://work.internal/v1/tools/groups.create', {
    method,
    headers: {
      'content-type': 'application/json',
      'x-bridge-session-id': SESSION,
      'idempotency-key': IDEMPOTENCY,
      ...headers,
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
}

async function call(input: Request, target: WorkEnv): Promise<Response> {
  return worker.fetch(input as never, target)
}

const validBody = { subject: 'Synthetic group', participants: [PARTICIPANT] }

test('the group tool is off by default and never reaches the relay', async () => {
  const relay = fetcher(() => new Response('{}'))
  const response = await call(request(validBody), env({ RELAY: relay, RELAY_CALLER_KEY: KEY }))
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { ok: false, code: 'tools_disabled' })
  assert.equal(relay.requests.length, 0)
})

test('rejects the wrong method, a missing session and a malformed idempotency key', async () => {
  const target = env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: fetcher(() => new Response('{}')),
    RELAY_CALLER_KEY: KEY,
  })
  const wrongMethod = await call(request(validBody, {}, 'GET'), target)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')

  const noSession = await call(request(validBody, { 'x-bridge-session-id': '' }), target)
  assert.equal(noSession.status, 428)
  assert.deepEqual(await noSession.json(), { ok: false, code: 'session_required' })

  const longSession = await call(request(validBody, { 'x-bridge-session-id': 's'.repeat(129) }), target)
  assert.equal(longSession.status, 400)

  const badKey = await call(request(validBody, { 'idempotency-key': 'short' }), target)
  assert.equal(badKey.status, 400)
  assert.deepEqual(await badKey.json(), { ok: false, code: 'idempotency_key_required' })
})

test('requires a JSON body and charges a hard daily tool cap before the relay', async () => {
  const { db } = sqliteDb()
  let calls = 0
  const relay = fetcher(() => {
    calls += 1
    return new Response(JSON.stringify({ result: { id: GROUP } }), { status: 200 })
  })
  const target = env({
    DB: db,
    GROUP_TOOL_ENABLED: 'true',
    RELAY: relay,
    RELAY_CALLER_KEY: KEY,
    MAX_GROUP_TOOLS_PER_DAY: '1',
  })

  const notJson = await call(request(validBody, { 'content-type': 'text/plain' }), target)
  assert.equal(notJson.status, 415)
  assert.deepEqual(await notJson.json(), { ok: false, code: 'json_required' })
  assert.equal(calls, 0)

  const first = await call(request(validBody), target)
  assert.equal(first.status, 200)
  assert.equal(calls, 1)

  const second = await call(
    request(validBody, { 'idempotency-key': 'wa-work-group-0000002' }), target,
  )
  assert.equal(second.status, 429)
  assert.deepEqual(await second.json(), { ok: false, code: 'daily_group_tool_cap' })
  assert.equal(calls, 1)

  const usage = await readUsage(db, utcDay(Date.now()))
  assert.equal(usage?.group_tools, 1)
  assert.equal(usage?.d1_writes_est, 1)
})

test('a missing tool-usage schema fails closed without a relay call', async () => {
  const relay = fetcher(() => new Response('{}'))
  const response = await call(request(validBody), env({
    DB: {
      prepare() {
        throw new Error('no such table')
      },
    } as unknown as WorkEnv['DB'],
    GROUP_TOOL_ENABLED: 'true',
    RELAY: relay,
    RELAY_CALLER_KEY: KEY,
  }))
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), {
    ok: false, code: 'schema_missing', retryable: true,
  })
  assert.equal(relay.requests.length, 0)
})

test('rejects widened or malformed bodies before the relay', async () => {
  const relay = fetcher(() => new Response('{}'))
  const target = env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: relay,
    RELAY_CALLER_KEY: KEY,
  })
  for (const body of [
    { subject: 's', participants: [], extra: true },
    { subject: 's', participants: ['status@broadcast'] },
    { subject: 's', participants: [GROUP] },
    { subject: '', participants: [PARTICIPANT] },
    { subject: 's', participants: [PARTICIPANT], jid: GROUP },
  ]) {
    const response = await call(request(body), target)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.deepEqual(await response.json(), { ok: false, code: 'invalid_input' })
  }
  const oversized = await call(request({
    subject: 's', participants: [PARTICIPANT], padding: 'x'.repeat(20_000),
  }), target)
  assert.equal(oversized.status, 413)
  assert.equal(relay.requests.length, 0)
})

test('a missing relay key or a trailing unconfigured relay fails closed', async () => {
  const noKey = await call(request(validBody), env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: fetcher(() => new Response('{}')),
  }))
  assert.equal(noKey.status, 503)
  assert.deepEqual(await noKey.json(), { ok: false, code: 'relay_unconfigured' })
})

test('creates through the private queue mutation route and returns only the group JID', async () => {
  const relay = fetcher(() => new Response(JSON.stringify({
    result: { id: GROUP, subject: 'Synthetic group', participants: [] },
  }), { status: 200 }))
  const response = await call(request(validBody), env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: relay,
    RELAY_CALLER_KEY: KEY,
  }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, groupJid: GROUP })
  assert.equal(response.headers.get('cache-control'), 'no-store')

  const upstream = relay.requests[0]!
  assert.equal(new URL(upstream.url).pathname, '/work/v1/operations/groups.create')
  assert.equal(upstream.headers.get('x-bridge-session-id'), SESSION)
  assert.equal(upstream.headers.get('idempotency-key'), IDEMPOTENCY)
  assert.deepEqual(await upstream.json(), validBody)
})

test('a closed queue gate, a stale session and a transient relay failure are surfaced', async () => {
  const target = (response: Response | Promise<Response>) => env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: fetcher(() => response),
    RELAY_CALLER_KEY: KEY,
  })

  const closed = await call(request(validBody), target(
    new Response('{"error":"mutations_disabled"}', { status: 403 }),
  ))
  assert.equal(closed.status, 403)
  assert.deepEqual(await closed.json(), { ok: false, code: 'mutations_disabled' })

  const stale = await call(request(validBody), target(
    new Response('{"error":"session_changed"}', { status: 409 }),
  ))
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { ok: false, code: 'session_changed' })

  const transient = await call(request(validBody), target(
    new Response('{"error":"whatsapp_unavailable"}', { status: 503 }),
  ))
  assert.equal(transient.status, 503)
  assert.deepEqual(await transient.json(), {
    ok: false, code: 'whatsapp_unavailable', retryable: true,
  })

  const unreachable = await call(request(validBody), env({
    GROUP_TOOL_ENABLED: 'true',
    RELAY: fetcher(() => { throw new Error('closed') }),
    RELAY_CALLER_KEY: KEY,
  }))
  assert.equal(unreachable.status, 503)
  assert.deepEqual(await unreachable.json(), {
    ok: false, code: 'relay_unreachable', retryable: true,
  })
})

test('the health route reports the group tool gate explicitly', async () => {
  const db = {
    prepare: () => ({ all: async () => ({ results: [] }) }),
  } as unknown as WorkEnv['DB']
  const response = await call(
    new Request('https://work.internal/health'), env({ DB: db, GROUP_TOOL_ENABLED: 'true' }),
  )
  assert.equal(response.status, 200)
  const body = await response.json() as Record<string, unknown>
  assert.equal(body.ok, true)
  assert.equal(body.groupToolEnabled, true)
  assert.equal(body.groupToolsPerDay, 50)
  assert.equal(body.replyEnabled, false)
})
