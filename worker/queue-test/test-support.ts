import { createHmac, randomUUID } from 'node:crypto'
import type { LogFields, Logger } from './observability.ts'

export const testSecret = 'a1'.repeat(32)

export interface EnvelopeOptions {
  id?: string
  event?: string
  receivedAt?: number
  sessionId?: string | null
  data?: unknown
}

export function envelope(event: string, data: unknown, options: EnvelopeOptions = {}) {
  const id = options.id ?? randomUUID()
  return {
    version: 1,
    id,
    event,
    receivedAt: options.receivedAt ?? Date.now(),
    ...(options.sessionId === undefined ? { sessionId: 'synthetic-test-session' } : options.sessionId === null ? {} : { sessionId: options.sessionId }),
    data,
  }
}

export function encode(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function signBody(
  secret: string, timestamp: string, id: string, body: string | Uint8Array,
): string {
  const hmac = createHmac('sha256', secret)
  hmac.update(`v1.${timestamp}.${id}.`)
  hmac.update(body)
  return hmac.digest('hex')
}

export interface SignedRequestOptions {
  id?: string
  timestamp?: string
  deliveredBody?: string | Uint8Array
  signature?: string
  method?: string
  path?: string
}

export function signedRequest(
  body: string | Uint8Array, options: SignedRequestOptions = {},
): Request {
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000))
  const id = options.id ?? randomUUID()
  return new Request(`https://queue-test.example${options.path ?? '/events'}`, {
    method: options.method ?? 'POST',
    headers: {
      'x-bridge-timestamp': timestamp,
      'x-bridge-event-id': id,
      'x-bridge-signature': options.signature ?? signBody(testSecret, timestamp, id, body),
    },
    body: options.deliveredBody ?? body,
  })
}

export interface CapturedLine {
  level: 'info' | 'warn'
  at: string
  fields: LogFields
}

export function capturingLogger(): { logger: Logger; lines: CapturedLine[] } {
  const lines: CapturedLine[] = []
  return {
    lines,
    logger: {
      info: (at, fields = {}) => { lines.push({ level: 'info', at, fields }) },
      warn: (at, fields = {}) => { lines.push({ level: 'warn', at, fields }) },
    },
  }
}

export const receivedEvents = {
  upsert: {
    event: 'messages.upsert',
    data: {
      type: 'notify',
      messages: [
        { key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'msg-one' } },
        { key: { remoteJid: 'b@s.whatsapp.net', fromMe: false, id: 'msg-two' } },
      ],
    },
    items: 2,
  },
  update: {
    event: 'messages.update',
    data: [
      { key: { remoteJid: 'a@s.whatsapp.net', id: 'msg-one' }, update: { status: 3 } },
    ],
    items: 1,
  },
  deleteKeys: {
    event: 'messages.delete',
    data: { keys: [{ remoteJid: 'a@s.whatsapp.net', id: 'msg-one' }, { id: 'msg-two' }] },
    items: 2,
  },
  deleteAll: {
    event: 'messages.delete',
    data: { jid: 'a@s.whatsapp.net', all: true as const },
    items: 1,
  },
  reaction: {
    event: 'messages.reaction',
    data: [{
      key: { remoteJid: 'a@s.whatsapp.net', id: 'msg-one' },
      reaction: { text: '👍', senderTimestampMs: 1700000000000 },
    }],
    items: 1,
  },
  receipt: {
    event: 'message-receipt.update',
    data: [{
      key: { remoteJid: 'a@s.whatsapp.net', id: 'msg-one' },
      receipt: { userJid: 'user@s.whatsapp.net', readTimestamp: 1700000000000 },
    }],
    items: 1,
  },
} as const
