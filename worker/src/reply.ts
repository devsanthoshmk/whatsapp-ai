import { MAX_REPLY_CHARS } from './config.ts'
import {
  normalizeRelayKey, postToWorkRelay, relayErrorCode,
} from './relay.ts'
import type { ServiceFetcher } from './types.ts'

export { deriveCallerToken, deriveWorkToken, normalizeRelayKey } from './relay.ts'

export interface ReplyTarget {
  jid: string
  text: string
  sessionId: string
  idempotencyKey: string
}

export type ReplyResult =
  | { kind: 'sent'; messageId: string | null }
  | { kind: 'retry'; code: string }
  | { kind: 'gate_closed'; code: string }
  | { kind: 'stopped'; code: string }

export interface ReplySender {
  send(target: ReplyTarget): Promise<ReplyResult>
}

/**
 * Compose the outbound text. Newlines are preserved; other control characters are dropped,
 * blank runs are collapsed and the result is capped. An empty result is a hard failure so a
 * job never reports `ready` with nothing to send.
 */
export function composeReply(raw: string): string | null {
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  const collapsed = normalized.replace(/\n{3,}/g, '\n\n').trim()
  if (!collapsed) return null
  return collapsed.slice(0, MAX_REPLY_CHARS).trim() || null
}

function replyMessageId(body: string): { valid: boolean; messageId: string | null } {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return { valid: false, messageId: null }
    const record = parsed as Record<string, unknown>
    if (!('result' in record)) return { valid: false, messageId: null }
    const result = record.result
    if (result === null) return { valid: true, messageId: null }
    if (typeof result !== 'object') return { valid: false, messageId: null }
    const key = (result as Record<string, unknown>).key
    if (typeof key !== 'object' || key === null) return { valid: true, messageId: null }
    const id = (key as Record<string, unknown>).id
    return {
      valid: true,
      messageId: typeof id === 'string' && id.length > 0 && id.length <= 512 ? id : null,
    }
  } catch {
    return { valid: false, messageId: null }
  }
}

/**
 * One relay call through the queue Worker's private mutation route. The stable
 * `Idempotency-Key` is stored on the job, so a retry after a transient 503 reuses the same
 * key and an already-completed send replays instead of sending again.
 */
export function createRelaySender(
  fetcher: ServiceFetcher | undefined, callerKey: string | undefined,
): ReplySender | null {
  const key = normalizeRelayKey(callerKey)
  if (!fetcher || !key) return null
  return {
    async send(target) {
      const response = await postToWorkRelay(fetcher, key, {
        path: '/work/v1/operations/messages.text',
        body: JSON.stringify({ jid: target.jid, text: target.text }),
        sessionId: target.sessionId,
        idempotencyKey: target.idempotencyKey,
      })
      if (response.kind === 'unreachable') return { kind: 'retry', code: 'relay_unreachable' }

      const body = response.body
      const code = relayErrorCode(body)
      if (response.status === 200) {
        const parsed = replyMessageId(body)
        if (!parsed.valid) return { kind: 'stopped', code: 'outcome_unknown' }
        return { kind: 'sent', messageId: parsed.messageId }
      }
      if (response.status === 503 || response.status === 429) {
        return { kind: 'retry', code: code ?? 'whatsapp_unavailable' }
      }
      if (response.status === 403 && code === 'mutations_disabled') {
        return { kind: 'gate_closed', code: 'mutations_disabled' }
      }
      if (response.status === 403) return { kind: 'stopped', code: 'operation_not_allowed' }
      if (response.status === 401) return { kind: 'stopped', code: 'relay_unauthorized' }
      if (response.status === 428) return { kind: 'stopped', code: 'session_required' }
      if (response.status === 409) {
        if (code === 'session_changed' || code === 'outcome_unknown' ||
          code === 'idempotency_conflict') {
          return { kind: 'stopped', code }
        }
        return { kind: 'stopped', code: 'relay_conflict' }
      }
      if (response.status === 502 || response.status === 504) {
        return { kind: 'stopped', code: 'outcome_unknown' }
      }
      return { kind: 'stopped', code: 'relay_' + response.status }
    },
  }
}
