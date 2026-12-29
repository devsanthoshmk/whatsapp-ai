import type { WorkDb } from './types.ts'

const DAY = 86_400_000
const HOUR = DAY / 24
const MAX_ROWS = 32
const MAX_STORED_ROWS = 64
const MAX_EXCERPTS = 4

export interface PiHistoryContext {
  scopeHash: string
  receivedAt: number
}

interface Message {
  timestampMs: number
  text: string
}

export interface HistoryRequest {
  fromMs: number
  toMs: number
  topic?: string
  expand: boolean
}

export async function captureHistory(
  db: WorkDb, context: PiHistoryContext, jobId: string, text: string, now: number,
): Promise<void> {
  const expiresAt = context.receivedAt + DAY
  if (expiresAt <= now) return
  await db.prepare(`
    INSERT INTO work_pi_history (job_id, scope_hash, received_at, expires_at, text)
    SELECT ?, ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM work_pi_history ORDER BY expires_at LIMIT 1 OFFSET ?
    )
    ON CONFLICT(job_id) DO NOTHING
  `).bind(jobId, context.scopeHash, context.receivedAt, expiresAt, text.slice(0, 2000),
    MAX_STORED_ROWS - 1).run()
}

export async function purgeHistory(db: WorkDb, now: number): Promise<void> {
  await db.prepare(`
    DELETE FROM work_pi_history WHERE job_id IN (
      SELECT job_id FROM work_pi_history WHERE expires_at <= ? ORDER BY expires_at LIMIT 20
    )
  `).bind(now).run()
}

export function historyRequest(
  receivedAt: number, date?: string, topic?: string,
): HistoryRequest | null {
  const fromMs = date ? Date.parse(date) : receivedAt - (topic ? DAY : HOUR)
  if (!Number.isFinite(fromMs) || (date && new Date(fromMs).toISOString().slice(0, 10) !== date)) return null
  return {
    fromMs, toMs: date ? Math.min(receivedAt, fromMs + DAY) : receivedAt,
    ...(topic && { topic }), expand: !date && !topic,
  }
}

/** Reads the authenticated runtime scope. Search filters only the bounded indexed window. */
export async function readHistory(db: WorkDb, scope: PiHistoryContext, request: HistoryRequest, now: number) {
  const readWindow = async (fromMs: number): Promise<Message[]> => {
    const rows = await db.prepare(`
      SELECT received_at AS timestampMs, text FROM work_pi_history
      WHERE scope_hash = ? AND received_at >= ? AND received_at < ? AND expires_at > ?
      ORDER BY received_at DESC, job_id DESC LIMIT ?
    `).bind(scope.scopeHash, Math.max(fromMs, now - DAY + 1), request.toMs, now, MAX_ROWS).all<Message>()
    return rows.results
  }

  let fromMs = request.fromMs
  let rows = await readWindow(fromMs)
  if (request.expand && rows.length < 3) {
    fromMs = scope.receivedAt - DAY
    rows = await readWindow(fromMs)
  }
  const topic = request.topic?.toLowerCase()
  const messages = (topic ? rows.filter(row => row.text.toLowerCase().includes(topic)) : rows)
    .slice(0, MAX_EXCERPTS).reverse().map(row => ({
      timestampMs: row.timestampMs,
      text: Array.from(row.text.replace(/[\p{Cc}]/gu, ' ')).slice(0, 110).join(''),
    }))
  return { messages, fromMs, toMs: request.toMs }
}

export function historyCoverage(result: Awaited<ReturnType<typeof readHistory>>): string {
  const format = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
  const { messages, fromMs, toMs } = result
  if (!messages.length) {
    return fromMs < toMs
      ? `No captured matches in ${format(fromMs)} to ${format(toMs)} UTC.`
      : 'No captured messages in the requested UTC window.'
  }
  const label = messages.length === 1 ? 'excerpt' : 'excerpts'
  return `Partial history: ${messages.length} ${label}, ${format(messages[0]!.timestampMs)} to ${format(messages.at(-1)!.timestampMs)} UTC.`
}
