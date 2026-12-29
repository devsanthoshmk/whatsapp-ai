import { readConfig, utcDay } from './config.ts'
import type { WorkEnv } from './types.ts'

// One preview request covers up to five result RPCs. Job writes are reserved separately.
export const PI_PREVIEW_REQUESTS_PER_DAY = 120
export const PI_RELAY_BYTES_PER_DAY = 3_200 * 1024
// The 100,000 daily DO SQLite write ceiling is shared with other objects and cleanup.
export const PI_DO_ROWS_PER_DAY = 89_600
// These admission charges match migration 0014's insert trigger.
export const PI_DO_ROWS_PER_JOB = 512
export const PI_D1_WRITES_PER_JOB = 32

const budgets = {
  // Reserve the first moon and the outcome together so intermediate frames can be skipped.
  reactionStart: { column: 'pi_reactions', units: 2, limit: null, writes: 4 },
  reactionStep: { column: 'pi_reactions', units: 1, limit: null, writes: 4 },
  preview: { column: 'pi_preview_requests', units: 1, limit: PI_PREVIEW_REQUESTS_PER_DAY, writes: 8 },
  // 16 KiB mutation response + up to 120 KiB webhook echo + protocol allowance.
  relay: { column: 'pi_relay_bytes', units: 160 * 1024, limit: PI_RELAY_BYTES_PER_DAY, writes: 4 },
} as const

export async function reservePiResources(
  env: WorkEnv, kind: keyof typeof budgets, now: number,
): Promise<boolean> {
  const { column, units, limit, writes } = budgets[kind]
  const d1Cap = readConfig(env).d1WritesPerDay
  const result = await env.DB.prepare(`
    INSERT INTO work_daily_usage (day_utc, ${column}, d1_writes_est, updated_at)
    SELECT ?, ?, ?, ? WHERE ? <= ?
    ON CONFLICT(day_utc) DO UPDATE SET
      ${column} = ${column} + excluded.${column},
      d1_writes_est = d1_writes_est + excluded.d1_writes_est,
      updated_at = excluded.updated_at
    WHERE (? IS NULL OR ${column} + excluded.${column} <= ?)
      AND d1_writes_est + excluded.d1_writes_est <= ?
    RETURNING day_utc
  `).bind(utcDay(now), units, writes, now, writes, d1Cap, limit, limit, d1Cap).first()
  return result !== null
}
