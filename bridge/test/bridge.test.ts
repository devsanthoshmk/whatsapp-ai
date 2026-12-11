import type { IncomingHttpHeaders } from 'node:http'
import type { WASocket } from '@whiskeysockets/baileys'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createApi } from '../src/api.js'
import { openStore } from '../src/store.js'
import { deliverEvents, signature } from '../src/webhook.js'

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
    enabled: new Set(['messages.text']),
    store,
    socket: { async sendMessage() { sent++; return { key, message: { conversation: 'test' } } } } as unknown as WASocket,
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
  assert.equal((await app.request('/v1/operations', { headers })).status, 200)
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

test('HTTP webhook retries with the same ID and signed body and removes acknowledged events', async t => {
  const store = openStore(':memory:', secret)
  const controller = new AbortController()
  const requests: { headers: IncomingHttpHeaders; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    requests.push({ headers: req.headers, body })
    res.writeHead(requests.length === 1 ? 503 : 204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  store.enqueue('messages.upsert', { type: 'notify', messages: [] })
  const worker = deliverEvents(store, url, 'webhook-key', controller.signal, fetch, true).catch(error => {
    if (error.name !== 'AbortError') throw error
  })
  t.after(async () => {
    controller.abort()
    await worker
    server.close()
    store.close()
  })
  for (let attempt = 0; attempt < 60 && store.pending(); attempt++) await delay(100)
  assert.equal(store.pending(), 0)
  assert.equal(requests.length, 2)
  const id = JSON.parse(requests[0].body).id
  for (const { headers, body } of requests) {
    assert.equal(headers['x-bridge-event-id'], id)
    assert.equal(body, requests[0].body)
    const timestamp = headers['x-bridge-timestamp']
    assert.ok(typeof timestamp === 'string')
    assert.equal(headers['x-bridge-signature'], signature('webhook-key', timestamp, id, body))
  }
})
