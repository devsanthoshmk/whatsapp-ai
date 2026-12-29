import { MAX_JOBS_PER_ENVELOPE } from './config.ts'

/**
 * The normalized handoff the Phase 2 consumer sends over the WORK service binding. It is a
 * strict subset of the signed queue envelope: no media, no history payloads, no credentials,
 * and text capped at 2,000 characters. Phase 2 validates the signed envelope; this validator
 * is a second, independent bound at the Phase 3 trust boundary.
 */
export const HANDOFF_VERSION = 1
export const MAX_ITEM_TEXT_CHARS = 2000
export const MAX_ITEM_METADATA_CHARS = 120

export type HandoffEvent =
  | 'messages.upsert'
  | 'messages.update'
  | 'messages.delete'
  | 'messages.reaction'
  | 'message-receipt.update'

const events: ReadonlySet<string> = new Set([
  'messages.upsert',
  'messages.update',
  'messages.delete',
  'messages.reaction',
  'message-receipt.update',
])

export interface HandoffKey {
  id: string
  remoteJid: string | null
  fromMe: boolean | null
  participant: string | null
  participantAlt: string | null
  remoteJidAlt: string | null
}

export interface HandoffItem {
  key: HandoffKey
  kind: 'text' | 'unsupported'
  text: string | null
  timestamp: number | null
  senderContactName?: string
  chatTitle?: string
}

export interface WorkEnvelope {
  version: 1
  envelopeId: string
  event: HandoffEvent
  receivedAt: number
  sessionId: string | null
  itemCount: number
  items: HandoffItem[]
}

export type EnvelopeFailure =
  | 'invalid_envelope'
  | 'unknown_event'
  | 'invalid_shape'

export type EnvelopeResult =
  | { ok: true; value: WorkEnvelope }
  | { ok: false; code: EnvelopeFailure }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

function nullableBoundedString(value: unknown, max: number): value is string | null {
  return value === null || value === undefined || boundedString(value, max)
}

function parseKey(value: unknown): HandoffKey | undefined {
  if (!isRecord(value)) return
  const keys = Object.keys(value)
  if (keys.some(key => !['id', 'remoteJid', 'fromMe', 'participant', 'participantAlt',
    'remoteJidAlt'].includes(key))) return
  const { id, remoteJid, fromMe, participant, participantAlt, remoteJidAlt } = value
  if (!boundedString(id, 512)) return
  if (!nullableBoundedString(remoteJid, 512) || !nullableBoundedString(participant, 512) ||
    !nullableBoundedString(participantAlt, 512) || !nullableBoundedString(remoteJidAlt, 512)) {
    return
  }
  if (fromMe !== undefined && fromMe !== null && typeof fromMe !== 'boolean') return
  return {
    id,
    remoteJid: typeof remoteJid === 'string' ? remoteJid : null,
    fromMe: typeof fromMe === 'boolean' ? fromMe : null,
    participant: typeof participant === 'string' ? participant : null,
    participantAlt: typeof participantAlt === 'string' ? participantAlt : null,
    remoteJidAlt: typeof remoteJidAlt === 'string' ? remoteJidAlt : null,
  }
}

function optionalMetadataName(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > MAX_ITEM_METADATA_CHARS) return null
  if (value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null
  return value
}

function parseItem(value: unknown): HandoffItem | undefined {
  if (!isRecord(value)) return
  if (Object.keys(value).some(key => !['key', 'kind', 'text', 'timestamp',
    'senderContactName', 'chatTitle'].includes(key))) return
  const key = parseKey(value.key)
  if (!key) return
  if (value.kind !== 'text' && value.kind !== 'unsupported') return
  if (value.text !== null && value.text !== undefined && typeof value.text !== 'string') return
  if (typeof value.text === 'string' && value.text.length > MAX_ITEM_TEXT_CHARS) return
  if (value.kind === 'text' && !boundedString(value.text, MAX_ITEM_TEXT_CHARS)) return
  if (value.timestamp !== undefined && value.timestamp !== null &&
    (typeof value.timestamp !== 'number' || !Number.isSafeInteger(value.timestamp) ||
      value.timestamp < 0)) {
    return
  }
  const senderContactName = optionalMetadataName(value.senderContactName)
  const chatTitle = optionalMetadataName(value.chatTitle)
  if (senderContactName === null || chatTitle === null) return
  if (value.kind !== 'text' && (senderContactName !== undefined || chatTitle !== undefined)) return
  if (key.fromMe === true && senderContactName !== undefined) return
  return {
    key,
    kind: value.kind,
    text: typeof value.text === 'string' ? value.text : null,
    timestamp: typeof value.timestamp === 'number' ? value.timestamp : null,
    ...(senderContactName !== undefined ? { senderContactName } : {}),
    ...(chatTitle !== undefined ? { chatTitle } : {}),
  }
}

const envelopeKeys: ReadonlySet<string> = new Set([
  'version', 'envelopeId', 'event', 'receivedAt', 'sessionId', 'itemCount', 'items',
])

export function parseHandoffEnvelope(value: unknown): EnvelopeResult {
  if (!isRecord(value) || Object.keys(value).some(key => !envelopeKeys.has(key))) {
    return { ok: false, code: 'invalid_envelope' }
  }
  const { version, envelopeId, event, receivedAt, sessionId, itemCount, items } = value
  if (version !== HANDOFF_VERSION ||
    typeof envelopeId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(envelopeId) ||
    typeof event !== 'string' || !events.has(event) ||
    typeof receivedAt !== 'number' || !Number.isSafeInteger(receivedAt) || receivedAt <= 0 ||
    typeof itemCount !== 'number' || !Number.isSafeInteger(itemCount) || itemCount <= 0 ||
    itemCount > 1000 ||
    !(sessionId === null || sessionId === undefined ||
      (typeof sessionId === 'string' && sessionId.length > 0 &&
        sessionId.length <= 128))) {
    return { ok: false, code: 'invalid_envelope' }
  }
  if (!Array.isArray(items) || items.length > MAX_JOBS_PER_ENVELOPE) {
    return { ok: false, code: 'invalid_shape' }
  }
  const parsedItems: HandoffItem[] = []
  for (const item of items) {
    const parsed = parseItem(item)
    if (!parsed) return { ok: false, code: 'invalid_shape' }
    parsedItems.push(parsed)
  }
  // Only live text upserts carry items in this slice. Phase 2 sends up to five items for a
  // batch of any size, and no items for every other event. Anything else is malformed.
  const expectedItems = event === 'messages.upsert'
    ? Math.min(itemCount, MAX_JOBS_PER_ENVELOPE)
    : 0
  if (parsedItems.length !== expectedItems) {
    return { ok: false, code: 'invalid_shape' }
  }
  return {
    ok: true,
    value: {
      version: HANDOFF_VERSION,
      envelopeId,
      event: event as HandoffEvent,
      receivedAt,
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      itemCount,
      items: parsedItems,
    },
  }
}

export function readBoundedJson(
  body: ReadableStream<Uint8Array> | null, maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; code: 'body_too_large' | 'invalid_json' }> {
  if (!body) return Promise.resolve({ ok: true, value: undefined })
  const reader = body.getReader()
  const bytes = new Uint8Array(maxBytes)
  let length = 0
  return (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength > maxBytes - length) {
          await reader.cancel().catch(() => {})
          return { ok: false, code: 'body_too_large' as const }
        }
        bytes.set(value, length)
        length += value.byteLength
      }
    } finally {
      reader.releaseLock()
    }
    try {
      return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        bytes.subarray(0, length),
      )) }
    } catch {
      return { ok: false, code: 'invalid_json' as const }
    }
  })()
}
