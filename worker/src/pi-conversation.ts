import type { WorkDb } from './types.ts'

/**
 * Minimal expiring state and daily public-tool accounting for Pi jobs.
 *
 * Conversation turns are scoped by the same runtime-derived scope hash as history, capped to
 * a few short turns, and expire after 24 hours so a real same-chat follow-up has context without
 * keeping a long-term archive. Public tool use reserves a daily slot before any external call.
 */
export const PI_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_CONVERSATION_TURNS = 3
export const MAX_CONVERSATION_ROWS = 64
export const MAX_CONVERSATION_TEXT_CHARS = 300
export const CONVERSATION_PROMPT_CHARS = 1200

// One basic Tavily request is one credit. Even a 31-day month fits 1,000 free credits.
export const MAX_PUBLIC_SEARCHES_PER_DAY = Math.floor(1_000 / 31)
export const MAX_PUBLIC_READS_PER_DAY = 2 * MAX_PUBLIC_SEARCHES_PER_DAY
export const MAX_SKILL_SELECTORS_PER_DAY = 10

export interface ConversationTurn {
  timestampMs: number
  user: string
  assistant: string
}

export interface ConversationContext {
  coverage: string
  turns: ConversationTurn[]
}

export type PublicUsageKind = 'search' | 'read' | 'selector'

function clean(value: string, max: number): string {
  return Array.from(value.replace(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, max).join('')
}

export async function captureConversation(
  db: WorkDb,
  scopeHash: string,
  jobId: string,
  receivedAt: number,
  userText: string,
  assistantText: string,
  now: number,
): Promise<void> {
  const user = clean(userText, MAX_CONVERSATION_TEXT_CHARS)
  const assistant = clean(assistantText, MAX_CONVERSATION_TEXT_CHARS)
  if (!user || !assistant) return
  const expiresAt = now + PI_CONTEXT_TTL_MS
  await db.prepare(`
    INSERT INTO work_pi_conversations
      (scope_hash, job_id, received_at, expires_at, user_text, assistant_text)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM work_pi_conversations ORDER BY expires_at LIMIT 1 OFFSET ?
    )
    ON CONFLICT(scope_hash, job_id) DO NOTHING
  `).bind(scopeHash, jobId, receivedAt, expiresAt, user, assistant, MAX_CONVERSATION_ROWS - 1).run()
}

export async function readConversation(
  db: WorkDb, scopeHash: string, beforeMs: number, now: number,
): Promise<ConversationContext> {
  const rows = await db.prepare(`
    SELECT received_at AS timestampMs, user_text AS user, assistant_text AS assistant
    FROM work_pi_conversations
    WHERE scope_hash = ? AND received_at < ? AND expires_at > ?
    ORDER BY received_at DESC, job_id DESC LIMIT ?
  `).bind(scopeHash, beforeMs, now, MAX_CONVERSATION_TURNS).all<ConversationTurn>()
  const turns: ConversationTurn[] = []
  let used = 0
  for (const row of rows.results) {
    const user = clean(row.user, MAX_CONVERSATION_TEXT_CHARS)
    const assistant = clean(row.assistant, MAX_CONVERSATION_TEXT_CHARS)
    const cost = user.length + assistant.length + 24
    if (used + cost > CONVERSATION_PROMPT_CHARS) break
    used += cost
    turns.push({ timestampMs: row.timestampMs, user, assistant })
  }
  turns.reverse()
  const coverage = turns.length
    ? `Recent turns in this chat (partial, newest last): ${turns.length} turn${turns.length === 1 ? '' : 's'}, ` +
      `${new Date(turns[0]!.timestampMs).toISOString().slice(0, 16).replace('T', ' ')} to ` +
      `${new Date(turns.at(-1)!.timestampMs).toISOString().slice(0, 16).replace('T', ' ')} UTC.`
    : 'No stored recent turns in this chat.'
  return { coverage, turns }
}

export async function purgeConversation(db: WorkDb, now: number): Promise<void> {
  await db.prepare(`
    DELETE FROM work_pi_conversations WHERE rowid IN (
      SELECT rowid FROM work_pi_conversations WHERE expires_at <= ? ORDER BY expires_at LIMIT 20
    )
  `).bind(now).run()
}

const USAGE_COLUMN: Record<PublicUsageKind, string> = {
  search: 'searches',
  read: 'reads',
  selector: 'selectors',
}

/** Reserve one daily public-tool slot. Returns false at the hard cap or on any D1 failure. */
export async function reservePublicUsage(
  db: WorkDb, day: string, now: number, kind: PublicUsageKind, maxPerDay: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(maxPerDay) || maxPerDay < 1) return false
  const column = USAGE_COLUMN[kind]
  const result = await db.prepare(`
    INSERT INTO work_pi_public_usage (day_utc, searches, reads, selectors, updated_at)
    SELECT ?, ${column === 'searches' ? 1 : 0}, ${column === 'reads' ? 1 : 0},
      ${column === 'selectors' ? 1 : 0}, ?
    WHERE ? >= 1
    ON CONFLICT(day_utc) DO UPDATE SET
      ${column} = ${column} + 1,
      updated_at = excluded.updated_at
    WHERE ${column} < ?
  `).bind(day, now, maxPerDay, maxPerDay).run()
  return result.meta.changes > 0
}

export async function reservePublicCall(
  db: WorkDb, day: string, now: number, kind: PublicUsageKind, maxPerDay: number,
): Promise<boolean> {
  try {
    return await reservePublicUsage(db, day, now, kind, maxPerDay)
  } catch {
    return false
  }
}

export async function purgePublicUsage(db: WorkDb, now: number): Promise<void> {
  const cutoff = new Date(now - 3 * PI_CONTEXT_TTL_MS).toISOString().slice(0, 10)
  await db.prepare('DELETE FROM work_pi_public_usage WHERE day_utc < ?').bind(cutoff).run()
}
