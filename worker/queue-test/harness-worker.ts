import { DurableObject } from 'cloudflare:workers'
import queueWorker, { QueueReceipts } from './index.ts'
import { cases, readScenario } from './harness-fixtures.ts'
import type { Observation } from './harness-fixtures.ts'
import { acceptWebhook, parseEvent } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'

export { QueueReceipts }

type Env = Parameters<typeof queueWorker.queue>[1] & {
  HARNESS_TOKEN?: string
  HARNESS_DEAD_LETTER_QUEUE: string
  OBSERVATIONS: DurableObjectNamespace<FaultObservations>
}

const MAX_EVENTS = 250
const MAX_OBSERVATIONS = 16

export class FaultObservations extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS observations (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        entries TEXT NOT NULL
      )
    `)
  }

  get(eventId: string): Observation[] {
    const row = this.ctx.storage.sql.exec<{ entries: string }>(
      'SELECT entries FROM observations WHERE event_id = ?', eventId,
    ).toArray()[0]
    return row ? JSON.parse(row.entries) : []
  }

  add(eventId: string, observation: Observation): void {
    const sql = this.ctx.storage.sql
    this.ctx.storage.transactionSync(() => {
      const entries = [...this.get(eventId), observation].slice(-MAX_OBSERVATIONS)
      sql.exec(`INSERT INTO observations (event_id, entries) VALUES (?, ?)
        ON CONFLICT(event_id) DO UPDATE SET entries = excluded.entries`, eventId, JSON.stringify(entries))
      sql.exec('DELETE FROM observations WHERE seq <= (SELECT MAX(seq) FROM observations) - ?', MAX_EVENTS)
    })
  }
}

async function isAuthorized(request: Request, token: string | undefined): Promise<boolean> {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return false
  const authorization = request.headers.get('authorization') ?? ''
  if (!/^Bearer [0-9a-f]{64}$/.test(authorization)) return false
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  )
  const input = encoder.encode('queue-fault-harness')
  const signature = await crypto.subtle.sign('HMAC', key, input)
  const candidateKey = await crypto.subtle.importKey(
    'raw', encoder.encode(authorization.slice(7)), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  )
  return crypto.subtle.verify('HMAC', candidateKey, signature, input)
}

export default {
  async fetch(request, env) {
    if (!await isAuthorized(request, env.HARNESS_TOKEN)) return new Response(null, { status: 401 })
    const path = new URL(request.url).pathname
    const statusId = /^\/__harness\/status\/([0-9a-f-]{36})$/.exec(path)?.[1]
    if (request.method === 'GET' && statusId) {
      const [observations, receipt] = await Promise.all([
        env.OBSERVATIONS.getByName('faults').get(statusId),
        env.RECEIPTS.getByName('queue-test').read(statusId),
      ])
      return Response.json({
        observations, receipt: receipt !== undefined,
        event: receipt?.event, items: receipt?.items,
      }, { headers: { 'cache-control': 'no-store' } })
    }

    return acceptWebhook(request, env.WEBHOOK_KEY, {
      async send(raw, options) {
        if (!readScenario(raw)) throw new Error('synthetic_fixture_required')
        await env.WHATSAPP_EVENTS.send(raw, options)
      },
    })
  },

  async queue(batch, env) {
    const observations = env.OBSERVATIONS.getByName('faults')
    for (const message of batch.messages) {
      const event = parseEvent(message.body)
      const scenario = readScenario(message.body)
      if (!event.ok || !scenario) {
        message.ack()
        continue
      }
      const { id: eventId } = event.value

      const attempt = message.attempts
      if (batch.queue === env.HARNESS_DEAD_LETTER_QUEUE) {
        await observations.add(eventId, { attempt, disposition: 'dead-letter' })
        message.ack()
        continue
      }

      const fault = cases[scenario]
      if ('status' in fault && (!fault.recover || attempt === 1)) {
        const downstream = new Response(null, { status: fault.status })
        await observations.add(eventId, { attempt, disposition: 'retry', status: downstream.status })
        message.retry()
        continue
      }

      let acknowledged = false
      const wrappedMessage: Message<QueueBytes> = {
        id: message.id,
        timestamp: message.timestamp,
        attempts: attempt,
        body: message.body,
        ack() { acknowledged = true },
        retry() { acknowledged = false },
      }
      await queueWorker.queue({
        queue: batch.queue,
        metadata: batch.metadata,
        messages: [wrappedMessage],
        ackAll: wrappedMessage.ack,
        retryAll: wrappedMessage.retry,
      }, env)

      if (acknowledged && scenario === 'incomplete-after-effect' && attempt === 1) {
        await observations.add(eventId, { attempt, disposition: 'incomplete' })
        throw new Error('simulated_interruption_after_effect')
      }

      await observations.add(eventId, { attempt, disposition: acknowledged ? 'ack' : 'retry' })
      if (acknowledged) message.ack()
      else message.retry()
    }
  },
} satisfies ExportedHandler<Env, QueueBytes>
