/**
 * Phase 2 -> Phase 3 handoff. The queue envelope is already validated; this module builds the
 * smaller normalized envelopes Phase 3 consumes. It carries only the text and identity fields
 * a reply needs, caps text at 2,000 characters and splits a large upsert into chunks of five
 * messages so no eligible message is silently dropped. Anything else is represented as
 * `unsupported`; no media, history or credentials cross the boundary.
 */
export const HANDOFF_VERSION = 1
export const MAX_HANDOFF_ITEMS = 5
export const MAX_HANDOFF_CHUNKS = 8
export const MAX_HANDOFF_TOTAL_ITEMS = MAX_HANDOFF_ITEMS * MAX_HANDOFF_CHUNKS
export const MAX_HANDOFF_TEXT_CHARS = 2000
export const MAX_HANDOFF_KEY_CHARS = 512
export const MAX_HANDOFF_BYTES = 60 * 1024

export interface HandoffEnvelope {
  version: 1
  envelopeId: string
  event: string
  receivedAt: number
  sessionId: string | null
  itemCount: number
  items: HandoffItem[]
}

export interface HandoffItem {
  key: {
    id: string
    remoteJid: string | null
    fromMe: boolean | null
    participant: string | null
    participantAlt: string | null
    remoteJidAlt: string | null
  }
  kind: 'text' | 'unsupported'
  text: string | null
  timestamp: number | null
}

export type NormalizeResult =
  | { ok: true; values: HandoffEnvelope[] }
  | { ok: false; code: 'invalid_body' | 'invalid_shape' | 'too_large' | 'too_many_items' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, MAX_HANDOFF_TEXT_CHARS)
}

function messageText(message: unknown): string | null {
  if (!isRecord(message)) return null
  const conversation = textValue(message.conversation)
  if (conversation) return conversation
  const extended = message.extendedTextMessage
  if (isRecord(extended)) return textValue(extended.text)
  return null
}

/** Baileys emits seconds as a number, a numeric string or a protobuf Long-shaped object. */
function messageTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  if (isRecord(value) && typeof value.low === 'number' && Number.isSafeInteger(value.low) &&
    (value.high === 0 || value.high === undefined)) {
    return value.low >= 0 ? value.low : null
  }
  return null
}

function optionalKey(value: unknown): string | null | undefined {
  // An empty string is how Baileys represents an absent optional identity field on a direct
  // message. Canonicalize it to null so the handoff (and the Phase 3 effect key) sees the
  // same value whether the field is empty or omitted.
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HANDOFF_KEY_CHARS) {
    return undefined
  }
  return value
}

function handoffKey(value: unknown): HandoffItem['key'] | undefined {
  if (!isRecord(value)) return
  const id = value.id
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_HANDOFF_KEY_CHARS) return
  const remoteJid = optionalKey(value.remoteJid)
  const participant = optionalKey(value.participant)
  const participantAlt = optionalKey(value.participantAlt)
  const remoteJidAlt = optionalKey(value.remoteJidAlt)
  if (remoteJid === undefined || participant === undefined || participantAlt === undefined ||
    remoteJidAlt === undefined) {
    return
  }
  if (value.fromMe !== undefined && value.fromMe !== null &&
    typeof value.fromMe !== 'boolean') {
    return
  }
  return {
    id,
    remoteJid,
    fromMe: typeof value.fromMe === 'boolean' ? value.fromMe : null,
    participant,
    participantAlt,
    remoteJidAlt,
  }
}

function normalizeUpsert(data: unknown): HandoffItem[] | undefined {
  if (!isRecord(data) || !Array.isArray(data.messages)) return
  const items: HandoffItem[] = []
  for (const message of data.messages) {
    if (!isRecord(message)) return
    const key = handoffKey(message.key)
    if (!key) return
    const text = messageText(message.message)
    items.push({
      key,
      kind: text ? 'text' : 'unsupported',
      text,
      timestamp: messageTimestamp(message.messageTimestamp),
    })
  }
  return items
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Derive a stable UUID-shaped envelope id for each chunk of a large batch. The original id is
 * reused for a single chunk; multi-chunk ids are a deterministic hash of the original id and
 * the chunk index, so a retry produces the same ids and the Phase 3 marker dedupes it.
 */
async function chunkEnvelopeId(id: string, index: number): Promise<string> {
  if (index === 0) return id
  const digest = await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(id + ':chunk:' + String(index)),
  )
  const bytes = new Uint8Array(digest).subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const value = hex(bytes.buffer)
  return [
    value.slice(0, 8), value.slice(8, 12), value.slice(12, 16),
    value.slice(16, 20), value.slice(20, 32),
  ].join('-')
}

function encodedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

export async function normalizeForWork(
  raw: ArrayBuffer | Uint8Array<ArrayBuffer>, itemCount: number,
): Promise<NormalizeResult> {
  if (!Number.isSafeInteger(itemCount) || itemCount <= 0 || itemCount > 1000) {
    return { ok: false, code: 'invalid_shape' }
  }
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw))
  } catch {
    return { ok: false, code: 'invalid_body' }
  }
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.event !== 'string' ||
    typeof value.receivedAt !== 'number' ||
    !(value.sessionId === undefined || typeof value.sessionId === 'string')) {
    return { ok: false, code: 'invalid_shape' }
  }

  const base = {
    version: HANDOFF_VERSION as 1,
    event: value.event,
    receivedAt: value.receivedAt,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
  }
  const originalId = value.id

  if (value.event !== 'messages.upsert') {
    const envelope: HandoffEnvelope = {
      ...base,
      envelopeId: originalId,
      itemCount,
      items: [],
    }
    return encodedSize(envelope) > MAX_HANDOFF_BYTES
      ? { ok: false, code: 'too_large' }
      : { ok: true, values: [envelope] }
  }

  const items = normalizeUpsert(value.data)
  if (!items || items.length !== itemCount) return { ok: false, code: 'invalid_shape' }

  if (items.length > MAX_HANDOFF_TOTAL_ITEMS) return { ok: false, code: 'too_many_items' }

  const chunks: HandoffEnvelope[] = []
  let current: HandoffItem[] = []
  const build = async (chunkItems: HandoffItem[]): Promise<HandoffEnvelope> => ({
    ...base,
    envelopeId: await chunkEnvelopeId(originalId, chunks.length),
    itemCount: chunkItems.length,
    items: chunkItems,
  })
  const flush = async (): Promise<boolean> => {
    if (current.length === 0) return true
    const envelope = await build(current)
    if (encodedSize(envelope) > MAX_HANDOFF_BYTES) return false
    chunks.push(envelope)
    current = []
    return true
  }

  for (const item of items) {
    const candidate = [...current, item]
    const envelope = await build(candidate)
    if (candidate.length <= MAX_HANDOFF_ITEMS && encodedSize(envelope) <= MAX_HANDOFF_BYTES) {
      current = candidate
      continue
    }
    if (!await flush()) return { ok: false, code: 'too_large' }
    current = [item]
    if (encodedSize(await build(current)) > MAX_HANDOFF_BYTES) {
      return { ok: false, code: 'too_large' }
    }
  }
  if (!await flush()) return { ok: false, code: 'too_large' }
  if (chunks.length > MAX_HANDOFF_CHUNKS) return { ok: false, code: 'too_many_items' }
  return { ok: true, values: chunks }
}
