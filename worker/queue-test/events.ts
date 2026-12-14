export type QueueBytes = ArrayBuffer | Uint8Array<ArrayBuffer>

/**
 * Events Phase 3 will consume. Everything else is rejected at intake: credentials, history
 * dumps, media ciphertext (`messages.media-update`), pairing material and the rest of the
 * bridge catalog never enter the queue.
 */
export const acceptedEvents = [
  'messages.upsert',
  'messages.update',
  'messages.delete',
  'messages.reaction',
  'message-receipt.update',
] as const

export type AcceptedEvent = typeof acceptedEvents[number]
export type ParseFailure =
  | 'invalid_envelope'
  | 'unknown_event'
  | 'invalid_shape'
  | 'forbidden_payload'

export interface ParsedEvent {
  id: string
  event: AcceptedEvent
  itemCount: number
}

export type ParseResult =
  | { ok: true; value: ParsedEvent }
  | { ok: false; code: ParseFailure }

const accepted: ReadonlySet<string> = new Set(acceptedEvents)
const envelopeKeys: ReadonlySet<string> = new Set(
  ['version', 'id', 'event', 'receivedAt', 'sessionId', 'data'],
)
// Event names already exclude creds/history/media updates. These keys would smuggle the
// same material inside an accepted event; none of them belongs in a delivered WhatsApp
// notification, so reject the body instead of retaining it.
const forbiddenKeys: ReadonlySet<string> = new Set([
  'mediaData', 'qr', 'historySync', 'historySyncNotification', 'appStateSyncKeyShare',
  'pairingEphemeralKeyPair', 'advSecretKey', 'noiseKey', 'signedIdentityKey',
  'signedPreKey', 'registrationId', 'rootKey', 'appStateSyncKey',
  'accountSignatureKey',
])
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// The bridge uses randomUUID (v4); the legacy archive shadow derives v8 IDs. Accept both and
// every other UUID version: the header/body match is the contract, not the version nibble.
export function isEventId(id: string): boolean {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate one signed envelope against the exact bridge delivery shape. The whole body is
 * authenticated and capped at 120 KiB before this runs; this function only decides whether
 * the event belongs in the queue and how many items it carries.
 */
export function parseEvent(raw: QueueBytes): ParseResult {
  let value: unknown
  try {
    value = JSON.parse(decoder.decode(raw))
  } catch {
    return { ok: false, code: 'invalid_envelope' }
  }
  if (!isRecord(value) || Object.keys(value).some(key => !envelopeKeys.has(key))) {
    return { ok: false, code: 'invalid_envelope' }
  }

  const { version, id, event, receivedAt, sessionId, data } = value
  if (version !== 1 || typeof id !== 'string' || !isEventId(id) ||
    typeof event !== 'string' || !('data' in value) ||
    typeof receivedAt !== 'number' || !Number.isSafeInteger(receivedAt) || receivedAt <= 0 ||
    (sessionId !== undefined && (typeof sessionId !== 'string' ||
      sessionId.length === 0 || sessionId.length > 128))) {
    return { ok: false, code: 'invalid_envelope' }
  }
  if (!accepted.has(event)) return { ok: false, code: 'unknown_event' }
  if (hasForbiddenKey(data)) return { ok: false, code: 'forbidden_payload' }

  const itemCount = validateData(event as AcceptedEvent, data)
  if (itemCount === undefined) return { ok: false, code: 'invalid_shape' }
  return { ok: true, value: { id, event: event as AcceptedEvent, itemCount } }
}

function hasForbiddenKey(root: unknown): boolean {
  const stack: unknown[] = [root]
  let visited = 0
  while (stack.length) {
    // The 120 KiB body cap already bounds this walk; the counter only guards pathological
    // nesting from turning a rejection into a timeout.
    if (++visited > 200_000) return true
    const value = stack.pop()
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item)
      continue
    }
    if (!isRecord(value)) continue
    for (const [key, nested] of Object.entries(value)) {
      if (forbiddenKeys.has(key)) return true
      stack.push(nested)
    }
  }
  return false
}

function validateData(event: AcceptedEvent, data: unknown): number | undefined {
  switch (event) {
    case 'messages.upsert':
      return validateUpsert(data)
    case 'messages.update':
      return validateArray(data, item => isRecord(item) && isMessageKey(item.key) &&
        isRecord(item.update))
    case 'messages.delete':
      return validateDelete(data)
    case 'messages.reaction':
      return validateArray(data, item => isRecord(item) && isMessageKey(item.key) &&
        isReaction(item.reaction))
    case 'message-receipt.update':
      return validateArray(data, item => isRecord(item) && isMessageKey(item.key) &&
        isReceipt(item.receipt))
  }
}

function validateUpsert(data: unknown): number | undefined {
  if (!isRecord(data) || Object.keys(data).some(key =>
    key !== 'messages' && key !== 'type' && key !== 'requestId')) return
  if (data.type !== 'notify' ||
    (data.requestId !== undefined && typeof data.requestId !== 'string')) return
  const messages = data.messages
  if (!Array.isArray(messages) || messages.length === 0) return
  for (const message of messages) {
    if (!isRecord(message) || !isMessageKey(message.key)) return
    if (message.message !== undefined && message.message !== null &&
      !isRecord(message.message)) return
  }
  return messages.length
}

function validateArray(data: unknown, valid: (item: unknown) => boolean): number | undefined {
  if (!Array.isArray(data) || data.length === 0) return
  for (const item of data) {
    if (!valid(item)) return
  }
  return data.length
}

function validateDelete(data: unknown): number | undefined {
  if (!isRecord(data)) return
  const hasKeys = data.keys !== undefined
  const hasAll = data.jid !== undefined || data.all !== undefined
  if (hasKeys === hasAll) return

  if (hasKeys) {
    if (Object.keys(data).length !== 1) return
    const keys = data.keys
    if (!Array.isArray(keys) || keys.length === 0) return
    for (const key of keys) {
      if (!isMessageKey(key)) return
    }
    return keys.length
  }

  if (Object.keys(data).some(key => key !== 'jid' && key !== 'all')) return
  if (typeof data.jid !== 'string' || data.jid.length === 0 || data.jid.length > 256) return
  if (data.all !== true) return
  return 1
}

function isReaction(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.text !== undefined && value.text !== null && typeof value.text !== 'string') return false
  if (value.key !== undefined && value.key !== null && !isMessageKey(value.key)) return false
  return true
}

function isReceipt(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.userJid !== undefined && value.userJid !== null &&
    (typeof value.userJid !== 'string' || value.userJid.length === 0)) return false
  return true
}

function isMessageKey(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 512) return false
  for (const field of ['remoteJid', 'participant', 'participantAlt', 'remoteJidAlt']) {
    const found = value[field]
    if (found === undefined || found === null) continue
    // Baileys cleanMessage() writes an absent direct-message participant/alias as ''. Treat
    // that as absent: handoff canonicalizes it to null, so the effect key is unchanged.
    if (typeof found !== 'string' || found.length > 512) return false
  }
  if (value.fromMe !== undefined && value.fromMe !== null && typeof value.fromMe !== 'boolean') {
    return false
  }
  return true
}
