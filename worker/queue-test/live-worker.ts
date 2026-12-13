import queueWorker, { QueueReceipts } from './index.ts'
import { forwardArchive } from './legacy-archive.ts'
import { BridgeLink } from './relay.ts'
import {
  MAX_CALL_BODY_BYTES, linkToken, normalizeSecret, relayOperations, safeEqual,
} from './relay-protocol.ts'
import { acceptWebhook, readBoundedBody } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'

export { QueueReceipts, BridgeLink }

type Env = Parameters<typeof queueWorker.queue>[1] & {
  ORIGINAL_WORKER: Fetcher
  WEBHOOK_KEY?: string
  WEBHOOK_SECRET?: string
  BRIDGE_LINK: DurableObjectNamespace<BridgeLink>
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

async function authorized(request: Request, env: Env) {
  const secret = normalizeSecret(env.WEBHOOK_KEY ?? env.WEBHOOK_SECRET)
  if (!secret) return false
  const expected = 'Bearer ' + await linkToken(secret, 'caller')
  return safeEqual(request.headers.get('authorization') ?? '', expected)
}

function relayCall(env: Env, input: { method: string; path: string; body: string | null; sessionId?: string | null }) {
  return env.BRIDGE_LINK.getByName('bridge-link').fetch('https://bridge-link/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    const eventsSecret = normalizeSecret(env.WEBHOOK_KEY ?? env.WEBHOOK_SECRET)
    // The legacy route keeps the configured value verbatim: its signer may use a non-hex
    // secret, and the hex normalizer would break a rollback.
    const legacySecret = env.WEBHOOK_SECRET ?? env.WEBHOOK_KEY
    if (path === '/events') {
      return acceptWebhook(request, eventsSecret, env.WHATSAPP_EVENTS)
    }
    if (path === '/bridge/v2/archive') {
      return forwardArchive(request, legacySecret, env.WHATSAPP_EVENTS,
        (input, init) => env.ORIGINAL_WORKER.fetch(input, init))
    }
    if (path === '/link') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response(null, { status: 426, headers: { Upgrade: 'websocket' } })
      }
      const expected = eventsSecret ? await linkToken(eventsSecret, 'hello') : undefined
      const offered = (request.headers.get('sec-websocket-protocol') ?? '')
        .split(',').map(value => value.trim())
        .find(value => value.startsWith('v1.hello.'))
      const token = offered?.slice('v1.hello.'.length)
      if (!expected || !token || !safeEqual(token, expected)) {
        return new Response(null, { status: 401 })
      }
      return env.BRIDGE_LINK.getByName('bridge-link').fetch(request)
    }
    if (path === '/link/v1/status' && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'unauthorized' }, 401)
      return relayCall(env, { method: 'GET', path: '/v1/status', body: null })
    }
    const operation = /^\/link\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)
    if (operation && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'unauthorized' }, 401)
      if (!relayOperations.has(operation[1])) return json({ error: 'operation_not_allowed' }, 403)
      const sessionId = request.headers.get('x-bridge-session-id') ?? ''
      if (!sessionId) return json({ error: 'session_required' }, 428)
      if (sessionId.length > 128) return json({ error: 'invalid_input' }, 400)
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
        return json({ error: 'json_required' }, 415)
      }
      const raw = await readBoundedBody(request.body, MAX_CALL_BODY_BYTES).catch(() => null)
      if (raw === undefined) return json({ error: 'body_too_large' }, 413)
      if (raw === null) return json({ error: 'invalid_json' }, 400)
      let body: string
      try {
        body = decoder.decode(raw)
      } catch {
        return json({ error: 'invalid_json' }, 400)
      }
      return relayCall(env, { method: 'POST', path: '/v1/operations/' + operation[1], body, sessionId })
    }
    const receipt = /^\/receipts\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(path)
    if (receipt && request.method === 'GET') {
      if (!await authorized(request, env)) return json({ error: 'unauthorized' }, 401)
      const record = await env.RECEIPTS.getByName('queue-test').read(receipt[1])
      if (!record) return json({ id: receipt[1], recorded: false })
      return json({
        id: receipt[1], recorded: true,
        event: record.event, items: record.items, deliveries: record.deliveries,
      })
    }
    return new Response(null, { status: 404 })
  },
  queue: queueWorker.queue,
} satisfies ExportedHandler<Env, QueueBytes>
