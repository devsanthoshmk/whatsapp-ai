import {
  AI_NEURON_RESERVATION, D1_WRITE_BUDGET_PER_JOB, ENVELOPE_WRITE_BUDGET, JOB_LEASE_MS,
  MAX_JOB_ATTEMPTS, MAX_JOBS_PER_ENVELOPE, MAX_REPLY_ATTEMPTS, PURGE_LIMIT,
  PURGE_PENDING_MS, RECOVERY_LIMIT, REPLY_RETRY_DELAY_MS, RETENTION_MS, utcDay,
} from './config.ts'
import type { WorkConfig } from './config.ts'
import { AiCallError, buildPrompt } from './ai.ts'
import type { AiRunner } from './ai.ts'
import type { HandoffItem, WorkEnvelope } from './envelope.ts'
import type { LogFields, Logger } from './log.ts'
import { composeReply } from './reply.ts'
import type { ReplySender } from './reply.ts'
import {
  chargeEnvelopeWrite, claimEnvelope, claimJob, completeEnvelope, envelopeJobs,
  findJobByEffect, insertJob, markAttemptsExhausted, markJobReady, markJobReconcile,
  markJobRejected, markJobReplied, markJobFailed, markReplyDisabled, markReplyGateClosed,
  markReplyRetryable, noteJobCreated, purgeExpired, readEnvelope, readJob, recoverableJobs,
  reserveAiCall, reserveJobWrite, runnableJobs,
} from './repository.ts'
import type { JobState, WorkJobRow } from './repository.ts'
import type { WorkDb } from './types.ts'

export interface RunDeps {
  config: WorkConfig
  ai: AiRunner
  relay: ReplySender | null
  logger: Logger
  now(): number
  newId(): string
  sleep(ms: number): Promise<void>
  reportBudget?(reason: 'Workers AI budget' | 'Workers AI rate limit' | 'Legacy admission'): Promise<void>
}

export interface HandoffSummary {
  accepted: boolean
  retryable?: boolean
  code?: string
  created: number
  duplicates: number
  skipped: number
  states: JobState[]
}

const encoder = new TextEncoder()

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * A stable effect identity over the session and the full WhatsApp message key. The id alone
 * is not enough: two sessions can legitimately reuse it, and Baileys can re-emit one message
 * under a new envelope ID, so this key is what makes the effect exactly-once.
 */
export async function effectKeyFor(sessionId: string, key: HandoffItem['key']): Promise<string> {
  const canonical = JSON.stringify([
    sessionId,
    key.remoteJid ?? '',
    key.fromMe === true,
    key.id,
    key.participant ?? '',
    key.participantAlt ?? '',
    key.remoteJidAlt ?? '',
  ])
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(canonical)))
}

type Eligibility = { ok: true } | { ok: false; code: string }

function eligible(item: HandoffItem, allowlist: ReadonlySet<string>): Eligibility {
  if (item.key.fromMe === true) return { ok: false, code: 'from_me' }
  if (item.kind !== 'text' || item.text === null || !item.text.trim()) {
    return { ok: false, code: 'non_text' }
  }
  const jid = item.key.remoteJid
  if (!jid) return { ok: false, code: 'unsupported_chat' }
  if (!/@(s\.whatsapp\.net|g\.us)$/.test(jid)) return { ok: false, code: 'unsupported_chat' }
  if (!allowlist.has(jid)) return { ok: false, code: 'chat_not_allowlisted' }
  return { ok: true }
}

function jobLimits(config: WorkConfig) {
  return {
    maxAttempts: MAX_JOB_ATTEMPTS,
    maxJobs: MAX_JOBS_PER_ENVELOPE,
  }
}

function dailyWriteLimits(config: WorkConfig) {
  return {
    d1WritesPerDay: config.d1WritesPerDay,
    writeBudget: D1_WRITE_BUDGET_PER_JOB,
  }
}

function cappedSummary(envelope: WorkEnvelope, code: string): HandoffSummary {
  return {
    accepted: true,
    code,
    created: 0,
    duplicates: 0,
    skipped: envelope.itemCount,
    states: [],
  }
}

/**
 * Turn one normalized envelope into durable job state, then run the jobs it owns. Admission
 * is resumable: the envelope marker starts `pending` and is completed only after every item
 * has been considered, so a crash midway is filled in by the next delivery. The handoff
 * reports success only when every job is in a stable state; an in-progress or retryable job
 * returns a retryable failure and the queue redelivers it.
 */
export async function processEnvelope(
  db: WorkDb, envelope: WorkEnvelope, deps: RunDeps,
): Promise<HandoffSummary> {
  const now = deps.now()
  const day = utcDay(now)

  await purgeExpired(
    db, now, now - RETENTION_MS, now - PURGE_PENDING_MS, PURGE_LIMIT,
  ).catch(() => {
    deps.logger.warn('retention_failed', { code: 'retention_failed' })
  })

  const existing = await readEnvelope(db, envelope.envelopeId)
  if (existing === null) {
    const charged = await chargeEnvelopeWrite(
      db, day, now, deps.config.d1WritesPerDay, ENVELOPE_WRITE_BUDGET,
    )
    if (!charged) {
      deps.logger.warn('work_envelope_skipped', {
        code: 'daily_d1_cap', items: envelope.itemCount,
      })
      await deps.reportBudget?.('Legacy admission')
      return cappedSummary(envelope, 'daily_d1_cap')
    }
  }

  const claim = await claimEnvelope(
    db, envelope.envelopeId, envelope.event, envelope.itemCount, now,
  )

  if (envelope.event !== 'messages.upsert' || envelope.items.length === 0) {
    if (claim.state === 'pending') {
      await completeEnvelope(db, envelope.envelopeId, {
        jobsCreated: 0, duplicates: 0, skipped: 0, rejectCode: null, now,
      })
    }
    return {
      accepted: true, created: 0, duplicates: claim.created ? 0 : 1, skipped: 0, states: [],
    }
  }

  if (envelope.sessionId === null) {
    if (claim.state === 'pending') {
      await completeEnvelope(db, envelope.envelopeId, {
        jobsCreated: 0,
        duplicates: 0,
        skipped: envelope.itemCount,
        rejectCode: 'session_missing',
        now,
      })
      deps.logger.warn('work_envelope_skipped', {
        code: 'session_missing', items: envelope.itemCount,
      })
    }
    return {
      accepted: true,
      created: 0,
      duplicates: claim.created ? 0 : 1,
      skipped: envelope.itemCount,
      states: [],
    }
  }

  const sessionId = envelope.sessionId
  const texts = new Map<string, string>()
  for (const item of envelope.items) {
    if (item.kind === 'text' && item.text !== null) {
      texts.set(await effectKeyFor(sessionId, item.key), item.text)
    }
  }

  let created = 0
  let deduped = 0
  let capped = false
  const skipCodes = new Set<string>()

  if (claim.state === 'pending') {
    for (const item of envelope.items) {
      const allowed = eligible(item, deps.config.jidAllowlist)
      if (!allowed.ok) {
        skipCodes.add(allowed.code)
        continue
      }
      if (capped) continue

      const effectKey = await effectKeyFor(sessionId, item.key)
      // Recognize an effect that already exists before charging its write budget, so a
      // redelivery under a new envelope cannot consume the daily D1 budget for no job.
      if (await findJobByEffect(db, sessionId, effectKey)) {
        deduped++
        continue
      }

      const reserved = await reserveJobWrite(db, day, now, dailyWriteLimits(deps.config))
      if (!reserved) {
        capped = true
        skipCodes.add('daily_cap')
        continue
      }

      const id = deps.newId()
      const inserted = await insertJob(db, {
        id,
        envelopeId: envelope.envelopeId,
        sessionId,
        effectKey,
        messageId: item.key.id,
        chatJid: item.key.remoteJid!,
        senderJid: item.key.participant ?? item.key.remoteJid,
        fromMe: item.key.fromMe === true,
        messageTimestamp: item.timestamp,
        replyIdempotencyKey: 'wa-work-' + id,
        dayUtc: day,
        now,
      }, deps.config.jobsPerDay)
      if (inserted) {
        created++
        await noteJobCreated(db, day, now)
      } else if (await findJobByEffect(db, sessionId, effectKey)) {
        // A concurrent duplicate won the insert after the check above. The reserved write
        // budget stays charged; the estimate is conservative and the effect is still one.
        deduped++
      } else {
        capped = true
        skipCodes.add('daily_cap')
      }
    }

    const rows = await envelopeJobs(db, envelope.envelopeId, MAX_JOBS_PER_ENVELOPE)
    await completeEnvelope(db, envelope.envelopeId, {
      jobsCreated: rows.length,
      duplicates: 0,
      skipped: Math.max(0, envelope.itemCount - rows.length),
      rejectCode: capped ? 'daily_cap' : null,
      now,
    })
    created = rows.length
  }

  const jobs = await runnableJobs(db, envelope.envelopeId, now, jobLimits(deps.config))
  for (const job of jobs) {
    await runJob(db, job, texts.get(job.effect_key) ?? null, deps)
  }

  const settled = await settle(db, envelope.envelopeId, deps)
  const states = settled.map(row => row.state)
  const pending = settled.some(row => !isTerminal(row))
  if (skipCodes.size > 0) {
    deps.logger.info('work_envelope_skipped', {
      items: envelope.itemCount, skipped: skipCodes.size,
    })
  }

  if (capped) await deps.reportBudget?.('Legacy admission')
  const code = pending ? 'work_incomplete' : capped ? 'daily_cap' : undefined
  return {
    accepted: !pending,
    ...(pending ? { retryable: true } : {}),
    ...(code ? { code } : {}),
    created,
    duplicates: claim.state === 'complete' ? 1 : deduped,
    skipped: Math.max(0, envelope.itemCount - settled.length),
    states,
  }
}

/**
 * Hourly recovery for work that does not need the envelope body: finish stored replies whose
 * runner disappeared, and finalize stale claims with no attempts left. It never calls the
 * model because prompts are not persisted. Every send still uses the stored idempotency key,
 * and a live run token keeps ownership until its lease expires.
 */
export async function recoverJobs(db: WorkDb, deps: RunDeps): Promise<number> {
  const now = deps.now()
  const day = utcDay(now)
  const staleBefore = now - JOB_LEASE_MS
  const rows = await recoverableJobs(db, now, {
    maxJobs: RECOVERY_LIMIT,
  })
  let handled = 0
  for (const row of rows) {
    if (row.state === 'ready' && row.attempts >= MAX_JOB_ATTEMPTS) {
      await markAttemptsExhausted(db, row.id, now, day, {
        maxAttempts: MAX_JOB_ATTEMPTS,
        staleBefore,
      })
      handled++
      continue
    }
    if (row.state === 'ready') {
      await runJob(db, row, null, deps)
      handled++
      continue
    }
    if (row.attempts >= MAX_JOB_ATTEMPTS || row.run_token === null) {
      await markAttemptsExhausted(db, row.id, now, day, {
        maxAttempts: MAX_JOB_ATTEMPTS,
        staleBefore: now - JOB_LEASE_MS,
      })
    } else {
      // No prompt is stored, so an abandoned model call cannot be resumed here. Release
      // the claim; a later envelope redelivery may claim it again while attempts remain.
      await markJobFailed(db, row.id, row.run_token, 'claim_expired', now)
    }
    handled++
  }
  return handled
}

/**
 * Terminal state for this slice. `ready` is terminal only when the reply path is finished
 * (disabled or gate closed) or its bounded retries are exhausted; a stored reply with a
 * live run token is still owned by another invocation.
 */
function isTerminal(row: WorkJobRow): boolean {
  if (row.state === 'replied' || row.state === 'rejected' || row.state === 'reconcile') {
    return true
  }
  if (row.state === 'failed') return row.attempts >= MAX_JOB_ATTEMPTS
  if (row.state !== 'ready' || row.reply_text === null) return false
  if (row.reply_state === 'disabled' || row.reply_state === 'gate_closed') return true
  if (row.reply_state === 'retryable') return row.attempts >= MAX_JOB_ATTEMPTS
  return false
}

/**
 * Read the final rows and turn abandoned claims with no attempts left into a stable failed
 * state. A fresh `running` row belongs to another invocation and is left alone so the caller
 * can retry the handoff instead of stealing it.
 */
async function settle(
  db: WorkDb, envelopeId: string, deps: RunDeps,
): Promise<WorkJobRow[]> {
  const now = deps.now()
  const day = utcDay(now)
  const rows = await envelopeJobs(db, envelopeId, MAX_JOBS_PER_ENVELOPE)
  const staleBefore = now - JOB_LEASE_MS
  for (const row of rows) {
    const exhausted = row.attempts >= MAX_JOB_ATTEMPTS && (
      row.state === 'admitted' ||
      (row.state === 'running' && (row.started_at ?? 0) < staleBefore) ||
      (row.state === 'ready' && (row.run_token === null || row.updated_at < staleBefore) &&
        (row.reply_state === null || row.reply_state === 'retryable'))
    )
    if (exhausted) {
      await markAttemptsExhausted(db, row.id, now, day, {
        maxAttempts: MAX_JOB_ATTEMPTS,
        staleBefore,
      })
    }
  }
  return envelopeJobs(db, envelopeId, MAX_JOBS_PER_ENVELOPE)
}

async function runJob(
  db: WorkDb, snapshot: WorkJobRow, text: string | null, deps: RunDeps,
): Promise<void> {
  const runToken = deps.newId()
  const now = deps.now()
  const claimed = await claimJob(db, snapshot.id, runToken, now, jobLimits(deps.config))
  if (!claimed) return

  // The row in `snapshot` predates the claim. Re-read so this runner uses the current reply
  // text, attempts and lease instead of a stale view that another invocation may have changed.
  const row = await readJob(db, snapshot.id)
  if (!row) return

  if (!deps.config.jidAllowlist.has(row.chat_jid)) {
    await markJobRejected(db, row.id, runToken, 'chat_not_allowlisted', now, utcDay(now))
    deps.logger.warn('job_rejected', { state: 'rejected', code: 'chat_not_allowlisted' })
    return
  }

  if (row.reply_text !== null) {
    await finishReply(db, row, runToken, deps)
    return
  }

  const prompt = text === null ? null : buildPrompt(text)
  if (!prompt) {
    await markJobFailed(db, row.id, runToken, 'empty_prompt', now)
    deps.logger.warn('job_failed', { state: 'failed', code: 'empty_prompt' })
    return
  }

  const day = utcDay(now)
  const reserved = await reserveAiCall(db, day, now, {
    reservation: AI_NEURON_RESERVATION,
    neuronsPerDay: deps.config.aiNeuronsPerDay,
    maxCalls: deps.config.aiNeuronsPerDay,
    d1WritesPerDay: deps.config.d1WritesPerDay,
  })
  if (!reserved) {
    await markJobRejected(db, row.id, runToken, 'daily_ai_cap', now, day)
    await deps.reportBudget?.('Workers AI budget')
    deps.logger.warn('job_rejected', { state: 'rejected', code: 'daily_ai_cap' })
    return
  }

  let ai
  try {
    ai = await deps.ai.run({
      model: deps.config.model,
      messages: prompt.messages,
      promptChars: prompt.chars,
    })
  } catch (error) {
    const code = error instanceof AiCallError ? error.code : 'ai_failed'
    if (code === 'ai_rate_limit') await deps.reportBudget?.('Workers AI rate limit')
    await markJobFailed(db, row.id, runToken, code, deps.now())
    deps.logger.warn('job_failed', { state: 'failed', code })
    return
  }

  const reply = composeReply(ai.text)
  if (!reply) {
    await markJobFailed(db, row.id, runToken, 'empty_reply', deps.now())
    deps.logger.warn('job_failed', { state: 'failed', code: 'empty_reply' })
    return
  }

  const ready = await markJobReady(db, row.id, runToken, {
    replyText: reply,
    model: deps.config.model,
    promptChars: prompt.chars,
    inputTokens: ai.inputTokens,
    outputTokens: ai.outputTokens,
    reservedNeurons: AI_NEURON_RESERVATION,
    usedNeurons: ai.neurons,
    now: deps.now(),
  })
  if (!ready) return
  deps.logger.info('job_ready', { state: 'ready', neurons: ai.neurons })

  await finishReply(db, { ...row, reply_text: reply }, runToken, deps)
}

async function finishReply(
  db: WorkDb, row: WorkJobRow, runToken: string, deps: RunDeps,
): Promise<void> {
  const replyText = row.reply_text
  if (replyText === null) return
  const day = utcDay(deps.now())
  if (!deps.config.replyEnabled) {
    await markReplyDisabled(db, row.id, runToken, deps.now(), day)
    deps.logger.info('reply_disabled', { state: 'ready' })
    return
  }
  if (deps.relay === null) {
    await markReplyGateClosed(
      db, row.id, runToken, 'relay_unconfigured', row.reply_attempts, deps.now(), day,
    )
    deps.logger.warn('reply_gate_closed', { state: 'ready', code: 'relay_unconfigured' })
    return
  }

  const target = {
    jid: row.chat_jid,
    text: replyText,
    sessionId: row.session_id,
    idempotencyKey: row.reply_idempotency_key,
  }
  let attempts = 0
  let lastCode = 'whatsapp_unavailable'
  for (let index = 0; index < MAX_REPLY_ATTEMPTS; index++) {
    attempts++
    const result = await deps.relay.send(target).catch(() => ({
      kind: 'retry' as const,
      code: 'relay_unreachable',
    }))
    if (result.kind === 'sent') {
      const updated = await markJobReplied(db, row.id, runToken, {
        messageId: result.messageId,
        attempts: row.reply_attempts + attempts,
        now: deps.now(),
        day,
      })
      if (!updated) return
      deps.logger.info('reply_sent', { state: 'replied' })
      return
    }
    if (result.kind === 'gate_closed') {
      await markReplyGateClosed(
        db, row.id, runToken, result.code, row.reply_attempts + attempts, deps.now(), day,
      )
      deps.logger.warn('reply_gate_closed', { state: 'ready', code: result.code })
      return
    }
    if (result.kind === 'stopped') {
      await markJobReconcile(db, row.id, runToken, {
        code: result.code,
        attempts: row.reply_attempts + attempts,
        now: deps.now(),
        day,
      })
      deps.logger.warn('reply_stopped', { state: 'reconcile', code: result.code })
      return
    }
    lastCode = result.code
    if (index + 1 < MAX_REPLY_ATTEMPTS) await deps.sleep(REPLY_RETRY_DELAY_MS)
  }

  await markReplyRetryable(
    db, row.id, runToken, lastCode, row.reply_attempts + attempts, deps.now(), day,
  )
  deps.logger.warn('reply_retry', { state: 'ready', code: lastCode, attempt: attempts })
}

export function summaryLogFields(summary: HandoffSummary): LogFields {
  return {
    created: summary.created,
    skipped: summary.skipped,
    jobs: summary.states.length,
    state: summary.states[0],
    ...(summary.retryable ? { code: 'work_incomplete' } : {}),
    ...(!summary.retryable && summary.code ? { code: summary.code } : {}),
  }
}
