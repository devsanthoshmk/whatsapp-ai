import { createServer, Server } from 'node:http'
import type { CacheStore, GroupMetadata } from '@whiskeysockets/baileys'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import makeWASocket, { defaultReconnectPolicy, makeCacheableSignalKeyStore, proto } from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { createApi } from './api.js'
import { bindEvents, isEventName } from './events.js'
import { isOperationName } from './operations.js'
import { openStore } from './store.js'
import { deliverEvents } from './webhook.js'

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

const pair = process.argv.includes('--pair')
const drainOnly = process.env.BRIDGE_DRAIN_ONLY === 'true'
if (pair && drainOnly) throw new Error('Choose pairing or outbox recovery')
if (pair && !process.stdout.isTTY) throw new Error('Pairing requires a private terminal')
const token = pair || drainOnly ? undefined : secret('BRIDGE_TOKEN')
const storageKey = secret('STATE_KEY')
const events = allowlist('BRIDGE_EVENTS', isEventName)
const enabled = allowlist('BRIDGE_OPERATIONS', isOperationName)
const history = enabled.has('messages.history')
if (history && !events.has('messaging-history.set')) throw new Error('History requires a history event subscription')
const url = events.size || drainOnly ? new URL(process.env.WEBHOOK_URL ?? '') : undefined
if (url && (url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')))) {
  throw new Error('Webhook requires HTTPS or the local test receiver')
}
const webhookSecret = url ? secret('WEBHOOK_KEY') : undefined
if (new Set([token, storageKey, webhookSecret].filter(Boolean)).size !== [token, storageKey, webhookSecret].filter(Boolean).length) {
  throw new Error('Configure distinct keys')
}
const port = Number(process.env.PORT ?? '8788')
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid PORT')

process.umask(0o077)
const directory = process.env.STATE_DIRECTORY ?? 'bridge-state.local'
mkdirSync(directory, { recursive: true, mode: 0o700 })
const store = openStore(join(directory, 'bridge.sqlite'), Buffer.from(storageKey, 'hex'))
if (!drainOnly && pair === Boolean(store.auth.creds.me?.id)) {
  throw new Error(pair ? 'Session already paired' : 'Pair session from a private terminal first')
}
if (pair && (store.pending() || process.env.BRIDGE_OPERATIONS || process.env.BRIDGE_EVENTS)) {
  throw new Error('Pairing requires an isolated state directory and empty allowlists')
}

if (drainOnly && url && webhookSecret) {
  const controller = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => controller.abort())
  try {
    await deliverEvents(store, url, webhookSecret, controller.signal, fetch, true)
    console.info('Pending webhook events:', store.pending())
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    store.close()
  }
} else {
  await start()
}

async function start() {
  const logger = pino({ level: 'silent' })
  const groups = boundedCache<GroupMetadata>(32, 300000)
  const controller = new AbortController()
  let state = 'connecting'
  let server: Server | undefined
  function fail(reason: string): never {
    console.error('Bridge stopped:', reason)
    process.exit(78)
  }

  const socket = makeWASocket({
    auth: { creds: store.auth.creds, keys: makeCacheableSignalKeyStore(store.auth.keys, logger, protocolCache(512, 300000)) },
    logger,
    autoConnect: false,
    reconnect(context) {
      const delay = defaultReconnectPolicy(context)
      if (delay === false && context.initiatedBy !== 'local') {
        state = 'operator_required'
        console.error('WhatsApp connection requires operator intervention.')
      }
      return delay
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: message => history &&
      message.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND,
    getMessage: store.getMessage,
    cachedGroupMetadata: async jid => groups.get(jid),
    msgRetryCounterCache: protocolCache(512, 600000),
    recentMessageCache: { maxMessages: 64, ttlMs: 300000 },
    defaultQueryTimeoutMs: 15000,
    connectTimeoutMs: 15000,
    options: { redirect: 'error' },
  })
  const sendMessage = socket.sendMessage
  socket.sendMessage = async (jid, content, options) => {
    if (jid.endsWith('@g.us') && !groups.get(jid)) groups.set(jid, await socket.groupMetadata(jid))
    const generationOptions = { ...options, getUrlInfo: async () => undefined }
    return sendMessage(jid, content, generationOptions)
  }

  socket.ev.on('creds.update', update => {
    try {
      Object.assign(store.auth.creds, update)
      store.saveCreds()
    } catch {
      fail('auth persistence failed')
    }
  })
  socket.ev.on('connection.update', update => {
    if (update.connection) {
      state = update.connection
      const error = update.lastDisconnect?.error
      const output = error && 'output' in error ? error.output : undefined
      console.info('WhatsApp:', state, output?.statusCode ?? '')
    }
    if (update.qr) {
      if (!pair) fail('operator pairing required')
      qrcode.generate(update.qr, { small: true })
    }
    if (pair && state === 'open') {
      store.saveCreds()
      console.info('Linked device ready.')
      setImmediate(() => { void shutdown() })
    }
  })
  for (const name of ['groups.update', 'groups.upsert'] as const) {
    socket.ev.on(name, list => { for (const group of list) group.id && groups.del(group.id) })
  }
  socket.ev.on('group-participants.update', event => groups.del(event.id))
  bindEvents(socket, store, events, fail, process.env.BRIDGE_LIVE_MESSAGES_ONLY === 'true')

  if (!pair && token) {
    const app = createApi({ token, enabled, store, socket, status: () => state })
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
  }
  const delivery = url && webhookSecret ? deliverEvents(store, url, webhookSecret, controller.signal).catch(() => {
    if (!controller.signal.aborted) fail('webhook delivery state failed')
  }) : Promise.resolve()

  let stopping = false
  async function shutdown() {
    if (stopping) return
    stopping = true
    state = 'closing'
    controller.abort()
    const deadline = setTimeout(() => process.exit(1), 10000).unref()
    await Promise.all([
      delivery,
      socket.destroy(),
      new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()),
    ])
    clearTimeout(deadline)
    store.close()
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void shutdown() })
  try {
    await socket.connect()
  } catch {
    if (!stopping) {
      if (pair) fail('pairing connection failed')
      state = 'operator_required'
    }
  }
}
