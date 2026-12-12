const encoder = new TextEncoder()

/**
 * Read-only operations the relay may execute. Keep in sync with
 * `bridge/src/link.ts` and the contract in `docs/bridge.md`.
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
  'groups.invite-code',
  'groups.invite-info',
  'groups.list',
  'groups.metadata',
  'groups.requests',
])

export const MAX_PENDING_CALLS = 4
export const CALL_TIMEOUT_MS = 20000
export const HELLO_TIMEOUT_MS = 5000
export const MAX_CALL_BODY_BYTES = 360448
export const MAX_CALL_RESPONSE_BYTES = 307200

/** Response statuses that can carry the relayed JSON body. */
export function validRelayStatus(status: number) {
  return Number.isInteger(status) && status >= 200 && status <= 599 &&
    status !== 204 && status !== 205 && status !== 304
}

export function normalizeSecret(value: string | undefined) {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  const unquoted = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed
  return /^[0-9a-f]{64}$/.test(unquoted) ? unquoted : undefined
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function linkToken(secret: string, purpose: 'hello' | 'caller') {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('v1.' + purpose)))
}

export function safeEqual(left: string, right: string) {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}

export function relayRequestAllowed(method: string, path: string) {
  if (method === 'GET' && path === '/v1/status') return true
  if (method !== 'POST') return false
  const match = /^\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)
  return Boolean(match && relayOperations.has(match[1]))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
