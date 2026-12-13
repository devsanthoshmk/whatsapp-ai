import { MAX_REPLY_CHARS } from './config.ts'
import type { ServiceFetcher } from './types.ts'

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

const MAX_RESPONSE_BYTES = 16 * 1024
const encoder = new TextEncoder()

/** Only these fixed bridge error codes may reach a log field. */
const RELAY_ERRORS: ReadonlySet<string> = new Set([
  'whatsapp_unavailable',
  'session_changed',
  'session_required',
  'outcome_unknown',
  'idempotency_conflict',
  'idempotency_key_required',
  'mutations_disabled',
  'operation_not_allowed',
  'command_store_full',
  'link_unavailable',
  'link_closed',
  'link_error',
  'link_timeout',
  'unauthorized',
  'invalid_input',
])

/** The relay accepts only the same 64-hex key the queue Worker already holds. */
export function normalizeRelayKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  const unquoted = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed
  return /^[0-9a-f]{64}$/.test(unquoted) ? unquoted : undefined
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function deriveCallerToken(secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('v1.caller')))
}

/** Separate proof that the caller is the work Worker, not a read-only relay client. */
export async function deriveWorkToken(secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('v1.work')))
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

function errorCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null) {
      const value = (parsed as Record<string, unknown>).error
      if (typeof value === 'string' && RELAY_ERRORS.has(value)) return value
    }
  } catch {
    // A non-JSON relay body is reported by status only, never logged verbatim.
  }
  return undefined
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

/** Read at most `maxBytes` without buffering an unbounded upstream body. */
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
      const [caller, work] = await Promise.all([
        deriveCallerToken(key),
        deriveWorkToken(key),
      ])
      let response: Response
      try {
        response = await fetcher.fetch('https://relay/work/v1/operations/messages.text', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + caller,
            'x-work-caller': work,
            'content-type': 'application/json',
            'x-bridge-session-id': target.sessionId,
            'idempotency-key': target.idempotencyKey,
          },
          body: JSON.stringify({ jid: target.jid, text: target.text }),
        })
      } catch {
        return { kind: 'retry', code: 'relay_unreachable' }
      }

      const body = await readBounded(response, MAX_RESPONSE_BYTES).catch(() => '')
      const code = errorCode(body)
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
