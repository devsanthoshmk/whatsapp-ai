export const DEFAULT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro'

/** Leave account-wide room for other callers and unestimated maintenance. */
export const HARD_AI_NEURONS_PER_DAY = 9_000
export const HARD_D1_WRITES_PER_DAY = 90_000
/** Match the legacy retention batch size to bound the steady-state delete backlog. */
export const HARD_JOBS_PER_DAY = 2_000
/**
 * Every private `groups.create` attempt costs one internal Worker request, one queue Worker
 * request, one DO request and one bridge call, so bound it well below any shared ceiling.
 * The cap is charged before the relay and includes replays and retries of the same key.
 */
export const HARD_GROUP_TOOLS_PER_DAY = 50

/** Conservative reservation per model call; the real granite cost is about 3 neurons. */
export const AI_NEURON_RESERVATION = 25
/** Estimated D1 write budget charged for each created job, including finish writes. */
export const D1_WRITE_BUDGET_PER_JOB = 12
/** Envelope marker, admission completion and its usage-counter write. */
export const ENVELOPE_WRITE_BUDGET = 4

export const MAX_JOB_ATTEMPTS = 2
export const MAX_JOBS_PER_ENVELOPE = 5
export const MAX_REPLY_ATTEMPTS = 2
export const REPLY_RETRY_DELAY_MS = 250
export const AI_TIMEOUT_MS = 10_000
export const MAX_PROMPT_CHARS = 2000
export const MAX_REPLY_CHARS = 1000
export const MAX_HANDOFF_BODY_BYTES = 64 * 1024
export const JOB_LEASE_MS = 60_000
export const RECOVERY_LIMIT = 20
/** Recovery waits two leases before touching a running claim, so a live sender keeps it. */
export const RECOVERY_STALE_MS = 120_000
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** An abandoned pending marker is safe to delete after a day; no queue delivery lives that long. */
export const PURGE_PENDING_MS = 24 * 60 * 60 * 1000
/**
 * Bounded per purge. 2,000 covers the queue's own 70% stop line (~2,333 small deliveries/day)
 * while keeping a single invocation's delete batch well inside the D1 write cap. Actual cost
 * is the number of rows deleted, not this ceiling.
 */
export const PURGE_LIMIT = 2000

/** Only the reviewed free-tier model may be selected. Anything else falls back to it. */
export const ALLOWED_MODELS: ReadonlySet<string> = new Set([
  '@cf/ibm-granite/granite-4.0-h-micro',
])

export interface WorkConfig {
  model: string
  aiNeuronsPerDay: number
  d1WritesPerDay: number
  jobsPerDay: number
  groupToolsPerDay: number
  replyEnabled: boolean
  /** The private `groups.create` tool route is off unless the operator enables it. */
  groupToolEnabled: boolean
  jidAllowlist: ReadonlySet<string>
}

function boundedInt(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return 0
  return Math.min(parsed, max)
}

/**
 * The allowlist is exact and fail-closed. Only ordinary user DMs and groups are accepted;
 * status, broadcast and newsletter chats can never be enabled. An empty value disables every
 * chat, so the committed configuration processes nothing.
 */
export function parseAllowlist(value: string | undefined, maxEntries = 20): ReadonlySet<string> {
  if (value === undefined) return new Set()
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean)
  const allowed = new Set<string>()
  for (const entry of entries.slice(0, maxEntries)) {
    if (entry.length > 128) continue
    if (!/^[0-9A-Za-z:_@.-]+@(s\.whatsapp\.net|g\.us)$/.test(entry)) continue
    allowed.add(entry)
  }
  return allowed
}

export function isOrdinaryPiChat(jid: string): boolean {
  return /^(?:\d{1,24}(?::\d{1,5})?@(?:s\.whatsapp\.net|lid)|\d{1,24}(?:-\d{1,24})?@g\.us)$/.test(jid)
}

export function piChatAllowed(jid: string, exact: ReadonlySet<string>, allChats: string | undefined): boolean {
  return allChats === 'true' ? isOrdinaryPiChat(jid) : exact.has(jid)
}

export function readConfig(env: {
  AI_MODEL?: string
  MAX_AI_NEURONS_PER_DAY?: string
  MAX_D1_WRITES_PER_DAY?: string
  MAX_JOBS_PER_DAY?: string
  MAX_GROUP_TOOLS_PER_DAY?: string
  REPLY_ENABLED?: string
  GROUP_TOOL_ENABLED?: string
  WORK_TEST_JID_ALLOWLIST?: string
}): WorkConfig {
  const requested = env.AI_MODEL?.trim()
  return {
    model: requested && ALLOWED_MODELS.has(requested) ? requested : DEFAULT_MODEL,
    aiNeuronsPerDay: boundedInt(
      env.MAX_AI_NEURONS_PER_DAY, HARD_AI_NEURONS_PER_DAY, HARD_AI_NEURONS_PER_DAY,
    ),
    d1WritesPerDay: boundedInt(
      env.MAX_D1_WRITES_PER_DAY, HARD_D1_WRITES_PER_DAY, HARD_D1_WRITES_PER_DAY,
    ),
    jobsPerDay: boundedInt(env.MAX_JOBS_PER_DAY, HARD_JOBS_PER_DAY, HARD_JOBS_PER_DAY),
    groupToolsPerDay: boundedInt(
      env.MAX_GROUP_TOOLS_PER_DAY, HARD_GROUP_TOOLS_PER_DAY, HARD_GROUP_TOOLS_PER_DAY,
    ),
    replyEnabled: env.REPLY_ENABLED === 'true',
    groupToolEnabled: env.GROUP_TOOL_ENABLED === 'true',
    jidAllowlist: parseAllowlist(env.WORK_TEST_JID_ALLOWLIST),
  }
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}
