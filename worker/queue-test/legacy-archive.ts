import { isRecord, readBoundedBody, verifySignedBytes } from './webhook.ts'

export const ARCHIVE_PATH = '/bridge/v2/archive'
const ORIGINAL_ARCHIVE_URL = `https://whatsapp-ai-worker.sanpro.workers.dev${ARCHIVE_PATH}`
const MAX_BYTES = 32 * 1024
const MAX_EVENTS = 50
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

interface ArchivedMessage {
  eventId: string
  timestampMs: number
}

interface ArchiveDelivery {
  instanceId: string
  messages: ArchivedMessage[]
}

interface ArchiveQueue {
  sendBatch(messages: MessageSendRequest<Uint8Array<ArrayBuffer>>[]): Promise<unknown>
}

function parseArchive(raw: ArrayBuffer): ArchiveDelivery | undefined {
  try {
    const body: unknown = JSON.parse(decoder.decode(raw))
    if (!isRecord(body) || typeof body.instanceId !== 'string' ||
      body.instanceId.length === 0 || body.instanceId.length > 256 ||
      !Array.isArray(body.events) || body.events.length > MAX_EVENTS) return

    const messages = new Map<string, ArchivedMessage>()
    for (const event of body.events) {
      if (!isRecord(event) || event.eventType !== 'messages.upsert' || event.fromMe !== false ||
        !isRecord(event.payload) || event.payload.upsertType !== 'notify') continue
      if (typeof event.id !== 'string' || event.id.length === 0 || event.id.length > 256 ||
        typeof event.timestampMs !== 'number' || !Number.isSafeInteger(event.timestampMs) || event.timestampMs < 0) return
      if (!messages.has(event.id)) {
        messages.set(event.id, { eventId: event.id, timestampMs: event.timestampMs })
      }
    }

    return { instanceId: body.instanceId, messages: [...messages.values()] }
  } catch {
    return
  }
}

async function encodeEvent(instanceId: string, message: ArchivedMessage): Promise<Uint8Array<ArrayBuffer>> {
  const scope = encoder.encode(JSON.stringify(['legacy-v2-archive', instanceId, message.eventId]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', scope), 0, 16)
  digest[6] = (digest[6] & 0x0f) | 0x80
  digest[8] = (digest[8] & 0x3f) | 0x80
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  return encoder.encode(JSON.stringify({
    version: 1,
    id,
    event: 'messages.upsert',
    receivedAt: message.timestampMs,
    data: { type: 'notify', messages: [{ key: { id } }] },
  }))
}

export async function forwardArchive(
  request: Request,
  secret: string | undefined,
  queue: ArchiveQueue,
  upstreamFetch: typeof fetch = fetch,
): Promise<Response> {
  if (new URL(request.url).pathname !== ARCHIVE_PATH) return new Response(null, { status: 404 })
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (!secret) return new Response(null, { status: 503 })
  const encoding = request.headers.get('content-encoding')
  if (encoding && encoding.trim().toLowerCase() !== 'identity') return new Response(null, { status: 415 })

  const timestamp = request.headers.get('x-webhook-timestamp') ?? ''
  const signature = request.headers.get('x-webhook-signature') ?? ''
  if (!/^\d{13}$/.test(timestamp) ||
    Math.abs(Date.now() - Number(timestamp)) > MAX_CLOCK_SKEW_MS ||
    !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) return new Response(null, { status: 401 })

  const raw = await readBoundedBody(request.body, MAX_BYTES).catch(() => null)
  if (raw === undefined) return new Response(null, { status: 413 })
  if (raw === null) return new Response(null, { status: 400 })
  if (!await verifySignedBytes(secret, `v2\nPOST\n${ARCHIVE_PATH}\n${timestamp}\n`, raw, signature.slice(7))) {
    return new Response(null, { status: 401 })
  }

  const archive = parseArchive(raw)
  if (!archive) return new Response(null, { status: 400 })

  let upstream: Response
  try {
    upstream = await upstreamFetch(ORIGINAL_ARCHIVE_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: {
        'content-type': request.headers.get('content-type') ?? 'application/json',
        'x-webhook-timestamp': timestamp,
        'x-webhook-signature': signature,
      },
      body: raw,
    })
  } catch {
    console.warn('archive_upstream_unavailable')
    return new Response(null, { status: 502 })
  }

  if (!upstream.ok || archive.messages.length === 0) return upstream

  try {
    const messages = await Promise.all(archive.messages.map(async message => ({
      body: await encodeEvent(archive.instanceId, message),
      contentType: 'bytes' as const,
    })))
    await queue.sendBatch(messages)
    console.info('archive_queue_accepted', messages.length)
    return upstream
  } catch {
    void upstream.body?.cancel().catch(() => {})
    console.warn('archive_queue_enqueue_failed')
    return new Response(null, { status: 503 })
  }
}
