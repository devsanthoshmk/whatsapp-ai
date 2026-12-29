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
export const MAX_HANDOFF_METADATA_CHARS = 120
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
  senderContactName?: string
  chatTitle?: string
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

function isPossibleTrigger(text: string | null): boolean {
  return text !== null && /@(?:ai|assist)/i.test(text)
}

function optionalMetadataName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= MAX_HANDOFF_METADATA_CHARS) return cleaned
  let end = MAX_HANDOFF_METADATA_CHARS
  const last = cleaned.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  const clipped = cleaned.slice(0, end).trimEnd()
  return clipped || undefined
}

interface NormalizedEntry {
  base: HandoffItem
  metadata?: Pick<HandoffItem, 'senderContactName' | 'chatTitle'>
}

function normalizeUpsert(data: unknown): NormalizedEntry[] | undefined {
  if (!isRecord(data) || !Array.isArray(data.messages)) return
  const entries: NormalizedEntry[] = []
  for (const message of data.messages) {
    if (!isRecord(message)) return
    const key = handoffKey(message.key)
    if (!key) return
    const text = messageText(message.message)
    const item: HandoffItem = {
      key,
      kind: text ? 'text' : 'unsupported',
      text,
      timestamp: messageTimestamp(message.messageTimestamp),
    }
    let metadata: Pick<HandoffItem, 'senderContactName' | 'chatTitle'> | undefined
    if (isPossibleTrigger(text)) {
      // Never forward pushName or misattribute the DM peer as sender on outgoing messages.
      const senderContactName = key.fromMe === true
        ? undefined
        : optionalMetadataName(message.senderContactName)
      const chatTitle = optionalMetadataName(message.chatTitle)
      if (senderContactName || chatTitle) {
        metadata = {
          ...(senderContactName ? { senderContactName } : {}),
          ...(chatTitle ? { chatTitle } : {}),
        }
      }
    }
    entries.push({ base: item, metadata })
  }
  return entries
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

  const entries = normalizeUpsert(value.data)
  if (!entries || entries.length !== itemCount) return { ok: false, code: 'invalid_shape' }

  if (entries.length > MAX_HANDOFF_TOTAL_ITEMS) return { ok: false, code: 'too_many_items' }

  // Pack chunks strictly without optional metadata so chunk boundaries, counts, and derived
  // envelope IDs never shift when contact/group cache state changes across deliveries.
  const chunks: NormalizedEntry[][] = []
  let current: NormalizedEntry[] = []
  const buildBase = async (chunkEntries: NormalizedEntry[], index: number): Promise<HandoffEnvelope> => ({
    ...base,
    envelopeId: await chunkEnvelopeId(originalId, index),
    itemCount: chunkEntries.length,
    items: chunkEntries.map(entry => entry.base),
  })
  const flush = async (): Promise<boolean> => {
    if (current.length === 0) return true
    if (encodedSize(await buildBase(current, chunks.length)) > MAX_HANDOFF_BYTES) return false
    chunks.push(current)
    current = []
    return true
  }

  for (const entry of entries) {
    const candidate = [...current, entry]
    if (candidate.length <= MAX_HANDOFF_ITEMS &&
      encodedSize(await buildBase(candidate, chunks.length)) <= MAX_HANDOFF_BYTES) {
      current = candidate
      continue
    }
    if (!await flush()) return { ok: false, code: 'too_large' }
    current = [entry]
    if (encodedSize(await buildBase(current, chunks.length)) > MAX_HANDOFF_BYTES) {
      return { ok: false, code: 'too_large' }
    }
  }
  if (!await flush()) return { ok: false, code: 'too_large' }
  if (chunks.length > MAX_HANDOFF_CHUNKS) return { ok: false, code: 'too_many_items' }

  const values: HandoffEnvelope[] = []
  for (let index = 0; index < chunks.length; index++) {
    const chunkEntries = chunks[index]!
    const baseEnvelope = await buildBase(chunkEntries, index)
    if (!chunkEntries.some(entry => entry.metadata !== undefined)) {
      values.push(baseEnvelope)
      continue
    }
    const enrichedEnvelope: HandoffEnvelope = {
      ...baseEnvelope,
      items: chunkEntries.map(entry => entry.metadata
        ? { ...entry.base, ...entry.metadata }
        : entry.base),
    }
    values.push(encodedSize(enrichedEnvelope) <= MAX_HANDOFF_BYTES
      ? enrichedEnvelope
      : baseEnvelope)
  }
  return { ok: true, values }
}
