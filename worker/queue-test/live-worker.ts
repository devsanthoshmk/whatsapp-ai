import { WorkerEntrypoint } from 'cloudflare:workers'
import queueWorker, { QueueReceipts } from './index.ts'
import { forwardArchive } from './legacy-archive.ts'
import { BridgeLink } from './relay.ts'
import {
  linkToken, publicOperationName, relayMutationOperations, relayOperations, safeEqual,
} from './relay-protocol.ts'
import { earlyHandoff } from './early-handoff.ts'
import { createWorkClient } from './work-client.ts'
import { acceptWebhook } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'
import {
  authorized, handleWorkOperation, json, readOperationBody, relayCall, secret,
} from './work-entrypoint.ts'

export { QueueReceipts, BridgeLink }

type Env = Parameters<typeof queueWorker.queue>[1] & {
  ORIGINAL_WORKER: Fetcher
  WEBHOOK_KEY?: string
  WEBHOOK_SECRET?: string
  RELAY_MUTATIONS_ENABLED?: string
  BRIDGE_LINK: DurableObjectNamespace<BridgeLink>
}

export class WorkRelayEntrypoint extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    return handleWorkOperation(request, this.env)
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    const path = url.pathname

    const eventsSecret = secret(env)
    // The legacy route keeps the configured value verbatim: its signer may use a non-hex
    // secret, and the hex normalizer would break a rollback.
    const legacySecret = env.WEBHOOK_SECRET ?? env.WEBHOOK_KEY
    if (path === '/events') {
      const work = createWorkClient(env.WORK)
      return acceptWebhook(request, eventsSecret, env.WHATSAPP_EVENTS, undefined,
        work && ((raw, count) => ctx.waitUntil(earlyHandoff(
          raw, count, env.RECEIPTS.getByName('queue-test'), work,
        ).catch(() => undefined))))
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
