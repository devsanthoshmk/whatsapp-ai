import {
  MAX_CALL_BODY_BYTES, linkToken, normalizeSecret, relayMutationOperations,
  relayMutationsEnabled, safeEqual, validIdempotencyKey, workOperationName, workToken,
} from './relay-protocol.ts'
import { readBoundedBody } from './webhook.ts'

/**
 * Transport-independent half of the queue Worker's named mutation entrypoint. It lives in a
 * module without `cloudflare:workers` so the real handler can be driven by a Node test with a
 * fake service binding and Durable Object stub.
 */
export interface WorkEntrypointEnv {
  WEBHOOK_KEY?: string
  WEBHOOK_SECRET?: string
  RELAY_MUTATIONS_ENABLED?: string
  BRIDGE_LINK: {
    getByName(name: string): {
      fetch(input: string, init?: RequestInit): Promise<Response>
    }
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

export function secret(env: WorkEntrypointEnv) {
  return normalizeSecret(env.WEBHOOK_KEY ?? env.WEBHOOK_SECRET)
}

export async function authorized(request: Request, env: WorkEntrypointEnv) {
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
async function workAuthorized(request: Request, env: WorkEntrypointEnv) {
  const value = secret(env)
  if (!value) return false
  const expected = await workToken(value)
  return safeEqual(request.headers.get('x-work-caller') ?? '', expected)
}

export function relayCall(env: WorkEntrypointEnv, input: {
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

export async function readOperationBody(request: Request): Promise<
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
export async function handleWorkOperation(
  request: Request, env: WorkEntrypointEnv,
): Promise<Response> {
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
