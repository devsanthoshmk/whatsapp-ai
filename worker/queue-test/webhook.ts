const MAX_BODY_BYTES = 120 * 1024
const MAX_CLOCK_SKEW_SECONDS = 300
const encoder = new TextEncoder()

export { isEventId, isRecord, parseEvent } from './events.ts'
export type { QueueBytes } from './events.ts'
import { isEventId, parseEvent } from './events.ts'
import { logger as defaultLogger } from './observability.ts'
import type { Logger } from './observability.ts'

export const MAX_EVENT_BODY_BYTES = MAX_BODY_BYTES

export type RejectionCode =
  | 'unconfigured'
  | 'bad_timestamp'
  | 'bad_event_id'
  | 'bad_signature'
  | 'body_too_large'
  | 'invalid_body'
  | 'invalid_envelope'
  | 'unknown_event'
  | 'invalid_shape'
  | 'forbidden_payload'
  | 'event_id_mismatch'
  | 'enqueue_failed'

function noContent(status: number, headers?: Record<string, string>): Response {
  return new Response(null, { status, ...(headers ? { headers } : {}) })
}

function reject(logger: Logger, code: RejectionCode, status: number): Response {
  logger.warn('event_rejected', { code, status })
  return noContent(status)
}

export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null, maxBytes: number,
): Promise<ArrayBuffer | undefined> {
  if (!body) return new ArrayBuffer(0)

  const reader = body.getReader()
  const bytes = new Uint8Array(maxBytes)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return bytes.buffer.slice(0, length)
      if (value.byteLength > maxBytes - length) {
        await reader.cancel().catch(() => {})
        return
      }
      bytes.set(value, length)
      length += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
}

export async function verifySignedBytes(
  secret: string, signedPrefix: string, raw: ArrayBuffer, signature: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false
  const prefix = encoder.encode(signedPrefix)
  const signed = new Uint8Array(prefix.byteLength + raw.byteLength)
  signed.set(prefix)
  signed.set(new Uint8Array(raw), prefix.byteLength)
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  )
  const expected = new Uint8Array(32)
  for (let i = 0; i < expected.length; i++) {
    expected[i] = Number.parseInt(signature.slice(i * 2, i * 2 + 2), 16)
  }
  return crypto.subtle.verify('HMAC', key, expected, signed)
}

export async function acceptWebhook(
  request: Request,
  secret: string | undefined,
  queue: { send(raw: Uint8Array<ArrayBuffer>, options: QueueSendOptions): Promise<unknown> },
  logger: Logger = defaultLogger,
  onAcceptedUpsert?: (raw: ArrayBuffer, count: number) => void,
): Promise<Response> {
  if (new URL(request.url).pathname !== '/events') return noContent(404)
  if (request.method !== 'POST') return noContent(405, { Allow: 'POST' })
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return reject(logger, 'unconfigured', 503)

  const timestamp = request.headers.get('x-bridge-timestamp') ?? ''
  const id = request.headers.get('x-bridge-event-id') ?? ''
  const signature = request.headers.get('x-bridge-signature') ?? ''
  if (!/^\d{10}$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) {
    return reject(logger, 'bad_timestamp', 401)
  }
  if (!isEventId(id)) return reject(logger, 'bad_event_id', 401)
  if (!/^[0-9a-f]{64}$/.test(signature)) return reject(logger, 'bad_signature', 401)

  const raw = await readBoundedBody(request.body, MAX_BODY_BYTES).catch(() => null)
  if (raw === undefined) return reject(logger, 'body_too_large', 413)
  if (raw === null) return reject(logger, 'invalid_body', 400)

  if (!await verifySignedBytes(secret, `v1.${timestamp}.${id}.`, raw, signature)) {
    return reject(logger, 'bad_signature', 401)
  }

  const parsed = parseEvent(raw)
  if (!parsed.ok) return reject(logger, parsed.code, 400)
  if (parsed.value.id !== id) return reject(logger, 'event_id_mismatch', 400)

  // Queue.send may transfer its buffer. Keep the authenticated original for early handoff.
  const early = parsed.value.event === 'messages.upsert' && onAcceptedUpsert
  const bytes = raw.byteLength
  try {
    await queue.send(new Uint8Array(early ? raw.slice(0) : raw), { contentType: 'bytes' })
  } catch {
    return reject(logger, 'enqueue_failed', 503)
  }
  if (early) {
    try { early(raw, parsed.value.itemCount) } catch { /* The queued copy owns recovery. */ }
  }
  logger.info('event_accepted', {
    name: parsed.value.event, items: parsed.value.itemCount, bytes,
  })
  return noContent(202)
}
