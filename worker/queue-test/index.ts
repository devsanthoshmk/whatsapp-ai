import { DurableObject } from 'cloudflare:workers'
import { consumeMessages } from './consumer.ts'
import { ensureReceiptSchema, readReceipt, recordReceipt } from './receipts.ts'
import type {
  ReceiptInput, ReceiptRecord, ReceiptStorage, RecordResult,
} from './receipts.ts'
import type { QueueBytes } from './events.ts'
import { acceptWebhook } from './webhook.ts'
import { createWorkClient } from './work-client.ts'

interface Env {
  WEBHOOK_KEY?: string
  WHATSAPP_EVENTS: Queue<Uint8Array<ArrayBuffer>>
  RECEIPTS: DurableObjectNamespace<QueueReceipts>
  WORK?: Fetcher
}

export class QueueReceipts extends DurableObject<Env> {
  private readonly receipts: ReceiptStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    this.receipts = {
      exec<T extends Record<string, string | number | null>>(
        query: string, ...bindings: (string | number | null)[]
      ) {
        return { toArray: () => sql.exec<T>(query, ...bindings).toArray() }
      },
      transactionSync: callback => ctx.storage.transactionSync(callback),
    }
    ensureReceiptSchema(this.receipts)
  }

  /**
   * Accepts both the current input object and the three-argument form used by the previous
   * Worker release. During a rolling deployment, and after a rollback, an older Worker can
   * still call this object; the adapter keeps its upsert receipts working.
   */
  record(input: ReceiptInput | string, digest?: string, itemCount?: number): RecordResult {
    if (typeof input === 'string') {
      if (typeof digest !== 'string' || typeof itemCount !== 'number') {
        throw new Error('legacy receipt arguments incomplete')
      }
      return recordReceipt(this.receipts, {
        id: input, digest, event: 'messages.upsert', itemCount,
      })
    }
    return recordReceipt(this.receipts, input)
  }

  read(id: string): ReceiptRecord | undefined {
    return readReceipt(this.receipts, id)
  }

  /** Kept for the previous Worker release's receipt lookup and rollback. */
  hasReceipt(id: string): boolean {
    return readReceipt(this.receipts, id) !== undefined
  }
}

export default {
  fetch(request, env) {
    return acceptWebhook(request, env.WEBHOOK_KEY, env.WHATSAPP_EVENTS)
  },

  async queue(batch, env) {
    await consumeMessages(
      batch.messages,
      env.RECEIPTS.getByName('queue-test'),
      createWorkClient(env.WORK),
    )
  },
} satisfies ExportedHandler<Env, QueueBytes>
