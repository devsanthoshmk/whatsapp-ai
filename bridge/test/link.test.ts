import { createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLink, linkToken, relayOperations, relayRequestAllowed } from '../src/link.js'

const secret = 'ab'.repeat(32)

test('link token is an HMAC of the labelled purpose and the allowlist is read-only', () => {
  assert.equal(linkToken(secret, 'hello'), createHmac('sha256', secret).update('v1.hello').digest('hex'))
  assert.equal(linkToken(secret, 'caller'), createHmac('sha256', secret).update('v1.caller').digest('hex'))
  assert.equal(relayRequestAllowed('GET', '/v1/status'), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/account.privacy'), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.list'), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.text'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.text', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.react'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.react', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.create'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.create', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.participants', true), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.subject', true), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/messages.text', true), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/groups.create', true), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.media-download'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/pairing'), false)
  assert.equal(relayRequestAllowed('PUT', '/v1/subscriptions/messages.upsert'), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/account.privacy'), false)
  assert.ok(relayOperations.size > 0)
})

test('link sends a hello, reports ready, serves an allowed request and rejects the rest', async t => {
  const original = (globalThis as { WebSocket?: unknown }).WebSocket
  const sockets: FakeSocket[] = []
  class FakeSocket {
    static instances = sockets
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
    sent: string[] = []
    closed = false
    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    send(data: string) {
      this.sent.push(data)
    }
    close() {
      this.closed = true
    }
    emit(type: string, event: unknown = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  t.after(() => {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = original
  })

  const calls: { path: string; method: string; body?: string; session: string | null }[] = []
  const link = createLink({
    url: new URL('ws://127.0.0.1:1/link'),
    secret,
    status: () => 'operator_required',
    sessionId: () => undefined,
    request: async (path, init, session) => {
      calls.push({ path, method: init.method, body: init.body, session })
      return new Response(JSON.stringify({ state: 'operator_required' }), { status: 200 })
    },
  })
  t.after(() => link.stop())

  assert.deepEqual(link.status(), { connected: false, lastError: null })
  const socket = sockets[0]
  socket.emit('open')
  assert.deepEqual(socket.protocols, ['v1.hello.' + linkToken(secret, 'hello')])
  const hello = JSON.parse(socket.sent[0])
  assert.equal(hello.type, 'hello')
  assert.equal(hello.token, linkToken(secret, 'hello'))
  assert.equal(hello.state, 'operator_required')

  socket.emit('message', { data: JSON.stringify({ type: 'ready' }) })
  assert.deepEqual(link.status(), { connected: true, lastError: null })

  socket.emit('message', { data: JSON.stringify({ type: 'request', id: 'one', method: 'POST', path: '/v1/operations/account.privacy', body: '{}', sessionId: 'session-1' }) })
  await new Promise(resolve => setImmediate(resolve))
  const allowed = JSON.parse(socket.sent.at(-1) ?? '{}')
  assert.deepEqual(allowed, { type: 'response', id: 'one', status: 200, body: '{"state":"operator_required"}' })
  assert.deepEqual(calls[0], { path: '/v1/operations/account.privacy', method: 'POST', body: '{}', session: 'session-1' })

  socket.emit('message', { data: JSON.stringify({ type: 'request', id: 'two', method: 'POST', path: '/v1/operations/messages.text', body: '{}' }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(socket.sent.at(-1) ?? '{}'), {
    type: 'response', id: 'two', status: 403, body: '{"error":"mutations_disabled"}',
  })

  socket.emit('message', { data: JSON.stringify({ type: 'request', id: 'three', method: 'POST', path: '/v1/operations/groups.participants', body: '{}' }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(socket.sent.at(-1) ?? '{}'), {
    type: 'response', id: 'three', status: 403, body: '{"error":"operation_not_allowed"}',
  })

  socket.emit('close', {})
  assert.deepEqual(link.status(), { connected: false, lastError: 'socket_closed' })
})

test('link retries after a socket error even when no close event arrives', async t => {
  const original = (globalThis as { WebSocket?: unknown }).WebSocket
  const sockets: FakeSocket[] = []
  class FakeSocket {
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
    sent: string[] = []
    closed = false
    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    send(data: string) {
      this.sent.push(data)
    }
    close() {
      this.closed = true
    }
    emit(type: string, event: unknown = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  t.after(() => {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = original
  })

  const link = createLink({
    url: new URL('ws://127.0.0.1:1/link'),
    secret,
    status: () => 'operator_required',
    sessionId: () => undefined,
    request: async () => new Response('{}', { status: 200 }),
  })
  t.after(() => link.stop())

  const first = sockets[0]
  first.emit('open')
  first.emit('error')
  assert.equal(first.closed, true)
  assert.deepEqual(link.status(), { connected: false, lastError: 'socket_error' })
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(sockets.length, 2)
})

test('link retries when a response send throws', async t => {
  const original = (globalThis as { WebSocket?: unknown }).WebSocket
  const sockets: FakeSocket[] = []
  class FakeSocket {
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
    sent: string[] = []
    closed = false
    failSend = false
    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    send(data: string) {
      if (this.failSend) throw new Error('send failed')
      this.sent.push(data)
    }
    close() {
      this.closed = true
    }
    emit(type: string, event: unknown = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  t.after(() => {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = original
  })

  const link = createLink({
    url: new URL('ws://127.0.0.1:1/link'),
    secret,
    status: () => 'open',
    sessionId: () => undefined,
    request: async () => new Response('{}', { status: 200 }),
  })
  t.after(() => link.stop())

  const first = sockets[0]
  first.emit('open')
  first.emit('message', { data: JSON.stringify({ type: 'ready' }) })
  assert.deepEqual(link.status(), { connected: true, lastError: null })
  first.failSend = true
  first.emit('message', {
    data: JSON.stringify({
      type: 'request', id: 'one', method: 'POST',
      path: '/v1/operations/account.privacy', body: '{}', sessionId: 'session-1',
    }),
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(first.closed, true)
  assert.deepEqual(link.status(), { connected: false, lastError: 'send_failed' })
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(sockets.length, 2)
})

test('a mutation requires and forwards the idempotency key to the bridge API', async t => {
  const original = (globalThis as { WebSocket?: unknown }).WebSocket
  const sockets: FakeSocket[] = []
  class FakeSocket {
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
    sent: string[] = []
    constructor(readonly url: string, readonly protocols?: string[]) {
      sockets.push(this)
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    send(data: string) {
      this.sent.push(data)
    }
    close() {}
    emit(type: string, event: unknown = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  t.after(() => {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = original
  })

  const calls: { path: string; headers?: Record<string, string> }[] = []
  const link = createLink({
    url: new URL('ws://127.0.0.1:1/link'),
    secret,
    status: () => 'open',
    sessionId: () => 'session-1',
    mutationsEnabled: true,
    request: async (path, init) => {
      calls.push({ path, headers: init.headers })
      return new Response('{"result":null}', { status: 200 })
    },
  })
  t.after(() => link.stop())

  const socket = sockets[0]
  socket.emit('open')
  socket.emit('message', { data: JSON.stringify({ type: 'ready' }) })

  socket.emit('message', {
    data: JSON.stringify({
      type: 'request', id: 'one', method: 'POST',
      path: '/v1/operations/messages.text', body: '{"jid":"j","text":"t"}',
      sessionId: 'session-1',
    }),
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(socket.sent.at(-1) ?? '{}'), {
    type: 'response', id: 'one', status: 400,
    body: '{"error":"idempotency_key_required"}',
  })
  assert.equal(calls.length, 0)

  const key = 'wa-work-0000000000000001'
  for (const [id, operation, body] of [
    ['two', 'messages.text', '{"jid":"j","text":"t"}'],
    ['three', 'groups.create', '{"subject":"s","participants":["1@s.whatsapp.net"]}'],
  ] as const) {
    socket.emit('message', {
      data: JSON.stringify({
        type: 'request', id, method: 'POST',
        path: '/v1/operations/' + operation, body,
        sessionId: 'session-1', idempotencyKey: key,
      }),
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(JSON.parse(socket.sent.at(-1) ?? '{}'), {
      type: 'response', id, status: 200, body: '{"result":null}',
    })
  }
  assert.deepEqual(calls, [
    {
      path: '/v1/operations/messages.text',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
    },
    {
      path: '/v1/operations/groups.create',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
    },
  ])
  link.stop()
})
