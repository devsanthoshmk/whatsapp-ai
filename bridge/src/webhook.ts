import { createHmac, randomUUID } from 'node:crypto'
import { encode } from './store.js'

export function signature(secret: string, timestamp: string, id: string, body: string) {
  return createHmac('sha256', secret).update(`v1.${timestamp}.${id}.${body}`).digest('hex')
}

export function createWebhook(url: URL, secret: string, fetcher = fetch) {
  const controller = new AbortController()
  const active = new Set<Promise<void>>()
  let accepted = 0
  let failed = 0
  let dropped = 0

  async function send(id: string, body: string) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    try {
      const response = await fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        headers: {
          'content-type': 'application/json',
          'x-bridge-timestamp': timestamp,
          'x-bridge-event-id': id,
          'x-bridge-signature': signature(secret, timestamp, id, body),
        },
        body,
      })
      if (response.ok) accepted++
      else failed++
      await response.body?.cancel().catch(() => {})
    } catch {
      failed++
    }
  }

  return {
    publish(event: string, data: unknown, sessionId?: string, fallbackData?: unknown) {
      if (controller.signal.aborted || active.size >= 8) {
        dropped++
        return
      }
      const id = randomUUID()
      const receivedAt = Date.now()
      let body: string
      try {
        body = encode({ version: 1, id, event, receivedAt, sessionId, data })
      } catch {
        dropped++
        return
      }
      if (Buffer.byteLength(body) > 120 * 1024) {
        if (fallbackData === undefined) {
          dropped++
          return
        }
        try {
          body = encode({ version: 1, id, event, receivedAt, sessionId, data: fallbackData })
        } catch {
          dropped++
          return
        }
        if (Buffer.byteLength(body) > 120 * 1024) {
          dropped++
          return
        }
      }
      const delivery = send(id, body).finally(() => { active.delete(delivery) })
      active.add(delivery)
    },
    status: () => ({ inFlight: active.size, accepted, failed, dropped }),
    async stop() {
      controller.abort()
      await Promise.all(active)
    },
  }
}
