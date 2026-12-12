import { DurableObject } from 'cloudflare:workers'
import { acceptWebhook, parseLiveUpsert } from './webhook.ts'
import type { QueueBytes } from './webhook.ts'

interface Env {
  WEBHOOK_KEY?: string
  WHATSAPP_EVENTS: Queue<Uint8Array<ArrayBuffer>>
  RECEIPTS: DurableObjectNamespace<QueueReceipts>
}

const RECEIPT_LIMIT = 1000

export class QueueReceipts extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        digest TEXT NOT NULL,
        message_count INTEGER NOT NULL
      )
    `)
  }

  record(id: string, digest: string, messageCount: number): 'recorded' | 'duplicate' | 'conflict' {
    const sql = this.ctx.storage.sql
    return this.ctx.storage.transactionSync(() => {
      const existing = sql.exec<{ digest: string }>(
        'SELECT digest FROM receipts WHERE event_id = ?', id,
      ).toArray()[0]
      if (existing) return existing.digest === digest ? 'duplicate' : 'conflict'

      sql.exec('INSERT INTO receipts (event_id, digest, message_count) VALUES (?, ?, ?)', id, digest, messageCount)
      sql.exec('DELETE FROM receipts WHERE seq <= (SELECT MAX(seq) FROM receipts) - ?', RECEIPT_LIMIT)
      return 'recorded'
    })
  }

  hasReceipt(id: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM receipts WHERE event_id = ?', id).toArray().length === 1
  }
}

export default {
  fetch(request, env) {
    return acceptWebhook(request, env.WEBHOOK_KEY, env.WHATSAPP_EVENTS)
  },

  async queue(batch, env) {
    const receipts = env.RECEIPTS.getByName('queue-test')
    for (const message of batch.messages) {
      const raw = message.body
      const event = parseLiveUpsert(raw)
      if (!event) {
        console.warn('queue_invalid_message')
        message.retry()
        continue
      }

      try {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw))
        const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
        const result = await receipts.record(event.id, digest, event.messageCount)
        if (result === 'conflict') {
          console.warn('queue_conflicting_event')
          message.retry()
          continue
        }
        console.info(result === 'recorded' ? 'queue_receipt_recorded' : 'queue_duplicate_delivery')
        message.ack()
      } catch {
        console.warn('queue_receipt_failed')
        message.retry()
      }
    }
  },
} satisfies ExportedHandler<Env, QueueBytes>
