import type { IncomingHttpHeaders } from 'node:http'
import { makeEventBuffer } from '@whiskeysockets/baileys'
import type { WASocket } from '@whiskeysockets/baileys'
import assert from 'node:assert/strict'
import pino from 'pino'
import { Readable } from 'node:stream'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createApi } from '../src/api.js'
import { bindEvents } from '../src/events.js'
import type { EventName } from '../src/events.js'
import { openStore } from '../src/store.js'
import { createWebhook } from '../src/webhook.js'

const secret = Buffer.alloc(32, 5)
const token = 'test-token'
const jid = '123456789@lid'
const key = { remoteJid: jid, id: 'TEST123', fromMe: true }

test('API rejects unauthorized and invalid input, and survives restart without repeating a send', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'state.sqlite')
  let store = openStore(path, secret)
  let sent = 0
  let connected = false
  const makeApi = () => createApi({
    token,
    store,
    socket: () => ({ async sendMessage(_jid: string, _content: unknown, options: { messageId: string }) {
      assert.match(options.messageId, /^3EB0CA55A157[A-F0-9]{28}$/)
      sent++; return { key, message: { conversation: 'test' } } } }) as unknown as WASocket,
    status: () => connected ? 'open' : 'close',
  })
  const headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    'idempotency-key': 'request-123456789',
  }
  const post = (app: ReturnType<typeof createApi>, data: unknown, requestHeaders = headers) => app.request('/v1/operations/messages.text', {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(data),
  })
  let app = makeApi()
  assert.equal((await app.request('/v1/status')).status, 401)
  assert.equal((await post(app, { jid, text: 'test', image: { url: '/etc/passwd' } })).status, 400)
  assert.equal((await post(app, { jid, text: 'x'.repeat(400000) })).status, 413)
  assert.equal((await post(app, { jid, text: 'test' })).status, 503)
  connected = true
  const missing = { jid, text: 'test', quote: { ...key, id: 'UNKNOWN' } }
  assert.deepEqual(await (await post(app, missing)).json(), { error: 'message_not_cached' })
  assert.deepEqual(await (await post(app, { jid, text: 'test' })).json(), { result: { key } })
  store.close()
  store = openStore(path, secret)
  t.after(() => store.close())
  app = makeApi()
  connected = false
  assert.equal((await post(app, { jid, text: 'test' })).status, 200)
  assert.equal((await post(app, { jid, text: 'changed' })).status, 409)
  assert.equal(sent, 1)
  assert.deepEqual(await store.getMessage(key), { conversation: 'test' })
  assert.equal(await store.getMessage({ ...key, fromMe: false }), undefined)
  assert.deepEqual(await store.getMessage({
    ...key, remoteJid: '123456789:2@lid', participant: '987654321@lid',
  }), { conversation: 'test' })
  assert.equal(readFileSync(path).includes(Buffer.from('conversation')), false)
})

test('Signal keys round-trip encrypted and ambiguous commands remain reserved after restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'state.sqlite')
  const store = openStore(path, secret)
  const value = Buffer.from('private key contents')
  await store.auth.keys.set({ 'sender-key': { test: value } })
  store.saveCreds()
  store.reserve('ambiguous-command', 'hash')
  store.close()
  assert.equal(readFileSync(path).includes(value), false)
  const reopened = openStore(path, secret)
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.auth.keys.get('sender-key', ['test']), { test: value })
  assert.deepEqual(reopened.reserve('ambiguous-command', 'hash'), { state: 'unknown' })
  await reopened.auth.keys.set({ 'sender-key': { test: null } })
  assert.equal((await reopened.auth.keys.get('sender-key', ['test'])).test, undefined)
})

test('HTTP webhook signs one attempt and applies no retry or backlog', async t => {
  const requests: { headers: IncomingHttpHeaders; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    requests.push({ headers: req.headers, body })
    res.writeHead(503).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const publisher = createWebhook(new URL('http://127.0.0.1:' + address.port), 'webhook-key')
  t.after(async () => { await publisher.stop(); server.close() })
  for (let i = 0; i < 9; i++) publisher.publish('messages.upsert', { type: 'notify', messages: [] })
  assert.deepEqual(publisher.status(), { inFlight: 8, accepted: 0, failed: 0, dropped: 1 })
  for (let i = 0; i < 100 && publisher.status().inFlight; i++) await delay(10)
  publisher.publish('messages.upsert', 'x'.repeat(120 * 1024))
  assert.deepEqual(publisher.status(), { inFlight: 0, accepted: 0, failed: 8, dropped: 2 })
  assert.equal(requests.length, 8)
  const verifier = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode('webhook-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  )
  for (const { headers, body } of requests) {
    const id = JSON.parse(body).id
    assert.equal(headers['x-bridge-event-id'], id)
    const timestamp = headers['x-bridge-timestamp']
    assert.ok(typeof timestamp === 'string')
    const signature = headers['x-bridge-signature']
    assert.ok(typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature))
    assert.ok(await crypto.subtle.verify('HMAC', verifier, Buffer.from(signature, 'hex'),
      new TextEncoder().encode('v1.' + timestamp + '.' + id + '.' + body)))
  }
})

test('subscription changes are authenticated, durable, and redact session events', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'state.sqlite')
  const store = openStore(path, secret)
  const ev = makeEventBuffer(pino({ level: 'silent' }))
  const socket = { ev } as unknown as WASocket
  const events = new Set<EventName>()
  const allowed = new Set<EventName>(['creds.update', 'connection.update', 'messages.reaction'])
  const app = createApi({
    token, store, socket: () => socket, status: () => 'open',
    subscriptions: { configured: true, allowed, events },
  })
  const deliveries: { event: string; data: unknown }[] = []
  bindEvents(socket, store, events, (event, data) => deliveries.push({ event, data }), reason => assert.fail(reason))
  const headers = { authorization: 'Bearer ' + token }
  const pathFor = (event: string) => '/v1/subscriptions/' + event
  assert.equal((await app.request('/v1/subscriptions')).status, 401)
  const catalog = await (await app.request('/v1/subscriptions', { headers })).json()
  assert.ok(catalog.available.some((entry: { event: string }) => entry.event === 'messages.delete'))
  assert.equal((await app.request(pathFor('invalid'), { method: 'PUT', headers })).status, 404)
  assert.equal((await app.request(pathFor('messages.delete'), { method: 'PUT', headers })).status, 403)

  for (const event of allowed) {
    assert.deepEqual(await (await app.request(pathFor(event), { method: 'PUT', headers })).json(),
      { event, subscribed: true })
  }
  ev.emit('creds.update', { advSecretKey: 'secret' })
  ev.emit('connection.update', { connection: 'connecting', qr: 'private pairing code' })
  ev.emit('messages.reaction', [{ key, reaction: { key, text: '' } }])
  for (const expected of [
    { event: 'creds.update', data: { updated: true } },
    { event: 'connection.update', data: { connection: 'connecting' } },
    { event: 'messages.reaction', data: [{ key, reaction: { key, text: '' } }] },
  ]) {
    assert.deepEqual(JSON.parse(JSON.stringify(deliveries.shift())), expected)
  }

  const unsubscribe = { method: 'DELETE', headers }
  assert.equal((await app.request(pathFor('creds.update'), unsubscribe)).status, 200)
  assert.equal((await app.request(pathFor('creds.update'), unsubscribe)).status, 200)
  ev.emit('creds.update', { advSecretKey: 'secret' })
  assert.equal(deliveries.length, 0)
  store.close()
  const reopened = openStore(path, secret)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.getSubscriptions(), ['connection.update', 'messages.reaction'])
})

test('media downloads use cached messages, return complete payloads and abort oversized streams', async t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  let receivedSignal: AbortSignal | null | undefined
  let output = Buffer.from('example')
  const app = createApi({
    token, store, status: () => 'open',
    socket: () => ({
      async downloadMediaMessage(message: Parameters<WASocket['downloadMediaMessage']>[0],
        type: string, { options }: Parameters<WASocket['downloadMediaMessage']>[2]) {
        assert.equal(type, 'stream')
        assert.deepEqual(message.key, key)
        receivedSignal = options?.signal
        return Readable.from([output])
      },
    }) as unknown as WASocket,
  })
  const get = () => app.request('/v1/operations/messages.media-download', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  })
  assert.equal((await get()).status, 404)
  store.remember({ key, message: { imageMessage: { url: 'https://mmg.whatsapp.net/sample' } } })
  assert.deepEqual(await (await get()).json(), { result: { bytes: 7, base64: 'ZXhhbXBsZQ==' } })
  output = Buffer.alloc(200 * 1024)
  assert.equal((await get()).status, 413)
  assert.ok(receivedSignal?.aborted)
})

test('discovery produces JSON schemas for the entire operation registry', async t => {
  const { operations, isOperationName } = await import('../src/operations.js')
  const enabled = new Set(Object.keys(operations).filter(isOperationName))
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  const app = createApi({ token, store, socket: () => undefined, status: () => 'close' })
  const response = await app.request('/v1/operations', { headers: { authorization: 'Bearer ' + token } })
  assert.equal(response.status, 200)
  const catalog = await response.json()
  assert.deepEqual(Object.keys(catalog), [...enabled])
  assert.equal(catalog['messages.media-download'].mutation, false)
  assert.equal(catalog['account.picture-update'].input.additionalProperties, false)
})

test('the authenticated pairing API validates phone inputs and rejects requests while connected', async t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  let state = 'operator_required'
  let created = 0
  const app = createApi({
    token, store, socket: () => undefined, status: () => state,
    pairing: {
      begin(input) {
        created++
        state = 'pairing'
        return { id: 'attempt', expiresAt: 1000, method: input.method, state: 'starting' }
      },
      get(id) {
        if (created && id === 'attempt') {
          return { id, expiresAt: 1000, method: 'code', state: 'waiting', code: 'ABC123YZ' }
        }
      },
      cancel: () => true,
    },
  })
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const start = (body: unknown, auth = headers) =>
    app.request('/v1/pairing', { method: 'POST', headers: auth, body: JSON.stringify(body) })
  assert.equal((await start({ method: 'qr' }, { ...headers, authorization: '' })).status, 401)
  assert.equal((await start({ method: 'code', phone: '+15551234567' })).status, 400)
  state = 'open'
  assert.equal((await start({ method: 'qr' })).status, 409)
  state = 'operator_required'
  assert.equal((await start({ method: 'code', phone: '15551234567' })).status, 202)
  assert.equal((await start({ method: 'qr' })).status, 409)
  assert.equal(created, 1)
  assert.equal((await app.request('/v1/pairing/attempt')).status, 401)
  const response = await app.request('/v1/pairing/attempt', { headers })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json()).code, 'ABC123YZ')
  assert.equal((await app.request('/v1/pairing/attempt', { method: 'DELETE', headers })).status, 204)
})

test('auth reset preserves subscriptions but removes the previous account cache and guards stale actions', async t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  store.saveSubscriptions(['call'])
  store.remember({ key, message: { conversation: 'old account' } })
  await store.auth.keys.set({ 'sender-key': { test: Buffer.from('old account') } })
  store.resetAuth()
  assert.ok(store.sessionId())
  assert.deepEqual(store.getSubscriptions(), ['call'])
  assert.equal(await store.getMessage(key), undefined)
  assert.equal((await store.auth.keys.get('sender-key', ['test'])).test, undefined)
  const app = createApi({ token, store, socket: () => undefined, status: () => 'open' })
  const response = await app.request('/v1/operations/groups.list', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-bridge-session-id': 'legacy',
    },
    body: '{}',
  })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'session_changed' })
})


test('relink requires a session header and discards late results from the previous session', async t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  let start!: () => void
  let finish!: (value: object) => void
  const started = new Promise<void>(resolve => { start = resolve })
  const pending = new Promise<object>(resolve => { finish = resolve })
  const socket = { async sendMessage() { start(); return pending } } as unknown as WASocket
  const app = createApi({ token, store, socket: () => socket, status: () => 'open' })
  const post = (session?: string) => app.request('/v1/operations/messages.text', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
      'idempotency-key': 'during-relink-12345',
      ...(session ? { 'x-bridge-session-id': session } : {}),
    },
    body: JSON.stringify({ jid, text: 'old account' }),
  })
  const response = post('legacy')
  await started
  store.resetAuth()
  finish({ key, message: { conversation: 'old account' } })
  assert.equal((await response).status, 409)
  assert.equal(await store.getMessage(key), undefined)
  assert.equal((await post()).status, 428)
  assert.equal((await post('legacy')).status, 409)
  assert.equal((await post(store.sessionId())).status, 409)
})
