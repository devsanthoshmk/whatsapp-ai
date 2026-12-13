import { DurableObject } from 'cloudflare:workers'
import {
  CALL_TIMEOUT_MS, HELLO_TIMEOUT_MS, MAX_CALL_BODY_BYTES, MAX_CALL_RESPONSE_BYTES, MAX_PENDING_CALLS,
  isRecord, linkToken, normalizeSecret, relayMutationOperations, relayMutationsEnabled,
  relayRequestAllowed, safeEqual, validIdempotencyKey, validRelayStatus,
} from './relay-protocol.ts'

export interface LinkEnv {
  WEBHOOK_KEY?: string
  WEBHOOK_SECRET?: string
  RELAY_MUTATIONS_ENABLED?: string
}

type Attachment = {
  authed: boolean
  sessionId?: string | null
  state?: string
  deadline?: number
}

type CallResult = { status: number; body: string | null }
type Pending = { socket: WebSocket; resolve: (value: CallResult) => void; timer: ReturnType<typeof setTimeout> }

const encoder = new TextEncoder()

function byteLength(value: string) {
  return encoder.encode(value).byteLength
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function attachment(socket: WebSocket): Attachment {
  const value = socket.deserializeAttachment()
  if (!isRecord(value)) return { authed: false }
  if (value.authed === true) {
    return {
      authed: true,
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
      state: typeof value.state === 'string' ? value.state : undefined,
    }
  }
  return { authed: false, deadline: typeof value.deadline === 'number' ? value.deadline : undefined }
}

/**
 * One hibernating WebSocket from the VM. The bridge authenticates with a hello frame derived
 * from the webhook key; callers reach it through the queue Worker, never directly.
 */
export class BridgeLink extends DurableObject<LinkEnv> {
  private readonly pending = new Map<string, Pending>()

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (path.endsWith('/link') && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return this.accept(request)
    }
    if (path.endsWith('/call') && request.method === 'POST') return this.call(request)
    if (path.endsWith('/presence') && request.method === 'GET') return json(this.presence())
    return new Response(null, { status: 404 })
  }

  private async accept(request: Request) {
    const sockets = this.ctx.getWebSockets()
    if (sockets.length >= 4) return new Response(null, { status: 503 })
    const unauthenticated = sockets.filter(socket => !attachment(socket).authed)
    if (unauthenticated.length >= 2) return new Response(null, { status: 503 })
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server)
    const deadline = Date.now() + HELLO_TIMEOUT_MS
    server.serializeAttachment({ authed: false, deadline } satisfies Attachment)
    await this.scheduleHelloAlarm(deadline)
    // The client offers the hello token as a subprotocol. Echo the selected protocol or the
    // handshake fails on clients that require the server to choose one of the offered values.
    const protocol = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',').map(value => value.trim()).find(value => value.startsWith('v1.hello.'))
    return new Response(null, {
      status: 101,
      webSocket: client,
      ...(protocol ? { headers: { 'sec-websocket-protocol': protocol } } : {}),
    })
  }

  private async scheduleHelloAlarm(deadline: number) {
    const existing = await this.ctx.storage.getAlarm()
    if (existing === null || deadline < existing) await this.ctx.storage.setAlarm(deadline)
  }

  private authenticated() {
    return this.ctx.getWebSockets().filter(socket => attachment(socket).authed)
  }

  private presence() {
    const socket = this.authenticated()[0]
    if (!socket) return { connected: false }
    const data = attachment(socket)
    return { connected: true, state: data.state ?? null, sessionId: data.sessionId ?? null }
  }

  private failPending(socket: WebSocket, error: string) {
    for (const [id, pending] of this.pending) {
      if (pending.socket !== socket) continue
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.resolve({ status: 503, body: JSON.stringify({ error }) })
    }
  }

  private async call(request: Request) {
    const secret = normalizeSecret(this.env.WEBHOOK_KEY ?? this.env.WEBHOOK_SECRET)
    if (!secret) return json({ error: 'link_unconfigured' }, 503)

    let input: unknown
    try {
      input = JSON.parse(await request.text())
    } catch {
      return json({ error: 'invalid_json' }, 400)
    }
    if (!isRecord(input) || typeof input.method !== 'string' || typeof input.path !== 'string' ||
      input.path.length > 128 ||
      !relayRequestAllowed(
        input.method, input.path, relayMutationsEnabled(this.env.RELAY_MUTATIONS_ENABLED),
      )) {
      return json({ error: 'operation_not_allowed' }, 403)
    }
    if (input.body !== undefined && input.body !== null &&
      (typeof input.body !== 'string' || byteLength(input.body) > MAX_CALL_BODY_BYTES)) {
      return json({ error: 'body_too_large' }, 413)
    }
    if (input.sessionId !== undefined && input.sessionId !== null &&
      (typeof input.sessionId !== 'string' || input.sessionId.length > 128)) {
      return json({ error: 'invalid_input' }, 400)
    }
    if (input.method === 'POST' && input.path.startsWith('/v1/operations/') &&
      (typeof input.sessionId !== 'string' || input.sessionId.length === 0)) {
      return json({ error: 'session_required' }, 428)
    }
    const operation = /^\/v1\/operations\/([a-z0-9.-]+)$/.exec(input.path)?.[1]
    const mutation = operation !== undefined && relayMutationOperations.has(operation)
    if (mutation && !validIdempotencyKey(input.idempotencyKey)) {
      return json({ error: 'idempotency_key_required' }, 400)
    }
    if (!mutation && input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      return json({ error: 'invalid_input' }, 400)
    }

    const socket = this.authenticated()[0]
    if (!socket) return json({ error: 'link_unavailable' }, 503)
    if (this.pending.size >= MAX_PENDING_CALLS) return json({ error: 'busy' }, 503)

    const id = crypto.randomUUID()
    const result = new Promise<CallResult>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ status: 504, body: JSON.stringify({ error: 'link_timeout' }) })
      }, CALL_TIMEOUT_MS)
      this.pending.set(id, { socket, resolve, timer })
    })

    try {
      socket.send(JSON.stringify({
        type: 'request',
        id,
        method: input.method,
        path: input.path,
        body: typeof input.body === 'string' ? input.body : null,
        sessionId: input.sessionId,
        idempotencyKey: mutation ? input.idempotencyKey : null,
      }))
    } catch {
      const pending = this.pending.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(id)
        pending.resolve({ status: 503, body: JSON.stringify({ error: 'link_unavailable' }) })
      }
    }

    const value = await result
    return new Response(value.body ?? 'null', {
      status: value.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message)
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(frame)) return

    const data = attachment(socket)
    if (!data.authed) {
      const secret = normalizeSecret(this.env.WEBHOOK_KEY ?? this.env.WEBHOOK_SECRET)
      const expected = secret ? await linkToken(secret, 'hello') : undefined
      if (!secret || !expected || frame.type !== 'hello' || typeof frame.token !== 'string' ||
        !safeEqual(frame.token, expected)) {
        socket.close(1008, 'unauthorized')
        return
      }
      for (const other of this.ctx.getWebSockets()) {
        if (other !== socket) other.close(1000, 'replaced')
      }
      socket.serializeAttachment({
        authed: true,
        sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null,
        state: typeof frame.state === 'string' ? frame.state : undefined,
      } satisfies Attachment)
      socket.send(JSON.stringify({ type: 'ready' }))
      return
    }

    if (frame.type !== 'response' || typeof frame.id !== 'string' || typeof frame.status !== 'number') return
    const pending = this.pending.get(frame.id)
    if (!pending || pending.socket !== socket) return
    this.pending.delete(frame.id)
    clearTimeout(pending.timer)
    const body = typeof frame.body === 'string' ? frame.body : null
    if (!validRelayStatus(frame.status) ||
      (body !== null && byteLength(body) > MAX_CALL_RESPONSE_BYTES)) {
      pending.resolve({ status: 502, body: JSON.stringify({ error: 'invalid_response' }) })
      return
    }
    pending.resolve({ status: frame.status, body })
  }

  webSocketClose(socket: WebSocket) {
    if (attachment(socket).authed) this.failPending(socket, 'link_closed')
  }

  webSocketError(socket: WebSocket) {
    if (attachment(socket).authed) this.failPending(socket, 'link_error')
  }

  async alarm() {
    const now = Date.now()
    let next: number | undefined
    for (const socket of this.ctx.getWebSockets()) {
      const data = attachment(socket)
      if (data.authed) continue
      if (data.deadline === undefined) {
        socket.close(1008, 'hello_timeout')
        continue
      }
      if (data.deadline <= now) socket.close(1008, 'hello_timeout')
      else if (next === undefined || data.deadline < next) next = data.deadline
    }
    if (next !== undefined) await this.ctx.storage.setAlarm(next)
  }
}
