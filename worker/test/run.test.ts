import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AiCallError } from '../src/ai.ts'
import { ENVELOPE_WRITE_BUDGET, JOB_LEASE_MS, PURGE_LIMIT, PURGE_PENDING_MS, RETENTION_MS } from '../src/config.ts'
import type { WorkEnvelope } from '../src/envelope.ts'
import {
  claimJob, insertJob, markJobReady, purgeExpired, readJob,
} from '../src/repository.ts'
import { effectKeyFor, processEnvelope, recoverJobs } from '../src/run.ts'
import {
  CHAT, SESSION, capturingLogger, config, envelope, fakeAi, fakeRelay, item, runDeps,
  sqliteDb, tick,
} from './support.ts'

interface JobRow {
  id: string
  state: string
  attempts: number
  reply_text: string | null
  reply_state: string | null
  reply_attempts: number
  reply_idempotency_key: string
  reply_message_id: string | null
  error_code: string | null
  used_neurons: number
}

function jobs(raw: DatabaseSync): JobRow[] {
  return raw.prepare('SELECT * FROM work_jobs ORDER BY created_at, id').all() as unknown as JobRow[]
}

function usage(raw: DatabaseSync, day: string) {
  return raw.prepare('SELECT * FROM work_daily_usage WHERE day_utc = ?').get(day) as unknown as
    | Record<string, number>
    | undefined
}

function marker(raw: DatabaseSync, id: string) {
  return raw.prepare('SELECT * FROM work_envelopes WHERE envelope_id = ?').get(id) as unknown as
    | Record<string, unknown>
    | undefined
}

function dayOf(envelopeValue: WorkEnvelope): string {
  return new Date(envelopeValue.receivedAt).toISOString().slice(0, 10)
}

test('stores one ready job with the model reply and replays it without a second call', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const deps = runDeps({ ai })
  const firstItem = item()
  const first = envelope([firstItem])

  const summary = await processEnvelope(db, first, deps)
  assert.equal(summary.accepted, true)
  assert.equal(summary.created, 1)
  assert.equal(summary.duplicates, 0)
  assert.deepEqual(summary.states, ['ready'])

  const rows = jobs(raw)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.state, 'ready')
  assert.equal(
    rows[0]?.reply_text,
    'Synthetic reply for ' + String(ai.calls[0]?.promptChars) + ' chars.',
  )
  assert.equal(rows[0]?.reply_state, 'disabled')
  assert.equal(rows[0]?.attempts, 1)
  assert.equal(ai.calls.length, 1)
  assert.equal(ai.calls[0]?.messages.length, 2)
  assert.match(ai.calls[0]?.messages[0]?.content ?? '', /Chat Assist/)
  assert.equal(deps.relay, null)

  const replay = await processEnvelope(db, first, deps)
  assert.equal(replay.created, 0)
  assert.equal(replay.duplicates, 1)
  assert.deepEqual(replay.states, ['ready'])
  assert.equal(ai.calls.length, 1)
  assert.equal(jobs(raw).length, 1)
})

test('a redelivery of the same message under a new envelope is one effect', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const deps = runDeps({ ai })
  const shared = item()

  await processEnvelope(db, envelope([shared]), deps)
  const second = envelope([shared])
  const firstWrites = usage(raw, dayOf(second))!.d1_writes_est
  const summary = await processEnvelope(db, second, deps)

  assert.equal(summary.created, 0)
  assert.equal(summary.duplicates, 1)
  assert.deepEqual(summary.states, [])
  assert.equal(jobs(raw).length, 1)
  assert.equal(ai.calls.length, 1)
  assert.equal(usage(raw, dayOf(second))?.jobs_created, 1)
  // Only the new envelope marker is charged; a known effect is recognized before the job
  // write budget is reserved.
  assert.ok(usage(raw, dayOf(second))!.d1_writes_est - firstWrites <= ENVELOPE_WRITE_BUDGET)
})

test('sends once through the relay, stores the outbound id and replays without a resend', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const relay = fakeRelay()
  const deps = runDeps({ ai, relay, config: config({ replyEnabled: true }) })
  const first = envelope([item()])

  const summary = await processEnvelope(db, first, deps)
  assert.deepEqual(summary.states, ['replied'])

  const row = jobs(raw)[0]!
  assert.equal(row.state, 'replied')
  assert.equal(row.reply_state, 'sent')
  assert.equal(row.reply_message_id, 'OUTBOUND')
  assert.equal(row.reply_attempts, 1)
  assert.equal(relay.calls.length, 1)
  assert.equal(relay.calls[0]?.jid, CHAT)
  assert.equal(relay.calls[0]?.sessionId, SESSION)
  assert.equal(relay.calls[0]?.idempotencyKey, row.reply_idempotency_key)
  assert.equal(usage(raw, dayOf(first))?.replies_sent, 1)

  const replay = await processEnvelope(db, first, deps)
  assert.deepEqual(replay.states, ['replied'])
  assert.equal(relay.calls.length, 1)
  assert.equal(ai.calls.length, 1)
})

test('a transient 503 retries the same idempotency key and then records the send', async () => {
  const { db, raw } = sqliteDb()
  let calls = 0
  const relay = fakeRelay(async () => {
    calls++
    return calls === 1
      ? { kind: 'retry', code: 'whatsapp_unavailable' }
      : { kind: 'sent', messageId: 'OUTBOUND-AFTER-RETRY' }
  })
  let sleeps = 0
  const deps = runDeps({
    relay,
    config: config({ replyEnabled: true }),
    sleep: async () => {
      sleeps++
    },
  })

  const summary = await processEnvelope(db, envelope([item()]), deps)
  assert.deepEqual(summary.states, ['replied'])

  const row = jobs(raw)[0]!
  assert.equal(row.state, 'replied')
  assert.equal(row.reply_state, 'sent')
  assert.equal(row.reply_attempts, 2)
  assert.equal(row.reply_message_id, 'OUTBOUND-AFTER-RETRY')
  assert.equal(relay.calls.length, 2)
  assert.equal(relay.calls[0]?.idempotencyKey, relay.calls[1]?.idempotencyKey)
  assert.equal(relay.calls[0]?.idempotencyKey, row.reply_idempotency_key)
  assert.equal(sleeps, 1)
})

test('a session_changed conflict stops the reply in reconcile and never retries', async () => {
  const { db, raw } = sqliteDb()
  const relay = fakeRelay(async () => ({ kind: 'stopped', code: 'session_changed' }))
  const deps = runDeps({ relay, config: config({ replyEnabled: true }) })

  const summary = await processEnvelope(db, envelope([item()]), deps)
  assert.deepEqual(summary.states, ['reconcile'])

  const row = jobs(raw)[0]!
  assert.equal(row.state, 'reconcile')
  assert.equal(row.reply_state, 'stopped')
  assert.equal(row.error_code, 'session_changed')
  assert.equal(relay.calls.length, 1)
})

test('an outcome_unknown relay error reconciles instead of resending within the run', async () => {
  const { db, raw } = sqliteDb()
  const relay = fakeRelay(async () => ({ kind: 'stopped', code: 'outcome_unknown' }))
  const deps = runDeps({ relay, config: config({ replyEnabled: true }) })

  const summary = await processEnvelope(db, envelope([item()]), deps)
  assert.deepEqual(summary.states, ['reconcile'])
  assert.equal(jobs(raw)[0]?.error_code, 'outcome_unknown')
  assert.equal(relay.calls.length, 1)
})

test('a closed mutation gate leaves the generated reply ready and gate_closed', async () => {
  const { db, raw } = sqliteDb()
  const relay = fakeRelay(async () => ({ kind: 'gate_closed', code: 'mutations_disabled' }))
  const deps = runDeps({ relay, config: config({ replyEnabled: true }) })

  const summary = await processEnvelope(db, envelope([item()]), deps)
  assert.deepEqual(summary.states, ['ready'])

  const row = jobs(raw)[0]!
  assert.equal(row.state, 'ready')
  assert.equal(row.reply_state, 'gate_closed')
  assert.equal(row.error_code, 'mutations_disabled')
  assert.ok(row.reply_text)
  assert.equal(relay.calls.length, 1)
})

test('reply enabled without a relay and caller key fails closed', async () => {
  const { db, raw } = sqliteDb()
  const deps = runDeps({ relay: null, config: config({ replyEnabled: true }) })

  const summary = await processEnvelope(db, envelope([item()]), deps)
  assert.deepEqual(summary.states, ['ready'])
  assert.equal(jobs(raw)[0]?.reply_state, 'gate_closed')
  assert.equal(jobs(raw)[0]?.error_code, 'relay_unconfigured')
})

test('the daily AI neuron reservation rejects the second call without overage', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const deps = runDeps({ ai, config: config({ aiNeuronsPerDay: 25 }) })

  const first = envelope([item()])
  await processEnvelope(db, first, deps)
  const second = envelope([item()])
  const summary = await processEnvelope(db, second, deps)

  assert.deepEqual(summary.states, ['rejected'])
  assert.equal(summary.code, undefined)
  const rows = jobs(raw)
  assert.equal(rows.length, 2)
  assert.equal(rows[1]?.state, 'rejected')
  assert.equal(rows[1]?.error_code, 'daily_ai_cap')
  assert.equal(ai.calls.length, 1)
  const used = usage(raw, dayOf(first))!
  assert.equal(used.jobs_created, 2)
  assert.equal(used.ai_calls, 1)
  assert.equal(used.ai_neurons_est, 25)
  assert.equal(used.rejected, 1)
  assert.equal(used.replies_sent, 0)
  assert.ok(used.d1_writes_est <= 30_000)
})

test('the daily job cap is enforced atomically at insert', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const deps = runDeps({ ai, config: config({ jobsPerDay: 1 }) })
  const value = envelope([item(), item()])

  const summary = await processEnvelope(db, value, deps)
  assert.equal(summary.created, 1)
  assert.equal(summary.skipped, 1)
  assert.equal(summary.code, 'daily_cap')
  assert.equal(jobs(raw).length, 1)
  assert.equal(ai.calls.length, 1)
  assert.equal(marker(raw, value.envelopeId)?.reject_code, 'daily_cap')

  const next = await processEnvelope(db, envelope([item()]), deps)
  assert.equal(next.created, 0)
  assert.equal(next.code, 'daily_cap')
  assert.equal(jobs(raw).length, 1)
})

test('the daily D1 write budget fails closed before the job is inserted', async () => {
  const { db, raw } = sqliteDb()
  const deps = runDeps({ config: config({ d1WritesPerDay: 15 }) })

  const value = envelope([item()])
  const summary = await processEnvelope(db, value, deps)

  assert.equal(summary.created, 0)
  assert.equal(summary.skipped, 1)
  assert.equal(summary.code, 'daily_cap')
  assert.equal(jobs(raw).length, 0)
  assert.equal(marker(raw, value.envelopeId)?.reject_code, 'daily_cap')
})

test('an empty allowlist and an unsupported chat skip without a model call', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const summary = await processEnvelope(
    db, envelope([item()]), runDeps({ ai, config: config({ jidAllowlist: new Set() }) }),
  )
  assert.equal(summary.skipped, 1)
  assert.equal(jobs(raw).length, 0)
  assert.equal(ai.calls.length, 0)

  const broadcast = envelope([item({ key: { remoteJid: '123456789@broadcast' } })])
  const deps = runDeps({ ai })
  const second = await processEnvelope(db, broadcast, deps)
  assert.equal(second.skipped, 1)
  assert.equal(jobs(raw).length, 0)
  assert.equal(ai.calls.length, 0)
})

test('non-text, from-me and unsupported items never become jobs', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const mixed = envelope([
    item({ kind: 'unsupported', text: null }),
    item({ key: { fromMe: true } }),
    item({ key: { remoteJid: 'status@broadcast' } }),
  ])
  const summary = await processEnvelope(db, mixed, runDeps({ ai }))

  assert.equal(summary.created, 0)
  assert.equal(summary.skipped, 3)
  assert.equal(jobs(raw).length, 0)
  assert.equal(ai.calls.length, 0)
})

test('a missing session is rejected at the envelope and creates no job', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const value = envelope([item()], { sessionId: null })
  const summary = await processEnvelope(db, value, runDeps({ ai }))

  assert.equal(summary.accepted, true)
  assert.equal(summary.skipped, 1)
  assert.equal(jobs(raw).length, 0)
  assert.equal(ai.calls.length, 0)
  assert.equal(marker(raw, value.envelopeId)?.reject_code, 'session_missing')
  assert.equal(marker(raw, value.envelopeId)?.skipped, 1)
})

test('a non-upsert event is recorded as an envelope marker and acknowledged', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const value = envelope([], { event: 'messages.reaction', itemCount: 1 })
  const summary = await processEnvelope(db, value, runDeps({ ai }))

  assert.equal(summary.accepted, true)
  assert.equal(summary.created, 0)
  assert.equal(jobs(raw).length, 0)
  assert.equal(ai.calls.length, 0)
  assert.equal(marker(raw, value.envelopeId)?.event, 'messages.reaction')
})

test('a failed model call is retried once by redelivery and then stays failed', async () => {
  const { db, raw } = sqliteDb()
  let attempt = 0
  const ai = fakeAi(async () => {
    attempt++
    if (attempt === 1) throw new AiCallError('ai_failed')
    return { text: 'Recovered reply', inputTokens: 4, outputTokens: 2, neurons: 1 }
  })
  const deps = runDeps({ ai })
  const value = envelope([item()])

  const first = await processEnvelope(db, value, deps)
  assert.deepEqual(first.states, ['failed'])
  assert.equal(jobs(raw)[0]?.attempts, 1)
  assert.equal(jobs(raw)[0]?.error_code, 'ai_failed')

  const second = await processEnvelope(db, value, deps)
  assert.deepEqual(second.states, ['ready'])
  assert.equal(jobs(raw)[0]?.attempts, 2)
  assert.equal(jobs(raw)[0]?.reply_text, 'Recovered reply')
  assert.equal(ai.calls.length, 2)

  await processEnvelope(db, value, deps)
  assert.equal(ai.calls.length, 2)
})

test('a timed out model call exhausts two attempts and never makes a third', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi(async () => {
    throw new AiCallError('ai_timeout')
  })
  const deps = runDeps({ ai })
  const value = envelope([item()])

  await processEnvelope(db, value, deps)
  await processEnvelope(db, value, deps)
  await processEnvelope(db, value, deps)

  assert.equal(ai.calls.length, 2)
  assert.equal(jobs(raw)[0]?.state, 'failed')
  assert.equal(jobs(raw)[0]?.attempts, 2)
  assert.equal(jobs(raw)[0]?.error_code, 'ai_timeout')
})

test('logs carry counts and codes but never message text, JIDs or ids', async () => {
  const { db } = sqliteDb()
  const { logger, lines } = capturingLogger()
  const deps = runDeps({
    logger,
    relay: fakeRelay(async () => ({ kind: 'sent', messageId: 'OUTBOUND' })),
    config: config({ replyEnabled: true }),
  })
  const value = envelope([item({ text: 'private customer text', key: { id: 'PRIVATE-ID' } })])
  await processEnvelope(db, value, deps)

  const output = JSON.stringify(lines)
  assert.ok(lines.length >= 2)
  assert.ok(!output.includes('private customer text'))
  assert.ok(!output.includes(CHAT))
  assert.ok(!output.includes('PRIVATE-ID'))
  assert.ok(!output.includes(SESSION))
  assert.ok(!output.includes(value.envelopeId))
  assert.ok(output.includes('job_ready'))
  assert.ok(output.includes('reply_sent'))
})

test('effect keys are stable over the full message key and differ by session', async () => {
  const base = item().key
  const first = await effectKeyFor(SESSION, base)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(await effectKeyFor(SESSION, { ...base }), first)
  assert.notEqual(await effectKeyFor('other-session', base), first)
  assert.notEqual(await effectKeyFor(SESSION, { ...base, id: 'OTHER' }), first)
})


function seedPendingMarker(raw: DatabaseSync, value: WorkEnvelope, now: number) {
  raw.prepare(`
    INSERT INTO work_envelopes
      (envelope_id, event, item_count, admission_state, jobs_created, duplicates, skipped,
       reject_code, created_at, completed_at)
    VALUES (?, ?, ?, 'pending', 0, 0, 0, NULL, ?, NULL)
  `).run(value.envelopeId, value.event, value.itemCount, now)
}

test('resumes admission after a crash before the first job insert', async () => {
  const { db, raw } = sqliteDb()
  const value = envelope([item(), item()])
  seedPendingMarker(raw, value, 1_760_000_000_000)

  const summary = await processEnvelope(db, value, runDeps())
  assert.equal(summary.accepted, true)
  assert.equal(summary.created, 2)
  assert.equal(jobs(raw).length, 2)
  assert.equal(marker(raw, value.envelopeId)?.admission_state, 'complete')
  assert.equal(marker(raw, value.envelopeId)?.jobs_created, 2)
})

test('resumes admission after a crash midway through a batch without losing items', async () => {
  const { db, raw } = sqliteDb()
  const first = item()
  const second = item()
  const value = envelope([first, second])
  const now = 1_760_000_000_000
  seedPendingMarker(raw, value, now)
  const inserted = await insertJob(db, {
    id: 'partial-job',
    envelopeId: value.envelopeId,
    sessionId: SESSION,
    effectKey: await effectKeyFor(SESSION, first.key),
    messageId: first.key.id,
    chatJid: CHAT,
    senderJid: null,
    fromMe: false,
    messageTimestamp: first.timestamp,
    replyIdempotencyKey: 'wa-work-partial-job',
    dayUtc: '2025-10-09',
    now,
  })
  assert.equal(inserted, true)

  const summary = await processEnvelope(db, value, runDeps())
  assert.equal(summary.created, 2)
  assert.equal(summary.duplicates, 1)
  assert.equal(jobs(raw).length, 2)
  assert.equal(marker(raw, value.envelopeId)?.admission_state, 'complete')
  assert.equal(marker(raw, value.envelopeId)?.jobs_created, 2)
})

test('a live run token keeps ownership through the send and only an expired lease reclaims', async () => {
  const { db, raw } = sqliteDb()
  const now = 1_760_000_000_000
  const value = envelope([item()])
  seedPendingMarker(raw, value, now)
  const first = value.items[0]!
  await insertJob(db, {
    id: 'ownership-job',
    envelopeId: value.envelopeId,
    sessionId: SESSION,
    effectKey: await effectKeyFor(SESSION, first.key),
    messageId: first.key.id,
    chatJid: CHAT,
    senderJid: null,
    fromMe: false,
    messageTimestamp: first.timestamp,
    replyIdempotencyKey: 'wa-work-ownership-job',
    dayUtc: '2025-10-09',
    now,
  })

  assert.equal(await claimJob(db, 'ownership-job', 'token-a', now, { maxAttempts: 2 }), true)
  assert.equal(await markJobReady(db, 'ownership-job', 'token-a', {
    replyText: 'stored',
    model: 'm',
    promptChars: 10,
    inputTokens: 1,
    outputTokens: 1,
    reservedNeurons: 25,
    usedNeurons: 1,
    now,
  }), true)

  // The owner keeps the row through the send, so a concurrent redelivery cannot steal it.
  assert.equal(await claimJob(db, 'ownership-job', 'token-b', now, { maxAttempts: 2 }), false)
  assert.equal((await readJob(db, 'ownership-job'))?.run_token, 'token-a')

  // Only an expired lease is reclaimable, and the reclaim consumes the final attempt.
  assert.equal(
    await claimJob(db, 'ownership-job', 'token-b', now + JOB_LEASE_MS + 1, { maxAttempts: 2 }),
    true,
  )
  const reclaimed = await readJob(db, 'ownership-job')
  assert.equal(reclaimed?.run_token, 'token-b')
  assert.equal(reclaimed?.attempts, 2)
})

test('hourly recovery finishes a stored reply after its runner disappears', async () => {
  const { db, raw } = sqliteDb()
  const failing = fakeRelay(async () => ({ kind: 'retry', code: 'whatsapp_unavailable' }))
  await processEnvelope(
    db, envelope([item()]), runDeps({ relay: failing, config: config({ replyEnabled: true }) }),
  )
  assert.equal(jobs(raw)[0]?.state, 'ready')
  assert.equal(jobs(raw)[0]?.reply_state, 'retryable')

  const recovery = fakeRelay()
  const handled = await recoverJobs(db, runDeps({
    relay: recovery,
    config: config({ replyEnabled: true }),
    now: () => tick(),
  }))
  assert.equal(handled, 1)
  assert.equal(recovery.calls.length, 1)
  assert.equal(jobs(raw)[0]?.state, 'replied')
  assert.equal(jobs(raw)[0]?.reply_state, 'sent')
})

test('a zero daily write cap fails closed before any marker is written', async () => {
  const { db, raw } = sqliteDb()
  const value = envelope([item()])
  const summary = await processEnvelope(
    db, value, runDeps({ config: config({ d1WritesPerDay: 0 }) }),
  )
  assert.equal(summary.code, 'daily_d1_cap')
  assert.equal(summary.created, 0)
  assert.equal(marker(raw, value.envelopeId), undefined)
  assert.equal(jobs(raw).length, 0)
})

test('a zero AI cap creates the job but never calls the model', async () => {
  const { db, raw } = sqliteDb()
  const ai = fakeAi()
  const summary = await processEnvelope(
    db, envelope([item()]), runDeps({ ai, config: config({ aiNeuronsPerDay: 0 }) }),
  )
  assert.deepEqual(summary.states, ['rejected'])
  assert.equal(jobs(raw)[0]?.error_code, 'daily_ai_cap')
  assert.equal(ai.calls.length, 0)
})

test('recovery finalizes an exhausted ready lease instead of stranding it', async () => {
  const { db, raw } = sqliteDb()
  const now = 1_760_000_000_000
  const value = envelope([item()])
  seedPendingMarker(raw, value, now)
  const first = value.items[0]!
  await insertJob(db, {
    id: 'exhausted-ready',
    envelopeId: value.envelopeId,
    sessionId: SESSION,
    effectKey: await effectKeyFor(SESSION, first.key),
    messageId: first.key.id,
    chatJid: CHAT,
    senderJid: null,
    fromMe: false,
    messageTimestamp: first.timestamp,
    replyIdempotencyKey: 'wa-work-exhausted-ready',
    dayUtc: '2025-10-09',
    now,
  })

  assert.equal(await claimJob(db, 'exhausted-ready', 'token-a', now, { maxAttempts: 2 }), true)
  assert.equal(await markJobReady(db, 'exhausted-ready', 'token-a', {
    replyText: 'stored',
    model: 'm',
    promptChars: 10,
    inputTokens: 1,
    outputTokens: 1,
    reservedNeurons: 25,
    usedNeurons: 1,
    now,
  }), true)
  assert.equal(
    await claimJob(db, 'exhausted-ready', 'token-b', now + JOB_LEASE_MS + 1, { maxAttempts: 2 }),
    true,
  )
  assert.equal((await readJob(db, 'exhausted-ready'))?.attempts, 2)

  const handled = await recoverJobs(db, runDeps({ now: () => now + 2 * JOB_LEASE_MS + 2 }))
  assert.equal(handled, 1)
  const row = await readJob(db, 'exhausted-ready')
  assert.equal(row?.state, 'failed')
  assert.equal(row?.error_code, 'attempts_exhausted')
  assert.equal(row?.run_token, null)
})

test('retention purges old jobs, complete markers and abandoned pending markers', async () => {
  const { db, raw } = sqliteDb()
  const now = 1_760_000_000_000
  const old = now - RETENTION_MS - 1
  const oldPending = now - PURGE_PENDING_MS - 1
  raw.prepare(`
    INSERT INTO work_envelopes
      (envelope_id, event, item_count, admission_state, jobs_created, duplicates, skipped,
       reject_code, created_at, completed_at)
    VALUES ('old-complete', 'messages.upsert', 1, 'complete', 1, 0, 0, NULL, ?, ?),
           ('old-pending', 'messages.upsert', 1, 'pending', 0, 0, 0, NULL, ?, NULL),
           ('fresh-complete', 'messages.upsert', 1, 'complete', 1, 0, 0, NULL, ?, ?)
  `).run(old, old, oldPending, now, now)
  raw.prepare(`
    INSERT INTO work_jobs
      (id, envelope_id, session_id, effect_key, message_id, chat_jid, sender_jid, from_me,
       message_timestamp, state, run_token, attempts, model, prompt_chars, ai_input_tokens,
       ai_output_tokens, reserved_neurons, used_neurons, reply_text, reply_idempotency_key,
       reply_message_id, reply_state, reply_attempts, error_code, day_utc, created_at,
       updated_at, started_at, finished_at)
    VALUES ('old-job', 'old-complete', 's', 'e1', 'm1', ?, NULL, 0, NULL, 'failed', NULL, 2,
      NULL, NULL, NULL, NULL, 0, 0, NULL, 'wa-work-old-job', NULL, NULL, 0, 'ai_failed',
      '2025-10-09', ?, ?, NULL, NULL),
      ('fresh-job', 'fresh-complete', 's', 'e2', 'm2', ?, NULL, 0, NULL, 'failed', NULL, 2,
      NULL, NULL, NULL, NULL, 0, 0, NULL, 'wa-work-fresh-job', NULL, NULL, 0, 'ai_failed',
      '2025-10-09', ?, ?, NULL, NULL)
  `).run(CHAT, old, old, CHAT, now, now)

  const purged = await purgeExpired(db, now, now - RETENTION_MS, now - PURGE_PENDING_MS,
    PURGE_LIMIT)
  assert.equal(purged, true)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM work_jobs').get()?.n, 1)
  assert.deepEqual(
    (raw.prepare('SELECT envelope_id FROM work_envelopes ORDER BY envelope_id').all() as
      unknown as { envelope_id: string }[]).map(row => row.envelope_id),
    ['fresh-complete'],
  )
  assert.equal(
    raw.prepare('SELECT COUNT(*) AS n FROM work_meta WHERE key = ?').get('retention_purged_at')?.n,
    1,
  )
  const spent = raw.prepare(
    'SELECT d1_writes_est FROM work_daily_usage WHERE day_utc = ?',
  ).get(new Date(now).toISOString().slice(0, 10))?.d1_writes_est
  // One job + two markers deleted, plus the marker and usage-counter writes.
  assert.ok(Number(spent) >= 5)
})
