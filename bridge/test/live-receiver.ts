import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { z } from 'zod'
import { isEventName } from '../src/events.js'

const maxBytes = 120 * 1024
const port = Number(process.env.BRIDGE_TEST_RECEIVER_PORT ?? 8789)
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Invalid BRIDGE_TEST_RECEIVER_PORT')
}
const secretPath = process.env.WEBHOOK_KEY_FILE
const secret = secretPath ? readFileSync(secretPath, 'utf8').trim() : process.env.WEBHOOK_KEY
if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('Configure WEBHOOK_KEY_FILE or WEBHOOK_KEY')

const envelope = z.object({
  version: z.literal(1),
  id: z.uuid(),
  event: z.string().refine(isEventName),
  receivedAt: z.number().int().nonnegative(),
  data: z.unknown(),
})
const messages = z.object({
  type: z.enum(['notify', 'append']),
  messages: z.array(z.object({
    key: z.object({ fromMe: z.boolean().nullish(), isViewOnce: z.boolean().nullish() }).nullish(),
    message: z.object({
      viewOnceMessage: z.unknown().optional(),
      viewOnceMessageV2: z.unknown().optional(),
      viewOnceMessageV2Extension: z.unknown().optional(),
    }).nullish(),
  })),
})
const counts = new Map<string, number>()
const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 4096 }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'GET' && req.url === '/counts') {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(Object.fromEntries(counts)))
    return
  }
  if (req.method !== 'POST' || req.url !== '/events') {
    res.writeHead(404).end()
    return
  }

  const timestamp = req.headers['x-bridge-timestamp']
  const id = req.headers['x-bridge-event-id']
  const provided = req.headers['x-bridge-signature']
  if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      typeof id !== 'string' || !z.uuid().safeParse(id).success ||
      typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)) {
    res.writeHead(401).end()
    return
  }
  const mac = createHmac('sha256', secret).update(`v1.${timestamp}.${id}.`)
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > maxBytes) {
        res.writeHead(413, { Connection: 'close' }).end()
        return
      }
      mac.update(chunk)
      chunks.push(chunk)
    }
    if (!timingSafeEqual(mac.digest(), Buffer.from(provided, 'hex'))) {
      res.writeHead(401).end()
      return
    }
    const parsed = envelope.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
    if (!parsed.success || parsed.data.id !== id) {
      res.writeHead(400).end()
      return
    }

    const { event, data } = parsed.data
    const count = (counts.get(event) ?? 0) + 1
    counts.set(event, count)
    const upsert = event === 'messages.upsert' ? messages.safeParse(data) : undefined
    const summary = upsert?.success ? {
      upsertType: upsert.data.type,
      outgoing: upsert.data.messages.filter(message => message.key?.fromMe === true).length,
      incoming: upsert.data.messages.filter(message => message.key?.fromMe === false).length,
      viewOnceWithoutContent: upsert.data.messages.filter(message => message.key?.isViewOnce === true && !message.message).length,
      viewOnceWithContent: upsert.data.messages.filter(({ message }) =>
        Boolean(message?.viewOnceMessage || message?.viewOnceMessageV2 || message?.viewOnceMessageV2Extension)).length,
    } : undefined
    console.info(JSON.stringify({ event, count, ...summary }))
    res.writeHead(204).end()
  } catch {
    if (!res.headersSent && !res.destroyed) res.writeHead(400).end()
  }
})
server.maxConnections = 16
server.listen(port, '127.0.0.1', () => console.info(`Test receiver listening at http://127.0.0.1:${port}/events`))
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close())
