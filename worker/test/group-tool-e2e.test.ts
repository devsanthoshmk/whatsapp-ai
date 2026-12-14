import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createLink } from '../../bridge/src/link.ts'
import { utcDay } from '../src/config.ts'
import worker from '../src/index.ts'
import { readUsage } from '../src/repository.ts'
import type { WorkEnv } from '../src/types.ts'
import { handleWorkOperation } from '../queue-test/work-entrypoint.ts'
import type { WorkEntrypointEnv } from '../queue-test/work-entrypoint.ts'
import { sqliteDb } from './support.ts'

const SECRET = 'ab'.repeat(32)
const PARTICIPANT = '111111111111@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const SESSION = 'synthetic-session'
const KEY = 'wa-work-group-0000001'

interface GroupCreateBody {
  subject: string
  participants: string[]
  memberShareGroupHistoryMode?: string
}

type CallResult = { status: number; body: string | null }

/**
 * In-memory stand-in for the queue Worker's BridgeLink Durable Object and the bridge end of
 * the WebSocket. The real `createLink` still parses every frame, applies the allowlist and
 * mutation gate, validates the idempotency key and calls the mocked `groups.create`.
 */
class FakeSocket {
  peer: FakeSocket | null = null
  readonly sent: string[] = []
  closed = false
  readonly url: string
  readonly protocols?: string[]
  readonly #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>()

  constructor(url: string, protocols?: string[]) {
    this.url = url
    this.protocols = protocols
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener])
  }

  send(data: string) {
    this.sent.push(data)
    const peer = this.peer
    queueMicrotask(() => peer?.emit('message', { data }))
  }

  close() {
    if (this.closed) return
    this.closed = true
    queueMicrotask(() => {
      this.emit('close')
      this.peer?.emit('close')
    })
  }

  emit(type: string, event: { data?: unknown } = {}) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event)
  }
}

function fakeTransport() {
  const clients: FakeSocket[] = []
  class TestSocket extends FakeSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols)
      clients.push(this)
    }
  }
  const original = (globalThis as { WebSocket?: unknown }).WebSocket
  ;(globalThis as { WebSocket?: unknown }).WebSocket = TestSocket

  let server: FakeSocket | undefined
  let markReady: (() => void) | undefined
  const ready = new Promise<void>(resolve => { markReady = resolve })
  const pending = new Map<string, (result: CallResult) => void>()
  let calls = 0

  function attach() {
    const client = clients[0]
    if (!client) throw new Error('bridge socket missing')
    server = new FakeSocket('wss://queue.test/link')
    client.peer = server
    server.peer = client
    server.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      const frame = JSON.parse(event.data) as Record<string, unknown>
      if (frame.type === 'hello') {
        markReady?.()
        server?.send(JSON.stringify({ type: 'ready' }))
        return
      }
      if (frame.type !== 'response' || typeof frame.id !== 'string') return
      const resolve = pending.get(frame.id)
      if (!resolve) return
      pending.delete(frame.id)
      resolve({
        status: typeof frame.status === 'number' ? frame.status : 502,
        body: typeof frame.body === 'string' ? frame.body : null,
      })
    })
    client.emit('open')
  }

  async function call(input: unknown): Promise<Response> {
    await ready
    const id = 'call-' + String(++calls)
    const result = new Promise<CallResult>(resolve => pending.set(id, resolve))
    server!.send(JSON.stringify({ type: 'request', id, ...(input as object) }))
    const value = await result
    return new Response(value.body, {
      status: value.status,
      headers: { 'content-type': 'application/json' },
    })
  }

  return {
    attach,
    call,
    restore() {
      ;(globalThis as { WebSocket?: unknown }).WebSocket = original
    },
  }
}

function fakeBridgeApi(groupCreate: (body: GroupCreateBody) => Promise<unknown>) {
  const commands = new Map<string, { hash: string; body: string }>()
  const calls: { path: string; body: unknown; session: string | null; key?: string }[] = []
  return {
    calls,
    async request(
      path: string, init: { method: string; headers?: Record<string, string>; body?: string },
      session: string | null,
    ) {
      const key = init.headers?.['idempotency-key']
      const body: unknown = init.body === undefined ? null : JSON.parse(init.body)
      calls.push({ path, body, session, key })
      if (session !== SESSION) {
        return new Response('{"error":"session_changed"}', { status: 409 })
      }
      if (path !== '/v1/operations/groups.create') {
        return new Response('{"error":"operation_not_allowed"}', { status: 403 })
      }
      if (key === undefined) {
        return new Response('{"error":"idempotency_key_required"}', { status: 400 })
      }
      const hash = createHash('sha256')
        .update(JSON.stringify([session, path, body])).digest('hex')
      const existing = commands.get(key)
      if (existing) {
        return existing.hash === hash
          ? new Response(existing.body, { status: 200 })
          : new Response('{"error":"idempotency_conflict"}', { status: 409 })
      }
      const result = await groupCreate(body as GroupCreateBody)
      const text = JSON.stringify({ result })
      commands.set(key, { hash, body: text })
      return new Response(text, { status: 200 })
    },
  }
}

function toolRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://work.internal/v1/tools/groups.create', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-session-id': SESSION,
      'idempotency-key': KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function harness(options: {
  workGate?: boolean
  queueGate?: boolean
  bridgeGate?: boolean
  maxPerDay?: string
  groupCreate?: (body: GroupCreateBody) => Promise<unknown>
} = {}) {
  const { db } = sqliteDb()
  const creates: GroupCreateBody[] = []
  const api = fakeBridgeApi(async body => {
    creates.push(body)
    if (options.groupCreate) return options.groupCreate(body)
    return { id: GROUP, subject: body.subject, participants: body.participants }
  })
  const transport = fakeTransport()
  const link = createLink({
    url: new URL('wss://queue.test/link'),
    secret: SECRET,
    status: () => 'open',
    sessionId: () => SESSION,
    mutationsEnabled: options.bridgeGate !== false,
    request: api.request,
  })
  transport.attach()

  const queueEnv: WorkEntrypointEnv = {
    WEBHOOK_KEY: SECRET,
    RELAY_MUTATIONS_ENABLED: options.queueGate === false ? 'false' : 'true',
    BRIDGE_LINK: {
      getByName: () => ({
        fetch: (_input: string, init?: RequestInit) =>
          transport.call(JSON.parse(String(init?.body))),
      }),
    },
  }
  const env: WorkEnv = {
    DB: db,
    AI: {} as WorkEnv['AI'],
    RELAY: {
      fetch: (input, init) => handleWorkOperation(new Request(input, init), queueEnv),
    },
    RELAY_CALLER_KEY: SECRET,
    GROUP_TOOL_ENABLED: options.workGate === false ? 'false' : 'true',
    ...(options.maxPerDay === undefined
      ? {}
      : { MAX_GROUP_TOOLS_PER_DAY: options.maxPerDay }),
  }

  return {
    db,
    env,
    creates,
    api,
    stop() {
      link.stop()
      transport.restore()
    },
  }
}

const validBody: GroupCreateBody = {
  subject: 'Synthetic group',
  participants: [PARTICIPANT],
}

test('the real worker route reaches the bridge groups.create through the private relay', async t => {
  const h = harness()
  t.after(() => h.stop())

  const response = await worker.fetch(toolRequest(validBody) as never, h.env)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, groupJid: GROUP })
  assert.deepEqual(h.creates, [validBody])
  assert.equal(h.api.calls.length, 1)
  assert.equal(h.api.calls[0]?.session, SESSION)
  assert.equal(h.api.calls[0]?.key, KEY)
  assert.deepEqual(h.api.calls[0]?.body, validBody)

  const usage = await readUsage(h.db, utcDay(Date.now()))
  assert.equal(usage?.group_tools, 1)
})

test('the work gate, queue gate and bridge gate each stop before a group is created', async t => {
  const work = harness({ workGate: false })
  t.after(() => work.stop())
  const disabled = await worker.fetch(toolRequest(validBody) as never, work.env)
  assert.equal(disabled.status, 403)
  assert.deepEqual(await disabled.json(), { ok: false, code: 'tools_disabled' })
  assert.equal(work.creates.length, 0)

  const queue = harness({ queueGate: false })
  t.after(() => queue.stop())
  const queueClosed = await worker.fetch(toolRequest(validBody) as never, queue.env)
  assert.equal(queueClosed.status, 403)
  assert.deepEqual(await queueClosed.json(), { ok: false, code: 'mutations_disabled' })
  assert.equal(queue.creates.length, 0)
  assert.equal(queue.api.calls.length, 0)

  const bridge = harness({ bridgeGate: false })
  t.after(() => bridge.stop())
  const bridgeClosed = await worker.fetch(toolRequest(validBody) as never, bridge.env)
  assert.equal(bridgeClosed.status, 403)
  assert.deepEqual(await bridgeClosed.json(), { ok: false, code: 'mutations_disabled' })
  assert.equal(bridge.creates.length, 0)
  assert.equal(bridge.api.calls.length, 0)
})

test('the same key replays one create and a changed body conflicts', async t => {
  const h = harness()
  t.after(() => h.stop())

  const first = await worker.fetch(toolRequest(validBody) as never, h.env)
  assert.equal(first.status, 200)
  const replay = await worker.fetch(toolRequest(validBody) as never, h.env)
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json(), { ok: true, groupJid: GROUP })
  assert.equal(h.creates.length, 1)

  const conflict = await worker.fetch(toolRequest({
    ...validBody, subject: 'A different group',
  }) as never, h.env)
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { ok: false, code: 'idempotency_conflict' })
  assert.equal(h.creates.length, 1)
})

test('widened input stops at the worker and a spent daily cap stops before the relay', async t => {
  const h = harness({ maxPerDay: '1' })
  t.after(() => h.stop())

  const widened = await worker.fetch(toolRequest({
    ...validBody, jid: GROUP,
  }) as never, h.env)
  assert.equal(widened.status, 400)
  assert.deepEqual(await widened.json(), { ok: false, code: 'invalid_input' })
  assert.equal(h.creates.length, 0)

  const first = await worker.fetch(toolRequest(validBody) as never, h.env)
  assert.equal(first.status, 200)
  const capped = await worker.fetch(
    toolRequest(validBody, { 'idempotency-key': 'wa-work-group-0000002' }) as never, h.env,
  )
  assert.equal(capped.status, 429)
  assert.deepEqual(await capped.json(), { ok: false, code: 'daily_group_tool_cap' })
  assert.equal(h.creates.length, 1)
})
