import { createHmac } from 'node:crypto'

/**
 * Operations the relay may execute. Keep in sync with
 * `worker/queue-test/relay-protocol.ts` and the contract in `docs/bridge.md`.
 *
 * `groups.create`, `messages.react` and `messages.text` are allowlisted but additionally gated by
 * RELAY_MUTATIONS_ENABLED (default false), so the deployed read-only relay refuses them until
 * an operator enables the mutation gate on both sides. Every other mutation and media download
 * is deliberately absent so the relay cannot burn the VM egress ledger.
 */
export const relayOperations: ReadonlySet<string> = new Set([
  'account.blocklist',
  'account.bot-list',
  'account.new-chat-cap',
  'account.privacy',
  'account.reachout-timelock',
  'business.catalog',
  'business.collections',
  'business.order-details',
  'channels.admin-count',
  'channels.invite-metadata',
  'channels.metadata',
  'channels.subscribers',
  'communities.groups',
  'communities.invite-code',
  'communities.invite-info',
  'communities.list',
  'communities.metadata',
  'communities.requests',
  'contacts.business',
  'contacts.disappearing',
  'contacts.lookup',
  'contacts.picture',
  'contacts.status',
  'groups.create',
  'groups.invite-code',
  'groups.invite-info',
  'groups.list',
  'groups.metadata',
  'groups.requests',
  'messages.react',
  'messages.text',
])

export const relayMutationOperations: ReadonlySet<string> = new Set([
  'groups.create',
  'messages.react',
  'messages.text',
])

export type LinkStatus = { connected: boolean; lastError: string | null }

export function linkToken(secret: string, purpose: 'hello' | 'caller') {
  return createHmac('sha256', secret).update('v1.' + purpose).digest('hex')
}

export function relayRequestAllowed(method: string, path: string, mutationsEnabled = false) {
  if (method === 'GET' && path === '/v1/status') return true
  if (method !== 'POST') return false
  const match = /^\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)
  if (!match || !relayOperations.has(match[1])) return false
  if (relayMutationOperations.has(match[1]) && !mutationsEnabled) return false
  return true
}

type SocketEvent = { data?: unknown; code?: number; reason?: string }
type Socket = {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: SocketEvent) => void): void
}
type SocketConstructor = new (url: string, protocols?: string[]) => Socket

type RequestInit = {
  method: string
  headers?: Record<string, string>
  body?: string
}

export type ApiRequest = (
  path: string, init: RequestInit, sessionId: string | null,
) => Promise<Response>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function createLink({ url, secret, status, sessionId, request, mutationsEnabled = false }: {
  url: URL
  secret: string
  status: () => string
  sessionId: () => string | undefined
  request: ApiRequest
  mutationsEnabled?: boolean
}) {
  const hello = linkToken(secret, 'hello')
  const SocketImplementation = (globalThis as { WebSocket?: SocketConstructor }).WebSocket
  let socket: Socket | undefined
  let connected = false
  let lastError: string | null = null
  let delay = 1000
  let timer: NodeJS.Timeout | undefined
  let readyTimer: NodeJS.Timeout | undefined
  let stopped = false

  function schedule(reason: string) {
    lastError = reason
    connected = false
    if (stopped || timer) return
    const wait = delay
    delay = Math.min(delay * 2, 30000)
    timer = setTimeout(() => {
      timer = undefined
      connect()
    }, wait)
    timer.unref()
  }

  function sendOn(target: Socket | undefined, frame: unknown) {
    if (!target) return
    try {
      target.send(JSON.stringify(frame))
    } catch {
      retry(target, 'send_failed')
    }
  }

  async function handle(frame: Record<string, unknown>, source: Socket) {
    if (typeof frame.id !== 'string' || frame.id.length > 128) return
    const method = typeof frame.method === 'string' ? frame.method : ''
    const path = typeof frame.path === 'string' ? frame.path : ''
    const operation = /^\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)?.[1]
    const mutation = operation !== undefined && relayMutationOperations.has(operation)
    if (!relayRequestAllowed(method, path, mutationsEnabled)) {
      // Distinguish a known mutation blocked only by the gate from an operation outside the
      // allowlist, so the caller can tell "turn the gate on" from "never allowed".
      const error = mutation && method === 'POST' && !mutationsEnabled
        ? 'mutations_disabled'
        : 'operation_not_allowed'
      sendOn(source, {
        type: 'response', id: frame.id, status: 403, body: JSON.stringify({ error }),
      })
      return
    }
    const idempotencyKey = typeof frame.idempotencyKey === 'string' ? frame.idempotencyKey : ''
    if (mutation && !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
      sendOn(source, { type: 'response', id: frame.id, status: 400, body: '{"error":"idempotency_key_required"}' })
      return
    }
    const expected = typeof frame.sessionId === 'string' && frame.sessionId.length > 0 &&
      frame.sessionId.length <= 128 ? frame.sessionId : null
    const body = typeof frame.body === 'string' ? frame.body : undefined
    try {
      const response = await request(path, {
        method,
        body,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(mutation ? { 'idempotency-key': idempotencyKey } : {}),
        },
      }, expected)
      const text = await response.text()
      sendOn(source, { type: 'response', id: frame.id, status: response.status, body: text })
    } catch {
      sendOn(source, { type: 'response', id: frame.id, status: 502, body: '{"error":"upstream_error"}' })
    }
  }

  function onMessage(event: SocketEvent, source: Socket) {
    if (typeof event.data !== 'string') return
    let frame: unknown
    try {
      frame = JSON.parse(event.data)
    } catch {
      return
    }
    if (!isRecord(frame)) return
    if (frame.type === 'ready') {
      clearTimeout(readyTimer)
      readyTimer = undefined
      connected = true
      delay = 1000
      lastError = null
      return
    }
    if (frame.type === 'request') void handle(frame, source)
  }

  function retry(current: Socket, reason: string) {
    if (socket !== current) return
    socket = undefined
    connected = false
    clearTimeout(readyTimer)
    readyTimer = undefined
    try {
      current.close(1000, 'retry')
    } catch {
      // The socket is already gone.
    }
    schedule(reason)
  }

  function connect() {
    if (stopped) return
    if (!SocketImplementation) {
      schedule('websocket_unavailable')
      return
    }
    let current: Socket
    try {
      current = new SocketImplementation(url.toString(), ['v1.hello.' + hello])
    } catch {
      schedule('connect_failed')
      return
    }
    socket = current
    current.addEventListener('open', () => {
      if (socket !== current || stopped) return
      try {
        current.send(JSON.stringify({
          type: 'hello',
          token: hello,
          sessionId: sessionId() ?? null,
          state: status(),
        }))
      } catch {
        retry(current, 'send_failed')
        return
      }
      readyTimer = setTimeout(() => {
        if (socket !== current || connected || stopped) return
        retry(current, 'ready_timeout')
      }, 10_000)
      readyTimer.unref()
    })
    current.addEventListener('message', event => {
      if (socket === current && !stopped) onMessage(event, current)
    })
    current.addEventListener('error', () => {
      retry(current, 'socket_error')
    })
    current.addEventListener('close', () => {
      if (socket !== current) return
      socket = undefined
      clearTimeout(readyTimer)
      readyTimer = undefined
      if (!connected) lastError ??= 'socket_closed'
      connected = false
      schedule(lastError ?? 'socket_closed')
    })
  }

  connect()

  return {
    status: (): LinkStatus => ({ connected, lastError }),
    stop() {
      stopped = true
      connected = false
      clearTimeout(timer)
      timer = undefined
      clearTimeout(readyTimer)
      readyTimer = undefined
      const current = socket
      socket = undefined
      try {
        current?.close(1000, 'shutdown')
      } catch {
        // The socket is already gone.
      }
    },
  }
}
