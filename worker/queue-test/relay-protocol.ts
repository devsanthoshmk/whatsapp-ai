const encoder = new TextEncoder()

/**
 * Operations the relay may execute. Keep in sync with `bridge/src/link.ts` and the contract
 * in `docs/bridge.md`.
 *
 * `groups.create`, `messages.react` and `messages.text` are the only mutations. They are allowlisted but
 * additionally gated by RELAY_MUTATIONS_ENABLED (default false), both here and in the bridge,
 * so a read-only deployment still refuses them. No other operation is widened.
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
  'groups.create',
  'groups.invite-code',
  'groups.invite-info',
  'groups.list',
  'groups.metadata',
  'groups.requests',
  'messages.react',
  'messages.text',
])

/** Mutations require the separate gate, even though they are allowlisted. */
export const relayMutationOperations: ReadonlySet<string> = new Set([
  'groups.create',
  'messages.react',
  'messages.text',
])

export function relayMutationsEnabled(value: string | undefined): boolean {
  return value === 'true'
}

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

/**
 * The work Worker proves itself with a purpose-separated token. The public caller bearer is
 * read-only, so holding it never authorizes a mutation even when the queue gate is open.
 */
export async function workToken(secret: string) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('v1.work')))
}

/** The bridge accepts the same idempotency key format the queue Worker forwards. */
export function validIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value)
}

export function safeEqual(left: string, right: string) {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}

/**
 * The public relay surface is `/link` only. `/work` is served by a named entrypoint that a
 * service binding can reach and a workers.dev URL cannot, so a mutation is never routable
 * through the public fetch even before the HMAC and gate checks run.
 */
export function publicOperationName(path: string): string | null {
  return /^\/link\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)?.[1] ?? null
}

export function workOperationName(path: string): string | null {
  return /^\/work\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)?.[1] ?? null
}

export function relayRequestAllowed(method: string, path: string, mutationsEnabled = false) {
  if (method === 'GET' && path === '/v1/status') return true
  if (method !== 'POST') return false
  const match = /^\/v1\/operations\/([a-z0-9.-]+)$/.exec(path)
  if (!match || !relayOperations.has(match[1])) return false
  if (relayMutationOperations.has(match[1]) && !mutationsEnabled) return false
  return true
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
