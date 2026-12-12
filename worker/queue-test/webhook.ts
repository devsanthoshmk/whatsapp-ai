const MAX_BODY_BYTES = 120 * 1024
const MAX_CLOCK_SKEW_SECONDS = 300
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type QueueBytes = ArrayBuffer | Uint8Array<ArrayBuffer>

export interface LiveUpsert {
  id: string
  messageCount: number
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseLiveUpsert(raw: QueueBytes): LiveUpsert | undefined {
  try {
    const envelope: unknown = JSON.parse(decoder.decode(raw))
    if (!isRecord(envelope) || envelope.version !== 1 || envelope.event !== 'messages.upsert' ||
      typeof envelope.id !== 'string' || !isEventId(envelope.id) ||
      typeof envelope.receivedAt !== 'number' || !Number.isSafeInteger(envelope.receivedAt) ||
      (envelope.sessionId !== undefined && typeof envelope.sessionId !== 'string') ||
      !isRecord(envelope.data) || envelope.data.type !== 'notify' ||
      !Array.isArray(envelope.data.messages) || envelope.data.messages.length === 0 ||
      !envelope.data.messages.every(message => isRecord(message) && isRecord(message.key) &&
        typeof message.key.id === 'string' && message.key.id.length > 0)) {
      return
    }
    return { id: envelope.id, messageCount: envelope.data.messages.length }
  } catch {
    return
  }
}

function isEventId(id: string): boolean {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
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
): Promise<Response> {
  if (new URL(request.url).pathname !== '/events') return new Response(null, { status: 404 })
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return new Response(null, { status: 503 })

  const timestamp = request.headers.get('x-bridge-timestamp') ?? ''
  const id = request.headers.get('x-bridge-event-id') ?? ''
  const signature = request.headers.get('x-bridge-signature') ?? ''
  if (!/^\d{10}$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS ||
    !isEventId(id) || !/^[0-9a-f]{64}$/.test(signature)) {
    return new Response(null, { status: 401 })
  }

  const raw = await readBoundedBody(request.body, MAX_BODY_BYTES).catch(() => null)
  if (raw === undefined) return new Response(null, { status: 413 })
  if (raw === null) return new Response(null, { status: 400 })

  if (!await verifySignedBytes(secret, `v1.${timestamp}.${id}.`, raw, signature)) {
    return new Response(null, { status: 401 })
  }

  const event = parseLiveUpsert(raw)
  if (!event || event.id !== id) return new Response(null, { status: 400 })

  try {
    await queue.send(new Uint8Array(raw), { contentType: 'bytes' })
    return new Response(null, { status: 202 })
  } catch {
    console.warn('queue_enqueue_failed')
    return new Response(null, { status: 503 })
  }
}
