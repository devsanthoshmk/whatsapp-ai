import { isRecord } from './events.ts'
import type { WorkHandoff, WorkHandoffResult } from './consumer.ts'
import type { HandoffEnvelope } from './handoff.ts'

export const WORK_TIMEOUT_MS = 25_000
export const MAX_WORK_RESPONSE_BYTES = 8 * 1024
/** A work_incomplete handoff may be blocked by a live 60-second job lease. */
export const WORK_INCOMPLETE_RETRY_SECONDS = 30
export const WORK_RESOURCE_RETRY_SECONDS = 3_600

/**
 * Only these fixed codes may leave the work Worker and reach a log line. An arbitrary
 * upstream string is replaced with `work_rejected`, so neither SQL nor payload text can leak.
 */
const WORK_CODES: ReadonlySet<string> = new Set([
  'body_too_large',
  'daily_ai_cap',
  'daily_cap',
  'daily_d1_cap',
  'internal',
  'pi_resource_budget',
  'invalid_envelope',
  'invalid_json',
  'invalid_shape',
  'session_missing',
  'work_incomplete',
  'work_unreachable',
])

function fixedCode(value: unknown): string | undefined {
  return typeof value === 'string' && WORK_CODES.has(value) ? value : undefined
}

/** Read at most `maxBytes` so a broken upstream cannot buffer an unbounded body. */
async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const room = maxBytes - length
      if (room <= 0) {
        await reader.cancel().catch(() => {})
        break
      }
      const slice = value.byteLength > room ? value.subarray(0, room) : value
      chunks.push(slice)
      length += slice.byteLength
      if (slice.byteLength < value.byteLength) {
        await reader.cancel().catch(() => {})
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(bytes)
}

/**
 * The Phase 3 handoff. The normalized envelope carries no credentials and is already bounded
 * by the queue validator; a non-2xx response or an unreadable body is a retryable handoff
 * failure, never an ack. A missing binding means receipt-only behavior, as before this slice.
 */
export function createWorkClient(fetcher: Fetcher | undefined): WorkHandoff | undefined {
  if (!fetcher) return undefined
  return {
    async handoff(envelope: HandoffEnvelope): Promise<WorkHandoffResult> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), WORK_TIMEOUT_MS)
      try {
        const response = await fetcher.fetch('https://work/v1/handoff', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(envelope),
          signal: controller.signal,
        })
        const text = await readBounded(response, MAX_WORK_RESPONSE_BYTES).catch(() => '')
        let value: unknown
        try {
          value = JSON.parse(text)
        } catch {
          value = undefined
        }
        const record = isRecord(value) ? value : undefined
        const accepted = record?.accepted === true
        const jobs = Array.isArray(record?.states) ? record.states.length : 0
        const code = fixedCode(record?.code)
        return {
          ok: response.ok && accepted,
          status: response.status,
          ...(code ? { code } : {}),
          jobs,
          ...(code === 'work_incomplete'
            ? { retryAfterSeconds: WORK_INCOMPLETE_RETRY_SECONDS }
            : code === 'pi_resource_budget' ? { retryAfterSeconds: WORK_RESOURCE_RETRY_SECONDS } : {}),
        }
      } catch {
        return { ok: false, status: 0, code: 'work_unreachable', jobs: 0 }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
