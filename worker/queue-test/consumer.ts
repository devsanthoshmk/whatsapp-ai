import { parseEvent } from './events.ts'
import type { QueueBytes } from './events.ts'
import { normalizeForWork } from './handoff.ts'
import type { HandoffEnvelope } from './handoff.ts'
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

export interface WorkHandoffResult {
  ok: boolean
  status: number
  code?: string
  jobs: number
  /** A live claim may still own a job; wait past its lease before retrying. */
  retryAfterSeconds?: number
}

/** The Phase 3 handoff over the WORK service binding. Absent means receipt-only behavior. */
export interface WorkHandoff {
  handoff(envelope: HandoffEnvelope): Promise<WorkHandoffResult>
}

export interface QueueMessage {
  readonly body: QueueBytes
  readonly attempts: number
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export async function digestHex(raw: QueueBytes): Promise<string> {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  const view = new Uint8Array(bytes.byteLength)
  view.set(bytes)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', view))
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
}

function retryOrExhaust(
  message: QueueMessage, logger: Logger, delaySeconds?: number,
): void {
  if (delaySeconds !== undefined) message.retry({ delaySeconds })
  else message.retry()
  if (message.attempts >= MAX_DELIVERY_ATTEMPTS) {
    logger.warn('event_retry_exhausted', { attempt: message.attempts })
  }
}

/**
 * Event-agnostic consumer: validate the envelope, write one durable receipt, hand the
 * normalized envelope to Phase 3 when the WORK binding exists, then ack. A conflict, an
 * invalid body, a failed receipt write or a failed handoff is retried; the broker moves it to
 * the dead-letter queue after the final attempt. No WhatsApp content is read or logged.
 */
export async function consumeMessages(
  messages: readonly QueueMessage[],
  receipts: ReceiptWriter,
  work?: WorkHandoff,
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

      let jobs: number | undefined
      if (work) {
        const normalized = await normalizeForWork(message.body, parsed.value.itemCount)
        if (!normalized.ok) {
          logger.warn('work_envelope_invalid', {
            code: normalized.code, attempt: message.attempts,
          })
          retryOrExhaust(message, logger)
          continue
        }
        let failed: WorkHandoffResult | null = null
        let retryAfterSeconds: number | undefined
        let handedOff = 0
        for (const envelope of normalized.values) {
          try {
            const handoff = await work.handoff(envelope)
            if (!handoff.ok) {
              // A failed chunk does not strand later chunks. Every chunk is attempted, the
              // delivery is retried, and already-admitted chunks replay their stored outcome
              // instead of creating jobs or calling the model again.
              failed ??= handoff
              if (handoff.retryAfterSeconds !== undefined &&
                handoff.retryAfterSeconds > (retryAfterSeconds ?? 0)) {
                retryAfterSeconds = handoff.retryAfterSeconds
                failed = handoff
              }
              continue
            }
            handedOff += handoff.jobs
          } catch {
            failed ??= { ok: false, status: 0, jobs: 0 }
          }
        }
        if (failed) {
          logger.warn('work_handoff_failed', {
            status: failed.status, code: failed.code, attempt: message.attempts,
          })
          retryOrExhaust(message, logger, retryAfterSeconds)
          continue
        }
        jobs = handedOff
      }

      message.ack()
      logger.info(result === 'recorded' ? 'event_delivered' : 'event_duplicate', {
        name: parsed.value.event,
        items: parsed.value.itemCount,
        ...(jobs === undefined ? {} : { jobs }),
      })
    } catch {
      logger.warn('receipt_failed', { attempt: message.attempts })
      retryOrExhaust(message, logger)
    }
  }
}
