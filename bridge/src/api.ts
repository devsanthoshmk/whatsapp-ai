import { createHash, timingSafeEqual } from 'node:crypto'
import type { WASocket, WAMessage } from '@whiskeysockets/baileys'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import {
  ImageProcessorUnavailableError, InvalidImageError, InviteNotCachedError,
  isOperationName, MediaTooLargeError, MessageNotCachedError, OperatorAlertRecipientError, operations,
} from './operations.js'
import { eventNames, isEventName } from './events.js'
import type { EventName } from './events.js'
import type { LinkStatus } from './link.js'
import type { Store } from './store.js'
import { encode } from './store.js'

const digest = (text: string) => createHash('sha256').update(text).digest()
const commandId = /^[A-Za-z0-9_-]{16,128}$/

function isMessage(value: unknown): value is WAMessage {
  return typeof value === 'object' && value !== null && 'key' in value && Boolean(value.key) &&
    'message' in value && Boolean(value.message)
}

const pairingInput = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('qr') }),
  z.strictObject({ method: z.literal('code'), phone: z.string().regex(/^[1-9]\d{4,14}$/) }),
])
export type PairingInput = z.infer<typeof pairingInput>
export type PairingStatus = {
  id: string; method: PairingInput['method']; expiresAt: number
  state: 'starting' | 'waiting' | 'connecting' | 'linked' | 'failed' | 'expired' | 'cancelled'
  qr?: string; code?: string
}

export function createApi({ token, store, socket, status, subscriptions, pairing, webhookStatus, link }: {
  token: string
  store: Store
  socket: () => WASocket | undefined
  status: () => string
  pairing?: {
    begin(input: PairingInput): PairingStatus | undefined
    get(id: string): PairingStatus | undefined
    cancel(id: string): boolean
  }
  webhookStatus?: () => { inFlight: number; accepted: number; failed: number; dropped: number }
  link?: () => LinkStatus | null
  subscriptions?: { events: Set<EventName>; allowed: ReadonlySet<EventName>; configured: boolean }
}) {
  const app = new Hono()
  const expected = digest('Bearer ' + token)
  let active = 0
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (!timingSafeEqual(digest(c.req.header('authorization') ?? ''), expected)) {
      return c.json({ error: 'unauthorized' }, 401)
    }
    await next()
  })
  app.get('/v1/status', c => c.json({
    state: status(), sessionId: store.sessionId() ?? null, webhook: webhookStatus?.() ?? null,
    link: link?.() ?? null,
  }))
  app.post('/v1/pairing', bodyLimit({ maxSize: 512, onError: c => c.json({ error: 'body_too_large' }, 413) }), async c => {
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'json_required' }, 415)
    }
    const input = pairingInput.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: 'invalid_input' }, 400)
    if (active || status() !== 'operator_required') return c.json({ error: 'pairing_unavailable' }, 409)
    const attempt = pairing?.begin(input.data)
    if (!attempt) return c.json({ error: 'pairing_unavailable' }, 409)
    return c.json(attempt, 202)
  })
  app.get('/v1/pairing/:id', c => {
    const attempt = pairing?.get(c.req.param('id'))
    return attempt ? c.json(attempt) : c.json({ error: 'pairing_not_found' }, 404)
  })
  app.delete('/v1/pairing/:id', c => {
    const id = c.req.param('id')
    if (!pairing?.get(id)) return c.json({ error: 'pairing_not_found' }, 404)
    if (!pairing.cancel(id)) return c.json({ error: 'pairing_unavailable' }, 409)
    return c.body(null, 204)
  })
  const subscriptionState = () => ({
    webhookConfigured: subscriptions?.configured ?? false,
    available: [...eventNames].map(event => ({
      event, allowed: subscriptions?.allowed.has(event) ?? false,
      subscribed: subscriptions?.events.has(event) ?? false,
    })),
  })
  app.get('/v1/subscriptions', c => c.json(subscriptionState()))
  for (const method of ['PUT', 'DELETE'] as const) {
    app.on(method, '/v1/subscriptions/:event', c => {
      const event = c.req.param('event')
      if (!isEventName(event)) return c.json({ error: 'unknown_event' }, 404)
      if (!subscriptions?.configured) return c.json({ error: 'webhook_unconfigured' }, 409)
      if (!subscriptions.allowed.has(event)) return c.json({ error: 'event_disabled' }, 403)
      const subscribed = method === 'PUT'
      if (subscriptions.events.has(event) !== subscribed) {
        const next = new Set(subscriptions.events)
        if (subscribed) next.add(event)
        else next.delete(event)
        store.saveSubscriptions([...next])
        if (subscribed) subscriptions.events.add(event)
        else subscriptions.events.delete(event)
      }
      return c.json({ event, subscribed })
    })
  }
  app.get('/v1/operations', c => c.json(Object.fromEntries(Object.entries(operations).map(([name, operation]) => [
    name, { mutation: Boolean(operation.mutation), input: z.toJSONSchema(operation.schema) },
  ]))))
  app.post('/v1/operations/:name', async (c, next) => {
    const name = c.req.param('name')
    if (!isOperationName(name)) return c.json({ error: 'unknown_operation' }, 404)
    if (active >= 4) return c.json({ error: 'busy' }, 503)
    active++
    try {
      await next()
    } finally {
      active--
    }
  }, bodyLimit({ maxSize: 360448, onError: c => c.json({ error: 'body_too_large' }, 413) }), async c => {
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'json_required' }, 415)
    }
    let payload
    try {
      payload = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_json' }, 400)
    }
    const name = c.req.param('name')
    if (!isOperationName(name)) return c.json({ error: 'unknown_operation' }, 404)
    const operation = operations[name]
    const command = operation.prepare(payload)
    if (!command) return c.json({ error: 'invalid_input' }, 400)
    const value: {
      jid?: string; audience?: string[]; statusMentions?: string[]; quote?: { remoteJid: string }; last?: { remoteJid: string; fromMe: boolean; participant?: string };
      type?: string; selectableCount?: number; values?: string[]; groupStatus?: boolean;
      newsletterSubscriberOnly?: boolean; optionImageHashes?: string[]; key?: { remoteJid: string };
      albumParent?: { remoteJid: string }; pollParent?: { remoteJid: string }; hdParent?: { remoteJid: string }; kind?: string;
      pin?: boolean; duration?: number; viewOnce?: boolean; ptt?: boolean; gifPlayback?: boolean;
      fileName?: string; caption?: string; width?: number; height?: number;
      start?: number; end?: number; expectedImageCount?: number; expectedVideoCount?: number
    } = { jid: undefined, ...command.value }
    if ((value.jid === 'status@broadcast' && !value.audience) ||
        ((value.audience || value.statusMentions) && value.jid !== 'status@broadcast') ||
        (value.groupStatus && !(value.jid ?? value.key?.remoteJid)?.endsWith('@g.us')) ||
        (value.newsletterSubscriberOnly && !value.jid?.endsWith('@newsletter')) ||
        (value.optionImageHashes && value.optionImageHashes.length !== value.values?.length) ||
        (name === 'messages.pin' && value.pin && value.duration === undefined) ||
        (value.viewOnce && (value.hdParent || value.albumParent || value.pollParent)) ||
        (value.hdParent && (value.albumParent || value.pollParent || value.gifPlayback ||
          value.hdParent.remoteJid !== value.jid || !['image', 'video'].includes(value.kind ?? ''))) ||
        (value.kind && (
          (value.ptt !== undefined && value.kind !== 'audio') ||
          (value.gifPlayback !== undefined && value.kind !== 'video') ||
          (value.fileName !== undefined && value.kind !== 'document') ||
          (value.caption !== undefined && !['image', 'video', 'document'].includes(value.kind)) ||
          ((value.width !== undefined || value.height !== undefined) && !['image', 'video'].includes(value.kind))
        )) ||
        (value.pollParent && (value.albumParent || value.kind !== 'image' || value.pollParent.remoteJid !== value.jid)) ||
        (value.albumParent && (value.albumParent.remoteJid !== value.jid ||
          !['image', 'video'].includes(value.kind ?? ''))) ||
        (value.start !== undefined && value.end !== undefined && value.end < value.start) ||
        (value.expectedImageCount === 0 && value.expectedVideoCount === 0) ||
        (value.last && (value.last.remoteJid !== value.jid ||
          (value.jid?.endsWith('@g.us') && !value.last.fromMe && !value.last.participant))) ||
        ('quote' in value && value.quote && value.quote.remoteJid !== value.jid) ||
        (value.type && ['composing', 'recording', 'paused'].includes(value.type) && !value.jid) ||
        (value.selectableCount !== undefined && value.values && value.selectableCount > value.values.length)) {
      return c.json({ error: 'invalid_input' }, 400)
    }

    if (name === 'messages.history' && !subscriptions?.events.has('messaging-history.set')) {
      return c.json({ error: 'history_subscription_required' }, 409)
    }
    const id = c.req.header('idempotency-key') ?? ''
    const reply = (body: string) => c.body(body, 200, { 'content-type': 'application/json' })
    const session = store.sessionId()
    const expectedSession = c.req.header('x-bridge-session-id')
    if (session && !expectedSession) return c.json({ error: 'session_required' }, 428)
    if (expectedSession !== undefined && expectedSession !== (session ?? 'legacy')) {
      return c.json({ error: 'session_changed' }, 409)
    }
    const connectedSocket = status() === 'open' ? socket() : undefined
    if (operation.mutation) {
      if (!commandId.test(id)) return c.json({ error: 'idempotency_key_required' }, 400)
      const hash = digest(encode(session ? [session, name, command.value] : [name, command.value])).toString('hex')
      const existing = store.reserve(id, hash, Boolean(connectedSocket))
      if (existing.state === 'done') return reply(existing.body)
      if (existing.state === 'unknown') return c.json({ error: 'outcome_unknown' }, 409)
      if (existing.state === 'conflict') return c.json({ error: 'idempotency_conflict' }, 409)
      if (existing.state === 'full') return c.json({ error: 'command_store_full' }, 503)
    }
    if (!connectedSocket) return c.json({ error: 'whatsapp_unavailable' }, 503)

    try {
      const result = await command.run(connectedSocket, {
        getMessage: key => store.sessionId() === session ? store.getMessage(key) : Promise.resolve(undefined),
        remember: message => { if (store.sessionId() === session) store.remember(message) },
      })
      if (store.sessionId() !== session) return c.json({ error: 'session_changed' }, 409)
      if (isMessage(result)) store.remember(result)
      // The Worker receives full content through events. Return only the key for sends.
      const body = encode({ result: isMessage(result) ? { key: result.key } : result ?? null })
      if (Buffer.byteLength(body) > (operation.mutation ? 16384 : 262144)) {
        if (operation.mutation) {
          const receipt = encode({ result: null, resultOmitted: true })
          store.complete(id, receipt)
          return reply(receipt)
        }
        return c.json({ error: 'response_too_large' }, 502)
      }
      if (operation.mutation) store.complete(id, body)
      return reply(body)
    } catch (error) {
      if (store.sessionId() !== session) return c.json({ error: 'session_changed' }, 409)
      if (error instanceof OperatorAlertRecipientError) {
        store.release(id)
        return c.json({ error: 'operation_not_allowed' }, 403)
      }
      if (error instanceof MessageNotCachedError || error instanceof InviteNotCachedError) {
        if (operation.mutation) store.release(id)
        return c.json({ error: error instanceof InviteNotCachedError ? 'invite_not_cached' : 'message_not_cached' }, 404)
      }
      if (error instanceof MediaTooLargeError) return c.json({ error: 'media_too_large' }, 413)
      if (error instanceof ImageProcessorUnavailableError || error instanceof InvalidImageError) {
        store.release(id)
        if (error instanceof InvalidImageError) return c.json({ error: 'invalid_image' }, 400)
        return c.json({ error: 'image_processor_unavailable' }, 503)
      }
      return c.json({ error: operation.mutation ? 'outcome_unknown' : 'upstream_error' }, 502)
    }
  })
  app.onError((_error, c) => c.json({ error: 'bridge_error' }, 500))
  return app
}
