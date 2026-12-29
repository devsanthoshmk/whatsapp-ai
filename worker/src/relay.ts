import type { ServiceFetcher } from './types.ts'

/** The bridge caps a mutation receipt at 16 KiB; never buffer more than that from a relay. */
export const RELAY_MAX_RESPONSE_BYTES = 16 * 1024

const encoder = new TextEncoder()

/** Only these fixed bridge/relay error codes may reach a log field or a tool result. */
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

export function relayErrorCode(body: string): string | undefined {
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

/** Read at most `maxBytes` without buffering an unbounded upstream body. */
export async function readBounded(response: Response, maxBytes: number): Promise<string> {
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

export type RelayFetchResult =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'unreachable' }

/**
 * A single bounded POST through the queue's named `WorkRelayEntrypoint`. The caller and work
 * tokens are purpose-separated; the public read-only caller bearer can never authorize this.
 */
export async function postToWorkRelay(
  fetcher: ServiceFetcher, callerKey: string, request: {
    path: string
    body: string
    sessionId: string
    idempotencyKey: string
    signal?: AbortSignal
  },
): Promise<RelayFetchResult> {
  const [caller, work] = await Promise.all([
    deriveCallerToken(callerKey),
    deriveWorkToken(callerKey),
  ])
  try {
    const response = await fetcher.fetch('https://relay' + request.path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + caller,
        'x-work-caller': work,
        'content-type': 'application/json',
        'x-bridge-session-id': request.sessionId,
        'idempotency-key': request.idempotencyKey,
      },
      body: request.body,
      signal: request.signal,
    })
    return {
      kind: 'response',
      status: response.status,
      body: await readBounded(response, RELAY_MAX_RESPONSE_BYTES).catch(() => ''),
    }
  } catch {
    return { kind: 'unreachable' }
  }
}
