import { randomUUID } from 'node:crypto'
import { createServer, Server } from 'node:http'
import type { CacheStore, GroupMetadata, SignalKeyStore } from '@whiskeysockets/baileys'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import makeWASocket, { defaultReconnectPolicy, DisconnectReason, makeCacheableSignalKeyStore, proto } from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import type { PairingInput, PairingStatus } from './api.js'
import { createApi } from './api.js'
import { bindEvents, isEventName } from './events.js'
import { createLink } from './link.js'
import { createMetadataCache } from './metadata.js'
import { openStore } from './store.js'
import { createWebhook } from './webhook.js'

function secret(name: string) {
  const path = process.env[name + '_FILE']
  const value = path ? readFileSync(path, 'utf8').trim() : process.env[name]
  if (!value || !/^[a-f0-9]{64}$/.test(value)) throw new Error(name + ' requires 32 random bytes in lowercase hex')
  return value
}

function allowlist<T extends string>(name: string, allowed: (value: string) => value is T) {
  const items = new Set((process.env[name] ?? '').split(',').map(value => value.trim()).filter(Boolean))
  const result = new Set<T>()
  for (const item of items) {
    if (!allowed(item)) throw new Error('Invalid ' + name + ' entry')
    result.add(item)
  }
  return result
}

function boundedCache<T>(max: number, ttl: number) {
  const entries = new Map<string, { value: T; expires: number }>()
  return {
    get(key: string) {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (entry.expires > Date.now()) return entry.value
      entries.delete(key)
    },
    set(key: string, value: T) {
      entries.delete(key)
      const oldest = entries.keys().next().value
      if (entries.size >= max && oldest !== undefined) entries.delete(oldest)
      entries.set(key, { value, expires: Date.now() + ttl })
    },
    del: (key: string) => entries.delete(key),
    flushAll: () => entries.clear(),
  }
}

function protocolCache(max: number, ttl: number): CacheStore {
  const cache = boundedCache<unknown>(max, ttl)
  return { ...cache, get: <T>(key: string) => cache.get(key) as T | undefined }
}

for (const variable of ['BRIDGE_OPERATIONS', 'BRIDGE_DRAIN_ONLY']) {
  if (process.env[variable] !== undefined) {
    throw new Error('Remove obsolete ' + variable + ' from bridge configuration. See docs/bridge.md.')
  }
}

const pair = process.argv.includes('--pair')
if (pair && !process.stdout.isTTY) throw new Error('Pairing requires a private terminal')
const token = pair ? undefined : secret('BRIDGE_TOKEN')
const storageKey = secret('STATE_KEY')
const initialEvents = allowlist('BRIDGE_EVENTS', isEventName)
const webhookUrl = process.env.WEBHOOK_URL
const url = !pair && webhookUrl ? new URL(webhookUrl) : undefined
const allowedEvents = allowlist('BRIDGE_ALLOWED_EVENTS', isEventName)
if (url && (url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')))) {
  throw new Error('Webhook requires HTTPS or the local test receiver')
}
const needsWebhookKey = Boolean(url || (!pair && process.env.LINK_URL))
const webhookSecret = needsWebhookKey ? secret('WEBHOOK_KEY') : undefined
if (new Set([token, storageKey, webhookSecret].filter(Boolean)).size !== [token, storageKey, webhookSecret].filter(Boolean).length) {
  throw new Error('Configure distinct keys')
}
const linkUrl = process.env.LINK_URL
const link = !pair && linkUrl ? new URL(linkUrl) : undefined
if (link && (link.username || link.password || link.hash ||
    (link.protocol !== 'wss:' && !(link.protocol === 'ws:' && link.hostname === '127.0.0.1')))) {
  throw new Error('Link requires WSS or the local test socket')
}
if (link && !webhookSecret) throw new Error('LINK_URL requires WEBHOOK_KEY')
const port = Number(process.env.PORT ?? '8788')
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid PORT')

process.umask(0o077)
const directory = process.env.STATE_DIRECTORY || 'bridge-state.local'
mkdirSync(directory, { recursive: true, mode: 0o700 })
const store = openStore(join(directory, 'bridge.sqlite'), Buffer.from(storageKey, 'hex'))
const isLinked = () => Boolean(store.auth.creds.me?.id && store.auth.creds.account)
if (pair && isLinked()) throw new Error('Session already paired')
const storedEvents = store.getSubscriptions()
if (!pair && !storedEvents && [...initialEvents].some(event => !url || !allowedEvents.has(event))) {
  throw new Error('Initial events require a configured webhook and must be allowed')
}
const events = new Set((storedEvents ?? [...initialEvents])
  .filter(isEventName).filter(event => allowedEvents.has(event)))
if (!pair && !url && (storedEvents?.length || events.size)) {
  throw new Error('Configure WEBHOOK_URL for persisted subscriptions')
}
if (url && storedEvents?.length !== events.size) store.saveSubscriptions([...events])
if (!pair) {
  const count = store.removeLegacyOutbox()
  if (count) console.warn('Removed undelivered legacy webhook events:', count)
}

const logger = pino({ level: 'silent' })
const webhook = url && webhookSecret ? createWebhook(url, webhookSecret) : undefined
let state = 'operator_required'
let server: Server | undefined
let socket: ReturnType<typeof makeWASocket> | undefined
let stopping = false
let transition = Promise.resolve()
let attempt: PairingStatus | undefined
let timer: NodeJS.Timeout | undefined
let nextPairingAt = 0
let linkClient: ReturnType<typeof createLink> | undefined

function fail(reason: string): never {
  console.error('Bridge stopped:', reason)
  process.exit(78)
}

function finishPairing(state: PairingStatus['state']) {
  if (!attempt) return
  attempt.state = state
  delete attempt.qr
  delete attempt.code
  if (state !== 'connecting') clearTimeout(timer)
}

function endPairing(result: 'expired' | 'cancelled' | 'failed') {
  finishPairing(result)
  state = 'pairing'
  const previous = socket
  socket = undefined
  transition = transition.then(async () => {
    await previous?.destroy()
    if (!stopping) state = 'operator_required'
  }).catch(() => fail('pairing cleanup failed'))
}

function makeSocket(input?: PairingInput) {
  const groups = boundedCache<GroupMetadata>(32, 300000)
  const metadata = createMetadataCache()
  let requestedCode = false
  const auth = store.auth.creds
  const keys = store.auth.keys
  const sessionKeys: SignalKeyStore = {
    get: (type, ids) => auth === store.auth.creds ? keys.get(type, ids) : {},
    set: data => { if (auth === store.auth.creds) return keys.set(data) },
    async *listIds(type) {
      for await (const id of keys.listIds(type)) {
        if (auth !== store.auth.creds) return
        yield id
      }
    },
  }
  const current = makeWASocket({
    auth: { creds: auth, keys: makeCacheableSignalKeyStore(sessionKeys, logger, protocolCache(512, 300000)) },
    logger,
    autoConnect: false,
    reconnect(context) {
      if (current !== socket || stopping) return false
      const delay = input && !isLinked() && context.statusCode !== DisconnectReason.restartRequired
        ? false
        : defaultReconnectPolicy(context)
      if (delay === false) {
        if (pair) fail('pairing connection failed')
        if (input && state === 'pairing') endPairing('failed')
        else state = 'operator_required'
      }
      return delay
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: message => events.has('messaging-history.set') &&
      message.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND,
    getMessage: store.getMessage,
    cachedGroupMetadata: async jid => groups.get(jid),
    msgRetryCounterCache: protocolCache(512, 600000),
    recentMessageCache: { maxMessages: 64, ttlMs: 300000 },
    defaultQueryTimeoutMs: 15000,
    connectTimeoutMs: 15000,
    options: { redirect: 'error' },
  })
  const sendMessage = current.sendMessage
  current.sendMessage = async (jid, content, options) => {
    if (jid.endsWith('@g.us') && !groups.get(jid)) {
      const expectedSession = store.sessionId()
      const group = await current.groupMetadata(jid)
      if (current === socket && store.sessionId() === expectedSession) {
        groups.set(jid, group)
        metadata.syncSession(expectedSession)
        metadata.setGroupSubject(jid, group.subject)
      }
    }
    const generationOptions = { ...options, getUrlInfo: async () => undefined }
    return sendMessage(jid, content, generationOptions)
  }

  current.ev.on('creds.update', update => {
    if (socket !== current) return
    try {
      Object.assign(store.auth.creds, update)
      if (isLinked()) store.saveCreds()
    } catch {
      fail('auth persistence failed')
    }
  })
  current.ev.on('connection.update', update => {
    if (socket !== current || stopping) return
    if (update.connection && update.connection !== 'open' && state !== 'pairing' && state !== 'operator_required') {
      state = update.connection
    }
    if (input && state === 'pairing' && (update.isNewLogin || update.connection === 'close')) {
      if (isLinked()) finishPairing('connecting')
      else if (attempt) {
        delete attempt.qr
        delete attempt.code
      }
    }
    if (update.qr) {
      if (pair) {
        qrcode.generate(update.qr, { small: true })
      } else if (!input || !attempt || state !== 'pairing' || isLinked()) {
        if (input && state === 'pairing') {
          endPairing('failed')
          return
        }
        state = 'operator_required'
        void current.disconnect().catch(() => fail('disconnect failed'))
      } else if (input.method === 'qr') {
        attempt.state = 'waiting'
        attempt.qr = update.qr
      } else if (!requestedCode) {
        requestedCode = true
        void current.requestPairingCode(input.phone).then(code => {
          if (socket !== current || !attempt || stopping || state !== 'pairing' || isLinked()) return
          attempt.code = code
          attempt.state = 'waiting'
        }, () => {
          if (socket === current && !isLinked() && !stopping) endPairing('failed')
        })
      }
    }
    if (update.connection === 'open') {
      state = 'open'
      if (input && attempt?.state !== 'failed') finishPairing('linked')
      if (pair) {
        store.saveCreds()
        console.info('Linked device ready.')
        setImmediate(() => { void shutdown() })
      }
    }
  })
  for (const name of ['groups.update', 'groups.upsert'] as const) {
    current.ev.on(name, list => { for (const group of list) group.id && groups.del(group.id) })
  }
  current.ev.on('group-participants.update', event => groups.del(event.id))
  if (!pair) bindEvents(current, store, events,
    (event, data, fallbackData) => webhook?.publish(event, data, store.sessionId(), fallbackData),
    fail, process.env.BRIDGE_LIVE_MESSAGES_ONLY === 'true', () => current === socket,
    metadata, () => store.sessionId())
  return current
}

function connect(current: ReturnType<typeof makeWASocket>) {
  void current.connect().catch(() => {
    if (socket !== current || stopping || state === 'operator_required') return
    if (pair) fail('pairing connection failed')
    if (state === 'pairing') endPairing('failed')
    else if (current.getStatus() !== 'reconnecting') state = 'operator_required'
  })
}

if (token) {
  const app = createApi({
    token, store, socket: () => socket, status: () => state, webhookStatus: webhook?.status,
    link: () => linkClient?.status() ?? null,
    subscriptions: { events, allowed: url ? allowedEvents : new Set(), configured: Boolean(url) },
    pairing: {
      begin(input) {
        if (stopping || Date.now() < nextPairingAt) return
        state = 'pairing'
        nextPairingAt = Date.now() + 30000
        const previous = socket
        socket = undefined
        const created: PairingStatus = {
          id: randomUUID(), method: input.method, state: 'starting', expiresAt: Date.now() + 120000,
        }
        attempt = created
        timer = setTimeout(() => {
          if (created.state === 'connecting' && isLinked() && socket) {
            finishPairing('linked')
            state = 'connecting'
          } else {
            endPairing('expired')
          }
        }, 120000).unref()
        transition = transition.then(async () => {
          await previous?.destroy()
          if (stopping || created.state !== 'starting') return
          store.resetAuth()
          socket = makeSocket(input)
          connect(socket)
        }).catch(() => fail('pairing setup failed'))
        return created
      },
      get(id) { return attempt?.id === id ? attempt : undefined },
      cancel(id) {
        if (attempt?.id !== id) return false
        if (attempt.state === 'cancelled') return true
        if ((attempt.state !== 'starting' && attempt.state !== 'waiting') ||
            (socket && isLinked())) return false
        endPairing('cancelled')
        return true
      },
    },
  })
  const listener = serve({
    createServer,
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port,
    serverOptions: { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 8192 },
  })
  if (!(listener instanceof Server)) fail('Expected HTTP server')
  server = listener
  server.maxConnections = 32
  server.maxRequestsPerSocket = 128
  server.on('error', () => fail('HTTP listener failed'))
  if (link && webhookSecret) {
    linkClient = createLink({
      url: link,
      secret: webhookSecret,
      status: () => state,
      sessionId: () => store.sessionId(),
      mutationsEnabled: process.env.RELAY_MUTATIONS_ENABLED === 'true',
      request: async (path, init, expected) => {
        return app.request(path, {
          ...init,
          headers: {
            ...init.headers,
            authorization: 'Bearer ' + token,
            ...(expected ? { 'x-bridge-session-id': expected } : {}),
          },
        })
      },
    })
  }
}

async function shutdown() {
  if (stopping) return
  stopping = true
  state = 'closing'
  clearTimeout(timer)
  const deadline = setTimeout(() => process.exit(1), 20000).unref()
  await transition.catch(() => {})
  linkClient?.stop()
  await Promise.allSettled([
    webhook?.stop(),
    socket?.destroy(),
    new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()),
  ])
  server?.closeIdleConnections()
  clearTimeout(deadline)
  store.close()
}

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void shutdown() })
if (pair || isLinked()) {
  if (pair) store.resetAuth()
  state = 'connecting'
  socket = makeSocket()
  connect(socket)
}
