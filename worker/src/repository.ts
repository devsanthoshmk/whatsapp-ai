import { HARD_JOBS_PER_DAY, JOB_LEASE_MS, RECOVERY_STALE_MS, utcDay } from './config.ts'
import type { WorkDb, WorkResult } from './types.ts'

export type JobState =
  | 'admitted'
  | 'running'
  | 'ready'
  | 'replied'
  | 'failed'
  | 'rejected'
  | 'reconcile'

export type AdmissionState = 'pending' | 'complete'

export interface EnvelopeClaim {
  created: boolean
  state: AdmissionState
}

export interface WorkJobRow {
  id: string
  envelope_id: string
  session_id: string
  effect_key: string
  message_id: string
  chat_jid: string
  sender_jid: string | null
  from_me: number
  message_timestamp: number | null
  state: JobState
  run_token: string | null
  attempts: number
  model: string | null
  prompt_chars: number | null
  ai_input_tokens: number | null
  ai_output_tokens: number | null
  reserved_neurons: number
  used_neurons: number
  reply_text: string | null
  reply_idempotency_key: string
  reply_message_id: string | null
  reply_state: string | null
  reply_attempts: number
  error_code: string | null
  day_utc: string
  created_at: number
  updated_at: number
  started_at: number | null
  finished_at: number | null
}

export interface DailyUsageRow {
  day_utc: string
  jobs_created: number
  ai_calls: number
  ai_neurons_est: number
  replies_sent: number
  rejected: number
  d1_writes_est: number
  group_tools: number
  updated_at: number
}

export interface NewJob {
  id: string
  envelopeId: string
  sessionId: string
  effectKey: string
  messageId: string
  chatJid: string
  senderJid: string | null
  fromMe: boolean
  messageTimestamp: number | null
  replyIdempotencyKey: string
  dayUtc: string
  now: number
}

export interface ReadyFields {
  replyText: string
  model: string
  promptChars: number
  inputTokens: number
  outputTokens: number
  reservedNeurons: number
  usedNeurons: number
  now: number
}

function changed(result: WorkResult): boolean {
  return result.meta.changes === 1
}

/**
 * Charge one conservative envelope budget before writing the marker and its completion. The
 * first row of a day is admitted only when the whole budget fits the configured ceiling, so a
 * cap below one envelope (or zero) fails closed instead of creating a free first row.
 */
export async function chargeEnvelopeWrite(
  db: WorkDb, day: string, now: number, d1WritesPerDay: number, budget: number,
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    SELECT ?, 0, 0, 0, 0, 0, ?, ?
    WHERE ? <= ? AND ? <= ?
    ON CONFLICT(day_utc) DO UPDATE SET
      d1_writes_est = d1_writes_est + excluded.d1_writes_est,
      updated_at = excluded.updated_at
    WHERE d1_writes_est + excluded.d1_writes_est <= ?
  `).bind(
    day, budget, now, budget, d1WritesPerDay, budget, d1WritesPerDay,
    d1WritesPerDay,
  ).run()
  return changed(result)
}

/**
 * Envelope-level admission marker. The marker starts `pending`, so a crash after this write
 * is resumable: a redelivery keeps filling in jobs until `completeEnvelope` runs. Only a
 * complete marker suppresses admission.
 */
export async function claimEnvelope(
  db: WorkDb, envelopeId: string, event: string, itemCount: number, now: number,
): Promise<EnvelopeClaim> {
  const result = await db.prepare(`
    INSERT INTO work_envelopes
      (envelope_id, event, item_count, admission_state, jobs_created, duplicates, skipped,
       reject_code, created_at, completed_at)
    VALUES (?, ?, ?, 'pending', 0, 0, 0, NULL, ?, NULL)
    ON CONFLICT(envelope_id) DO NOTHING
  `).bind(envelopeId, event, itemCount, now).run()
  if (changed(result)) return { created: true, state: 'pending' }
  const row = await db.prepare(
    'SELECT admission_state FROM work_envelopes WHERE envelope_id = ?',
  ).bind(envelopeId).first<{ admission_state: AdmissionState }>()
  return { created: false, state: row?.admission_state ?? 'pending' }
}

export async function completeEnvelope(
  db: WorkDb, envelopeId: string, fields: {
    jobsCreated: number
    duplicates: number
    skipped: number
    rejectCode: string | null
    now: number
  },
): Promise<void> {
  await db.prepare(`
    UPDATE work_envelopes
    SET admission_state = 'complete', jobs_created = ?, duplicates = ?, skipped = ?,
        reject_code = ?, completed_at = ?
    WHERE envelope_id = ? AND admission_state = 'pending'
  `).bind(
    fields.jobsCreated, fields.duplicates, fields.skipped, fields.rejectCode, fields.now,
    envelopeId,
  ).run()
}

export async function readEnvelope(
  db: WorkDb, envelopeId: string,
): Promise<{ admission_state: AdmissionState } | null> {
  return db.prepare(
    'SELECT admission_state FROM work_envelopes WHERE envelope_id = ?',
  ).bind(envelopeId).first<{ admission_state: AdmissionState }>()
}

/**
 * Reserve one job's conservative D1-write budget before its insert. The conditional upsert is
 * one D1 write, so two concurrent handoffs cannot both pass the ceiling. The daily job count
 * itself is enforced atomically by `insertJob`, not by this estimate.
 */
export async function reserveJobWrite(
  db: WorkDb, day: string, now: number, limits: {
    d1WritesPerDay: number
    writeBudget: number
  },
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    SELECT ?, 0, 0, 0, 0, 0, ?, ?
    WHERE ? <= ?
    ON CONFLICT(day_utc) DO UPDATE SET
      d1_writes_est = d1_writes_est + excluded.d1_writes_est,
      updated_at = excluded.updated_at
    WHERE d1_writes_est + excluded.d1_writes_est <= ?
  `).bind(
    day, limits.writeBudget, now,
    limits.writeBudget, limits.d1WritesPerDay,
    limits.d1WritesPerDay,
  ).run()
  return changed(result)
}

/** Count a successfully inserted job; the D1 budget was reserved before the insert. */
export async function noteJobCreated(db: WorkDb, day: string, now: number): Promise<void> {
  await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    VALUES (?, 1, 0, 0, 0, 0, 0, ?)
    ON CONFLICT(day_utc) DO UPDATE SET
      jobs_created = jobs_created + 1,
      updated_at = excluded.updated_at
  `).bind(day, now).run()
}

/**
 * Reserve one private group-tool attempt against the UTC day's hard cap. The conditional
 * upsert is a single D1 write, so concurrent attempts cannot both pass the last slot. The
 * write is charged to the shared D1 estimate, but only the tool cap can reject here; a tool
 * call adds one write, far below the D1 ceiling even when the cap is exhausted.
 */
export async function reserveGroupTool(
  db: WorkDb, day: string, now: number, maxPerDay: number,
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO work_daily_usage (day_utc, group_tools, d1_writes_est, updated_at)
    SELECT ?, 1, 1, ?
    WHERE ? >= 1
    ON CONFLICT(day_utc) DO UPDATE SET
      group_tools = group_tools + 1,
      d1_writes_est = d1_writes_est + 1,
      updated_at = excluded.updated_at
    WHERE group_tools < ?
  `).bind(day, now, maxPerDay, maxPerDay).run()
  return changed(result)
}

/** Count writes that are deliberately not admission-gated, such as retention deletes. */
export async function noteD1Writes(
  db: WorkDb, day: string, now: number, writes: number,
): Promise<void> {
  if (!Number.isSafeInteger(writes) || writes <= 0) return
  await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    VALUES (?, 0, 0, 0, 0, 0, ?, ?)
    ON CONFLICT(day_utc) DO UPDATE SET
      d1_writes_est = d1_writes_est + excluded.d1_writes_est,
      updated_at = excluded.updated_at
  `).bind(day, writes, now).run()
}

export async function insertJob(
  db: WorkDb, job: NewJob, maxJobsPerDay = HARD_JOBS_PER_DAY,
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO work_jobs (
      id, envelope_id, session_id, effect_key, message_id, chat_jid, sender_jid, from_me,
      message_timestamp, state, run_token, attempts, model, prompt_chars, ai_input_tokens,
      ai_output_tokens, reserved_neurons, used_neurons, reply_text, reply_idempotency_key,
      reply_message_id, reply_state, reply_attempts, error_code, day_utc, created_at,
      updated_at, started_at, finished_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', NULL, 0, NULL, NULL, NULL, NULL, 0, 0,
      NULL, ?, NULL, NULL, 0, NULL, ?, ?, ?, NULL, NULL
    WHERE (SELECT COUNT(*) FROM work_jobs WHERE day_utc = ?) < ?
      AND NOT EXISTS (
        SELECT 1 FROM work_jobs WHERE session_id = ? AND effect_key = ?
      )
    ON CONFLICT(session_id, effect_key) DO NOTHING
  `).bind(
    job.id, job.envelopeId, job.sessionId, job.effectKey, job.messageId, job.chatJid,
    job.senderJid, job.fromMe ? 1 : 0, job.messageTimestamp, job.replyIdempotencyKey,
    job.dayUtc, job.now, job.now, job.dayUtc, maxJobsPerDay, job.sessionId, job.effectKey,
  ).run()
  return changed(result)
}

/** Distinguish an existing effect from a job-cap rejection after a zero-change insert. */
export async function findJobByEffect(
  db: WorkDb, sessionId: string, effectKey: string,
): Promise<{ id: string } | null> {
  return db.prepare(
    'SELECT id FROM work_jobs WHERE session_id = ? AND effect_key = ? LIMIT 1',
  ).bind(sessionId, effectKey).first<{ id: string }>()
}

/**
 * Jobs this envelope may still run. Stale `running` rows are reclaimable only while attempts
 * remain, and a `ready` row with a stored reply is claimable only after its previous runner
 * released or its lease expired, so a live runner keeps ownership through the send.
 */
export async function runnableJobs(
  db: WorkDb, envelopeId: string, now: number, limits: {
    maxAttempts: number
    maxJobs: number
  },
): Promise<WorkJobRow[]> {
  const staleBefore = now - JOB_LEASE_MS
  const result = await db.prepare(`
    SELECT * FROM work_jobs
    WHERE envelope_id = ?
      AND (
        state = 'admitted'
        OR (state = 'failed' AND attempts < ?)
        OR (state = 'running' AND started_at < ? AND attempts < ?)
        OR (
          state = 'ready' AND reply_text IS NOT NULL AND attempts < ?
          AND (run_token IS NULL OR updated_at < ?)
          AND (reply_state IS NULL OR reply_state = 'retryable')
        )
      )
    ORDER BY created_at
    LIMIT ?
  `).bind(
    envelopeId, limits.maxAttempts, staleBefore, limits.maxAttempts,
    limits.maxAttempts, staleBefore, limits.maxJobs,
  ).all<WorkJobRow>()
  return result.results
}

export async function claimJob(
  db: WorkDb, jobId: string, runToken: string, now: number, limits: {
    maxAttempts: number
  },
): Promise<boolean> {
  const staleBefore = now - JOB_LEASE_MS
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = CASE WHEN state = 'ready' THEN 'ready' ELSE 'running' END,
        run_token = ?, started_at = ?, attempts = attempts + 1,
        updated_at = ?
    WHERE id = ?
      AND (
        state = 'admitted'
        OR (state = 'failed' AND attempts < ?)
        OR (state = 'running' AND started_at < ? AND attempts < ?)
        OR (
          state = 'ready' AND reply_text IS NOT NULL AND attempts < ?
          AND (run_token IS NULL OR updated_at < ?)
          AND (reply_state IS NULL OR reply_state = 'retryable')
        )
      )
  `).bind(
    runToken, now, now, jobId, limits.maxAttempts, staleBefore, limits.maxAttempts,
    limits.maxAttempts, staleBefore,
  ).run()
  return changed(result)
}

/**
 * Reserve one model call against the current UTC day's neuron and D1-write budgets before
 * the call. The reservation is deliberately larger than the measured granite cost, so the
 * counter overestimates and the hard stop is reached early.
 */
export async function reserveAiCall(
  db: WorkDb, day: string, now: number, limits: {
    reservation: number
    neuronsPerDay: number
    maxCalls: number
    d1WritesPerDay: number
  },
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    SELECT ?, 0, 1, ?, 0, 0, 1, ?
    WHERE ? <= ? AND ? <= ? AND ? >= 1
    ON CONFLICT(day_utc) DO UPDATE SET
      ai_calls = ai_calls + 1,
      ai_neurons_est = ai_neurons_est + excluded.ai_neurons_est,
      d1_writes_est = d1_writes_est + 1,
      updated_at = excluded.updated_at
    WHERE ai_calls < ? AND ai_neurons_est + excluded.ai_neurons_est <= ?
      AND d1_writes_est + 1 <= ?
  `).bind(
    day, limits.reservation, now,
    limits.reservation, limits.neuronsPerDay,
    1, limits.d1WritesPerDay,
    limits.maxCalls,
    limits.maxCalls, limits.neuronsPerDay, limits.d1WritesPerDay,
  ).run()
  return changed(result)
}

export async function markJobReady(
  db: WorkDb, jobId: string, runToken: string, fields: ReadyFields,
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = 'ready', reply_text = ?, model = ?, prompt_chars = ?,
        ai_input_tokens = ?, ai_output_tokens = ?, reserved_neurons = ?, used_neurons = ?,
        updated_at = ?
    WHERE id = ? AND run_token = ? AND state = 'running'
  `).bind(
    fields.replyText, fields.model, fields.promptChars, fields.inputTokens,
    fields.outputTokens, fields.reservedNeurons, fields.usedNeurons, fields.now, jobId,
    runToken,
  ).run()
  return changed(result)
}

export async function markJobFailed(
  db: WorkDb, jobId: string, runToken: string, code: string, now: number,
): Promise<void> {
  await db.prepare(`
    UPDATE work_jobs
    SET state = 'failed', error_code = ?, run_token = NULL, updated_at = ?, finished_at = ?
    WHERE id = ? AND run_token = ?
  `).bind(code, now, now, jobId, runToken).run()
}

export async function markJobRejected(
  db: WorkDb, jobId: string, runToken: string, code: string, now: number, day: string,
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = 'rejected', error_code = ?, run_token = NULL, updated_at = ?,
        finished_at = ?
    WHERE id = ? AND run_token = ?
  `).bind(code, now, now, jobId, runToken).run()
  if (!changed(result)) return
  await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    VALUES (?, 0, 0, 0, 0, 1, 1, ?)
    ON CONFLICT(day_utc) DO UPDATE SET
      rejected = rejected + 1,
      d1_writes_est = d1_writes_est + 1,
      updated_at = excluded.updated_at
  `).bind(day, now).run()
}

async function chargeJobFinish(
  db: WorkDb, day: string, now: number, fields: { replies: number; writes: number },
): Promise<void> {
  if (fields.replies === 0 && fields.writes === 0) return
  await db.prepare(`
    INSERT INTO work_daily_usage
      (day_utc, jobs_created, ai_calls, ai_neurons_est, replies_sent, rejected,
       d1_writes_est, updated_at)
    VALUES (?, 0, 0, 0, ?, 0, ?, ?)
    ON CONFLICT(day_utc) DO UPDATE SET
      replies_sent = replies_sent + excluded.replies_sent,
      d1_writes_est = d1_writes_est + excluded.d1_writes_est,
      updated_at = excluded.updated_at
  `).bind(day, fields.replies, fields.writes, now).run()
}

export async function markReplyDisabled(
  db: WorkDb, jobId: string, runToken: string, now: number, day: string,
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET reply_state = 'disabled', error_code = NULL, run_token = NULL, updated_at = ?,
        finished_at = ?
    WHERE id = ? AND run_token = ? AND state = 'ready'
  `).bind(now, now, jobId, runToken).run()
  if (changed(result)) await chargeJobFinish(db, day, now, { replies: 0, writes: 1 })
}

export async function markReplyGateClosed(
  db: WorkDb, jobId: string, runToken: string, code: string, attempts: number, now: number,
  day: string,
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET reply_state = 'gate_closed', error_code = ?, reply_attempts = ?,
        run_token = NULL, updated_at = ?, finished_at = ?
    WHERE id = ? AND run_token = ? AND state = 'ready'
  `).bind(code, attempts, now, now, jobId, runToken).run()
  if (changed(result)) await chargeJobFinish(db, day, now, { replies: 0, writes: 1 })
}

export async function markReplyRetryable(
  db: WorkDb, jobId: string, runToken: string, code: string, attempts: number, now: number,
  day: string,
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET reply_state = 'retryable', error_code = ?, reply_attempts = ?,
        run_token = NULL, updated_at = ?
    WHERE id = ? AND run_token = ? AND state = 'ready'
  `).bind(code, attempts, now, jobId, runToken).run()
  if (changed(result)) await chargeJobFinish(db, day, now, { replies: 0, writes: 1 })
}

export async function markJobReplied(
  db: WorkDb, jobId: string, runToken: string, fields: {
    messageId: string | null
    attempts: number
    now: number
    day: string
  },
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = 'replied', reply_message_id = ?, reply_state = 'sent', error_code = NULL,
        reply_attempts = ?, run_token = NULL, updated_at = ?, finished_at = ?
    WHERE id = ? AND run_token = ? AND state = 'ready'
  `).bind(
    fields.messageId, fields.attempts, fields.now, fields.now, jobId, runToken,
  ).run()
  if (!changed(result)) return false
  await chargeJobFinish(db, fields.day, fields.now, { replies: 1, writes: 1 })
  return true
}

export async function markJobReconcile(
  db: WorkDb, jobId: string, runToken: string, fields: {
    code: string
    attempts: number
    now: number
    day: string
  },
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = 'reconcile', reply_state = 'stopped', error_code = ?,
        reply_attempts = ?, run_token = NULL, updated_at = ?, finished_at = ?
    WHERE id = ? AND run_token = ? AND state = 'ready'
  `).bind(fields.code, fields.attempts, fields.now, fields.now, jobId, runToken).run()
  if (changed(result)) await chargeJobFinish(db, fields.day, fields.now, {
    replies: 0, writes: 1,
  })
}

/**
 * Mark a stale running row with no attempts left as terminal, so a handoff can return a
 * stable outcome instead of retrying forever.
 */
export async function markAttemptsExhausted(
  db: WorkDb, jobId: string, now: number, day: string, limits: {
    maxAttempts: number
    staleBefore: number
  },
): Promise<void> {
  const result = await db.prepare(`
    UPDATE work_jobs
    SET state = 'failed', error_code = 'attempts_exhausted', run_token = NULL,
        updated_at = ?, finished_at = ?
    WHERE id = ? AND attempts >= ?
      AND (
        state = 'admitted'
        OR (state = 'running' AND started_at < ?)
        OR (state = 'ready' AND (run_token IS NULL OR updated_at < ?)
          AND (reply_state IS NULL OR reply_state = 'retryable'))
      )
  `).bind(
    now, now, jobId, limits.maxAttempts, limits.staleBefore, limits.staleBefore,
  ).run()
  if (changed(result)) await chargeJobFinish(db, day, now, { replies: 0, writes: 1 })
}

export async function readJob(db: WorkDb, jobId: string): Promise<WorkJobRow | null> {
  return db.prepare('SELECT * FROM work_jobs WHERE id = ?').bind(jobId).first<WorkJobRow>()
}

export async function readUsage(db: WorkDb, day: string): Promise<DailyUsageRow | null> {
  return db.prepare('SELECT * FROM work_daily_usage WHERE day_utc = ?')
    .bind(day).first<DailyUsageRow>()
}

/** Stored jobs for an envelope, so a redelivery can report the original outcome. */
export async function envelopeJobs(
  db: WorkDb, envelopeId: string, maxJobs: number,
): Promise<WorkJobRow[]> {
  const result = await db.prepare(`
    SELECT * FROM work_jobs WHERE envelope_id = ? ORDER BY created_at, id LIMIT ?
  `).bind(envelopeId, maxJobs).all<WorkJobRow>()
  return result.results
}

/**
 * Work this Worker may finish without the queue envelope body. Only a stored reply is
 * recoverable here: prompts are never persisted, so an interrupted model call can only be
 * resumed by a queue redelivery. Stale exhausted claims are finalized so a handoff can
 * return a stable outcome.
 */
export async function recoverableJobs(
  db: WorkDb, now: number, limits: { maxJobs: number },
): Promise<WorkJobRow[]> {
  const staleBefore = now - JOB_LEASE_MS
  const result = await db.prepare(`
    SELECT * FROM work_jobs
    WHERE (
      state = 'ready' AND reply_text IS NOT NULL
      AND (run_token IS NULL OR updated_at < ?)
      AND (reply_state IS NULL OR reply_state = 'retryable')
    ) OR (
      state = 'running' AND started_at < ?
    )
    ORDER BY updated_at
    LIMIT ?
  `).bind(
    staleBefore, now - RECOVERY_STALE_MS, limits.maxJobs,
  ).all<WorkJobRow>()
  return result.results
}

/**
 * Bounded retention. Jobs and envelopes older than the cutoff are deleted at most once per
 * day; abandoned pending markers are expired after a day, complete markers after the full
 * retention window. The marker row makes a crash between deletes resumable.
 */
export async function purgeExpired(
  db: WorkDb, now: number, cutoff: number, pendingCutoff: number, limit: number,
): Promise<boolean> {
  const meta = await db.prepare(
    'SELECT value FROM work_meta WHERE key = ?',
  ).bind('retention_purged_at').first<{ value: string }>()
  const last = meta ? Number(meta.value) : 0
  if (Number.isFinite(last) && now - last < 24 * 60 * 60 * 1000) return false

  const jobs = await db.prepare(`
    DELETE FROM work_jobs WHERE id IN (
      SELECT id FROM work_jobs WHERE created_at < ? ORDER BY created_at LIMIT ?
    )
  `).bind(cutoff, limit).run()
  const envelopes = await db.prepare(`
    DELETE FROM work_envelopes WHERE envelope_id IN (
      SELECT envelope_id FROM work_envelopes
      WHERE (created_at < ? AND admission_state = 'complete')
         OR (created_at < ? AND admission_state = 'pending')
      ORDER BY created_at LIMIT ?
    )
  `).bind(cutoff, pendingCutoff, limit).run()
  await db.prepare(`
    INSERT INTO work_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).bind('retention_purged_at', String(now)).run()
  // Retention deletes and marker are real D1 writes; count them after the fact so the daily
  // estimate includes cleanup and admission sees a conservative total.
  await noteD1Writes(
    db, utcDay(now), now, 2 + jobs.meta.changes + envelopes.meta.changes,
  )
  return true
}
