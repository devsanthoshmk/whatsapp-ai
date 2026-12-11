import { createHash, timingSafeEqual } from 'node:crypto'
import type { WASocket, WAMessage } from '@whiskeysockets/baileys'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { isOperationName, MessageNotCachedError, operations } from './operations.js'
import type { OperationName } from './operations.js'
import type { Store } from './store.js'
import { encode } from './store.js'

const digest = (text: string) => createHash('sha256').update(text).digest()
const commandId = /^[A-Za-z0-9_-]{16,128}$/

function isMessage(value: unknown): value is WAMessage {
  return typeof value === 'object' && value !== null && 'key' in value && Boolean(value.key) &&
    'message' in value && Boolean(value.message)
}

export function createApi({ token, enabled, store, socket, status }: {
  token: string
  enabled: ReadonlySet<OperationName>
  store: Store
  socket: WASocket
  status: () => string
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
  app.get('/v1/status', c => c.json({ state: status(), pendingEvents: store.pending() }))
  app.get('/v1/operations', c => c.json(Object.fromEntries([...enabled].map(name => [
    name, { mutation: Boolean(operations[name].mutation), input: z.toJSONSchema(operations[name].schema) },
  ]))))
  app.post('/v1/operations/:name', async (c, next) => {
    const name = c.req.param('name')
    if (!isOperationName(name) || !enabled.has(name)) return c.json({ error: 'operation_disabled' }, 404)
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
    if (!isOperationName(name)) return c.json({ error: 'operation_disabled' }, 404)
    const operation = operations[name]
    const command = operation.prepare(payload)
    if (!command) return c.json({ error: 'invalid_input' }, 400)
    const value: {
      jid?: string; audience?: string[]; quote?: { remoteJid: string }; last?: { remoteJid: string };
      type?: string; selectableCount?: number; values?: string[]
    } = { jid: undefined, ...command.value }
    if (('jid' in value && value.jid === 'status@broadcast' && !value.audience) ||
        (value.last && value.last.remoteJid !== value.jid) ||
        ('quote' in value && value.quote && value.quote.remoteJid !== value.jid) ||
        (value.type && ['composing', 'recording', 'paused'].includes(value.type) && !value.jid) ||
        (value.selectableCount !== undefined && value.values && value.selectableCount > value.values.length)) {
      return c.json({ error: 'invalid_input' }, 400)
    }

    const id = c.req.header('idempotency-key') ?? ''
    const reply = (body: string) => c.body(body, 200, { 'content-type': 'application/json' })
    const ready = status() === 'open'
    if (operation.mutation) {
      if (!commandId.test(id)) return c.json({ error: 'idempotency_key_required' }, 400)
      const hash = digest(encode([name, command.value])).toString('hex')
      const existing = store.reserve(id, hash, ready)
      if (existing.state === 'done') return reply(existing.body)
      if (existing.state === 'unknown') return c.json({ error: 'outcome_unknown' }, 409)
      if (existing.state === 'conflict') return c.json({ error: 'idempotency_conflict' }, 409)
      if (existing.state === 'full') return c.json({ error: 'command_store_full' }, 503)
    }
    if (!ready) return c.json({ error: 'whatsapp_unavailable' }, 503)

    try {
      const result = await command.run(socket, store)
      if (isMessage(result)) store.remember(result)
      // The Worker receives full content through events. Return only the key for sends.
      const body = encode({ result: isMessage(result) ? { key: result.key } : result ?? null })
      if (Buffer.byteLength(body) > 262144) {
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
      if (error instanceof MessageNotCachedError) {
        store.release(id)
        return c.json({ error: 'message_not_cached' }, 404)
      }
      return c.json({ error: operation.mutation ? 'outcome_unknown' : 'upstream_error' }, 502)
    }
  })
  app.onError((_error, c) => c.json({ error: 'bridge_error' }, 500))
  return app
}
