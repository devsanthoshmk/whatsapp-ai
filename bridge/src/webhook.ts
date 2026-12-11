import type { Store } from './store.js'
import { createHmac } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export function signature(secret: string, timestamp: string, id: string, body: string) {
  return createHmac('sha256', secret).update(`v1.${timestamp}.${id}.${body}`).digest('hex')
}

export async function deliverEvents(store: Store, url: URL | string, secret: string, signal: AbortSignal, fetcher = fetch, untilEmpty = false) {
  while (!signal.aborted) {
    const event = store.nextEvent()
    if (!event) {
      if (untilEmpty && !store.pending()) return
      await delay(1000, undefined, { signal })
      continue
    }
    const timestamp = String(Math.floor(Date.now() / 1000))
    let accepted = false
    try {
      const response = await fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: {
          'content-type': 'application/json',
          'x-bridge-timestamp': timestamp,
          'x-bridge-event-id': event.id,
          'x-bridge-signature': signature(secret, timestamp, event.id, event.body),
        },
        body: event.body,
      })
      accepted = response.ok
      await response.body?.cancel()
    } catch {
      if (signal.aborted) return
    }
    if (accepted) store.acknowledge(event.id)
    else {
      const attempts = event.attempts + 1
      const wait = Math.min(300000, 1000 * 2 ** Math.min(attempts, 9))
      store.retryEvent(event.id, attempts, Date.now() + wait + Math.floor(Math.random() * 1000))
    }
  }
}
