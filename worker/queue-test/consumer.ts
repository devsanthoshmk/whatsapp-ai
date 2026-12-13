import { parseEvent } from './events.ts'
import type { QueueBytes } from './events.ts'
import { logger as defaultLogger } from './observability.ts'
import type { Logger } from './observability.ts'
import type { ReceiptInput, RecordResult } from './receipts.ts'

/**
 * Message attempts are 1-based. With `max_retries = 3` the fourth failed attempt hands the
 * message to the dead-letter queue; the consumer can log the exhaustion but cannot observe
 * the transfer. A test keeps this constant and the Wrangler configs in sync.
 */
export const MAX_DELIVERY_ATTEMPTS = 4

export interface ReceiptWriter {
  record(input: ReceiptInput): Promise<RecordResult>
}

export interface QueueMessage {
  readonly body: QueueBytes
  readonly attempts: number
  ack(): void
  retry(): void
}

async function digestHex(raw: QueueBytes): Promise<string> {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  const view = new Uint8Array(bytes.byteLength)
  view.set(bytes)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', view))
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
}

function retryOrExhaust(message: QueueMessage, logger: Logger): void {
  message.retry()
  if (message.attempts >= MAX_DELIVERY_ATTEMPTS) {
    logger.warn('event_retry_exhausted', { attempt: message.attempts })
  }
}

/**
 * Event-agnostic consumer: validate the envelope, write one durable receipt, then ack.
 * A conflict, an invalid body or a failed receipt write is retried; the broker moves it to
 * the dead-letter queue after the final attempt. No WhatsApp content is read or logged.
 */
export async function consumeMessages(
  messages: readonly QueueMessage[],
  receipts: ReceiptWriter,
  logger: Logger = defaultLogger,
): Promise<void> {
  for (const message of messages) {
    const parsed = parseEvent(message.body)
    if (!parsed.ok) {
      logger.warn('queue_message_invalid', { code: parsed.code, attempt: message.attempts })
      retryOrExhaust(message, logger)
      continue
    }

    let digest: string
    try {
      digest = await digestHex(message.body)
    } catch {
      logger.warn('queue_digest_failed', { attempt: message.attempts })
      retryOrExhaust(message, logger)
      continue
    }

    try {
      const result = await receipts.record({
        id: parsed.value.id,
        digest,
        event: parsed.value.event,
        itemCount: parsed.value.itemCount,
      })
      if (result === 'conflict') {
        logger.warn('event_conflict', { attempt: message.attempts })
        retryOrExhaust(message, logger)
        continue
      }
      message.ack()
      logger.info(result === 'recorded' ? 'event_delivered' : 'event_duplicate', {
        name: parsed.value.event, items: parsed.value.itemCount,
      })
    } catch {
      logger.warn('receipt_failed', { attempt: message.attempts })
      retryOrExhaust(message, logger)
    }
  }
}
