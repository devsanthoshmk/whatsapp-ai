import { WorkerEntrypoint } from 'cloudflare:workers'
import queueWorker, { QueueReceipts } from './index.ts'
import { forwardArchive } from './legacy-archive.ts'
import { BridgeLink } from './relay.ts'
import {
  MAX_CALL_BODY_BYTES, linkToken, normalizeSecret, publicOperationName,
  relayMutationOperations, relayMutationsEnabled, relayOperations, safeEqual,
  validIdempotencyKey, workOperationName, workToken,
} from './relay-protocol.ts'
import { acceptWebhook, readBoundedBody } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'

export { QueueReceipts, BridgeLink }

type Env = Parameters<typeof queueWorker.queue>[1] & {
  ORIGINAL_WORKER: Fetcher
  WEBHOOK_KEY?: string
  WEBHOOK_SECRET?: string
  RELAY_MUTATIONS_ENABLED?: string
  BRIDGE_LINK: DurableObjectNamespace<BridgeLink>
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function secret(env: Env) {
  return normalizeSecret(env.WEBHOOK_KEY ?? env.WEBHOOK_SECRET)
}

async function authorized(request: Request, env: Env) {
  const value = secret(env)
  if (!value) return false
  const expected = 'Bearer ' + await linkToken(value, 'caller')
  return safeEqual(request.headers.get('authorization') ?? '', expected)
}

/**
 * Phase 3 authenticates with a purpose-separated token, not the public caller bearer. Only
 * this route can request a mutation, so a read-only relay client can never reach one even if
 * RELAY_MUTATIONS_ENABLED is on.
 */
async function workAuthorized(request: Request, env: Env) {
  const value = secret(env)
  if (!value) return false
  const expected = await workToken(value)
  return safeEqual(request.headers.get('x-work-caller') ?? '', expected)
}

function relayCall(env: Env, input: {
  method: string
  path: string
  body: string | null
  sessionId?: string | null
  idempotencyKey?: string | null
}) {
  return env.BRIDGE_LINK.getByName('bridge-link').fetch('https://bridge-link/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
}

async function readOperationBody(request: Request): Promise<
  { ok: true; body: string } | { ok: false; response: Response }
> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: json({ error: 'json_required' }, 415) }
  }
  const raw = await readBoundedBody(request.body, MAX_CALL_BODY_BYTES).catch(() => null)
  if (raw === undefined) return { ok: false, response: json({ error: 'body_too_large' }, 413) }
  if (raw === null) return { ok: false, response: json({ error: 'invalid_json' }, 400) }
  try {
    return { ok: true, body: decoder.decode(raw) }
  } catch {
    return { ok: false, response: json({ error: 'invalid_json' }, 400) }
  }
}

/**
 * Mutation admission lives on a named entrypoint, not the default fetch. A service binding
 * with `entrypoint = "WorkRelayEntrypoint"` reaches it; the public workers.dev URL cannot,
 * because the default fetch only routes `/link` and returns 404 for `/work`.
 */
async function handleWorkOperation(request: Request, env: Env): Promise<Response> {
  const name = workOperationName(new URL(request.url).pathname)
  if (name === null || request.method !== 'POST') return new Response(null, { status: 404 })
  if (!await workAuthorized(request, env)) return json({ error: 'unauthorized' }, 401)
  if (!relayMutationOperations.has(name)) return json({ error: 'operation_not_allowed' }, 403)
  if (!relayMutationsEnabled(env.RELAY_MUTATIONS_ENABLED)) {
    return json({ error: 'mutations_disabled' }, 403)
  }

  const sessionId = request.headers.get('x-bridge-session-id') ?? ''
  if (!sessionId) return json({ error: 'session_required' }, 428)
  if (sessionId.length > 128) return json({ error: 'invalid_input' }, 400)

  const idempotencyKey = request.headers.get('idempotency-key')
  if (!validIdempotencyKey(idempotencyKey)) {
    return json({ error: 'idempotency_key_required' }, 400)
  }

  const body = await readOperationBody(request)
  if (!body.ok) return body.response
  return relayCall(env, {
    method: 'POST',
    path: '/v1/operations/' + name,
    body: body.body,
    sessionId,
    idempotencyKey,
  })
}

export class WorkRelayEntrypoint extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    return handleWorkOperation(request, this.env)
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    const eventsSecret = secret(env)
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

    // The public surface is read-only: only `/link` operations are routed here. A request to
    // `/work` falls through to 404; that surface exists only on the named entrypoint below.
    const name = publicOperationName(path)
    if (name !== null && request.method === 'POST') {
      if (!await authorized(request, env)) return json({ error: 'unauthorized' }, 401)
      if (relayMutationOperations.has(name)) {
        return json({ error: 'operation_not_allowed' }, 403)
      }
      if (!relayOperations.has(name)) return json({ error: 'operation_not_allowed' }, 403)

      const sessionId = request.headers.get('x-bridge-session-id') ?? ''
      if (!sessionId) return json({ error: 'session_required' }, 428)
      if (sessionId.length > 128) return json({ error: 'invalid_input' }, 400)

      const body = await readOperationBody(request)
      if (!body.ok) return body.response
      return relayCall(env, {
        method: 'POST',
        path: '/v1/operations/' + name,
        body: body.body,
        sessionId,
      })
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
