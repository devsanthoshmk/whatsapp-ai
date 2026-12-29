import {
  MAX_HANDOFF_BODY_BYTES, MAX_JOBS_PER_ENVELOPE, RETENTION_MS, isOrdinaryPiChat,
  parseAllowlist, piChatAllowed, readConfig, utcDay,
} from './config.ts'
import { parseHandoffEnvelope, readBoundedJson } from './envelope.ts'
import type { HandoffItem, WorkEnvelope } from './envelope.ts'
import {
  PI_D1_WRITES_PER_JOB, PI_DO_ROWS_PER_DAY, PI_DO_ROWS_PER_JOB, reservePiResources,
} from './pi-budget.ts'
import { isOperatorAlert, reportOperatorBudgets, reportOperatorPiFailure } from './operator-alerts.ts'
import { formatPiFailureAlert } from './pi-failure-alert.ts'
import { serializePiFailure } from './pi-failure.ts'
import { PI_TRANSCRIPT_MS } from './pi-contract.ts'
import { activePiCanary, piCanaryFingerprint } from './pi-canary.ts'
import type { PiJobState, PiRunInput, PiRunResult, PiSource } from './pi-contract.ts'
import { effectKeyFor } from './run.ts'
import type { WorkEnv } from './types.ts'

const PI_HANDOFF_DEADLINE_MS = 23_000
const MAX_PREVIEW_SECONDS = 1800
const MAX_SESSIONS_PER_DAY = 5
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const DIGEST = /^[0-9a-f]{64}$/
const SESSION_ID = /^[\x21-\x7e]{1,128}$/
const encoder = new TextEncoder()

interface PreviewRow {
  id: string
  scope_hash: string
  starts_at: number
  expires_at: number
}

interface JobRow {
  id: string
  preview_id: string | null
  source: PiSource
  state: PiJobState | 'admitted'
  expires_at: number
  canary_fingerprint: string | null
}

type PreviewReceipt = Pick<JobRow, 'id' | 'source' | 'state'> &
  Pick<PiRunResult, 'effects' | 'failureCode'>

type Admission = { row: JobRow; created: boolean }

function jobName(row: Pick<JobRow, 'id' | 'preview_id'>): string {
  return row.preview_id ? 'preview:' + row.preview_id + ':' + row.id : 'live:' + row.id
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

async function hash(values: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(values)))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

async function authorized(request: Request, token: string | undefined): Promise<boolean> {
  if (!token || !DIGEST.test(token)) return false
  const actual = request.headers.get('authorization') ?? ''
  if (actual.length !== 71) return false
  const [supplied, expected] = await Promise.all([
    hash([actual]), hash(['Bearer ' + token]),
  ])
  let difference = 0
  for (let index = 0; index < expected.length; index++) {
    difference |= supplied.charCodeAt(index) ^ expected.charCodeAt(index)
  }
  return difference === 0
}

async function openPreview(env: WorkEnv, body: Record<string, unknown>, now: number) {
  const { sessionId, chatJid, ttlSeconds } = body
  if (Object.keys(body).length !== 3 || typeof sessionId !== 'string' ||
    !SESSION_ID.test(sessionId) || typeof chatJid !== 'string' ||
    !parseAllowlist(chatJid, 1).has(chatJid) || typeof ttlSeconds !== 'number' ||
    !Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > MAX_PREVIEW_SECONDS) {
    return json({ code: 'invalid_scope' }, 400)
  }

  const previewId = crypto.randomUUID()
  const expiresAt = now + ttlSeconds * 1000
  const scope = await hash([sessionId, chatJid])
  const dayStart = Date.parse(utcDay(now))
  const row = await env.DB.prepare(`
    INSERT INTO work_pi_previews (id, scope_hash, starts_at, expires_at)
    SELECT ?, ?, ?, ?
    WHERE (SELECT count(*) FROM work_pi_previews WHERE starts_at >= ?) < ?
      AND NOT EXISTS (SELECT 1 FROM work_pi_previews WHERE scope_hash = ? AND expires_at > ?)
    RETURNING id
  `).bind(previewId, scope, now, expiresAt, dayStart, MAX_SESSIONS_PER_DAY, scope, now).first()
  return row ? json({ previewId, startsAt: now, expiresAt }, 201) : json({ code: 'preview_unavailable' }, 429)
}

function scopedText(item: HandoffItem): item is HandoffItem & {
  text: string
  key: HandoffItem['key'] & { remoteJid: string; fromMe: boolean }
} {
  return item.key.fromMe !== null && item.kind === 'text' && Boolean(item.text?.trim()) &&
    item.key.remoteJid !== null
}

async function admit(
  env: WorkEnv, input: PiRunInput, effectKey: string, now: number,
): Promise<Admission | null> {
  const { scope, jobId, expiresAt } = input
  const existing = await env.DB.prepare('SELECT * FROM work_pi_jobs WHERE id = ?')
    .bind(jobId).first<JobRow>()
  if (existing) return { row: existing, created: false }

  const day = utcDay(now)
  const row = await env.DB.prepare(`
    INSERT INTO work_pi_jobs (id, preview_id, source, day_utc, expires_at, canary_fingerprint, meter_admission)
    SELECT ?, ?, ?, ?, ?, ?, 1
    WHERE (? = 'synthetic' OR NOT EXISTS (
        SELECT 1 FROM work_jobs WHERE session_id = ? AND effect_key = ?
      ))
    AND COALESCE((SELECT d1_writes_est FROM work_daily_usage WHERE day_utc = ?), 0) + ? <= ?
    AND COALESCE((SELECT pi_do_rows_est FROM work_daily_usage WHERE day_utc = ?), 0) + ? <= ?
    AND NOT EXISTS (
      SELECT 1 FROM work_pi_jobs WHERE purged = 0 AND expires_at <= ? LIMIT 1 OFFSET 479
    )
    ON CONFLICT DO NOTHING
    RETURNING *
  `).bind(jobId, scope.previewId, scope.source, day, expiresAt, input.canaryFingerprint ?? null,
    scope.source, scope.sessionId, effectKey, day, PI_D1_WRITES_PER_JOB, readConfig(env).d1WritesPerDay,
    day, PI_DO_ROWS_PER_JOB, PI_DO_ROWS_PER_DAY, now).first<JobRow>()
  if (row) return { row, created: true }
  const raced = await env.DB.prepare('SELECT * FROM work_pi_jobs WHERE id = ?')
    .bind(jobId).first<JobRow>()
  if (raced) return { row: raced, created: false }
  if (input.canaryFingerprint && await env.DB.prepare(
    'SELECT 1 FROM work_pi_jobs WHERE canary_fingerprint = ?',
  ).bind(input.canaryFingerprint).first()) return null
  if (scope.source === 'bridge' && await env.DB.prepare(
    'SELECT 1 FROM work_jobs WHERE session_id = ? AND effect_key = ?',
  ).bind(scope.sessionId, effectKey).first()) return null
  throw new Error('pi_resource_budget')
}

/** Extract the prompt from standalone mentions without changing canary or effect identity. */
export function parsePiTrigger(text: string): string | null {
  const mention = /(?:[,:;(\[{-]+[^\S\r\n]*)?(?<![\p{L}\p{N}_.])@(?:ai|assist)(?![\p{L}\p{N}_]|\.[\p{L}\p{N}_])\.*(?:[^\S\r\n]*[,:;!?)\]}-]+)?/giu
  let found = false
  const prompt = text.replace(mention, () => {
    found = true
    return ' '
  })
    .replace(/[^\S\r\n]+/g, ' ')
    .replace(/ *\r?\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!found || !/[^\s\p{P}]/u.test(prompt)) return null
  return prompt
}

function resolvePiChat(key: HandoffItem['key']) {
  const { remoteJid, remoteJidAlt } = key
  // Prefer the trusted phone alias for any ordinary linked-ID DM so admission, preview
  // suppression and legacy rollback all use the same resolved chat scope.
  if (remoteJid?.endsWith('@lid') && remoteJidAlt?.endsWith('@s.whatsapp.net') &&
    isOrdinaryPiChat(remoteJid) && isOrdinaryPiChat(remoteJidAlt)) {
    return remoteJidAlt
  }
  return remoteJid
}

async function runItem(
  env: WorkEnv, item: HandoffItem, sessionId: string, receivedAt: number,
  preview: PreviewRow | null, now: number, live: ReadonlySet<string>, historyChats: ReadonlySet<string>, ctx?: ExecutionContext,
): Promise<{ receipt: PreviewReceipt; created: boolean } | null> {
  if (!scopedText(item) || isOperatorAlert(item)) return null
  // The bridge assigns this ID before messages.text can echo, including across restarts.
  if (item.key.fromMe && /^3EB0CA55A157[A-F0-9]{28}$/i.test(item.key.id)) return null
  // Use the phone alias attached by the trusted bridge to a linked-ID DM.
  // Resolve before preview matching so a scoped preview still takes precedence.
  const chatJid = preview ? item.key.remoteJid : resolvePiChat(item.key)
  if (!chatJid) return null
  const scopeHash = await hash([sessionId, chatJid])
  if (preview && preview.scope_hash !== scopeHash) return null
  const source: PiSource = preview ? 'synthetic' : 'bridge'
  const matched = preview ?? await env.DB.prepare(`
    SELECT * FROM work_pi_previews
    WHERE scope_hash = ? AND starts_at <= ? AND expires_at > ?
    ORDER BY starts_at DESC LIMIT 1
  `).bind(scopeHash, receivedAt, receivedAt).first<PreviewRow>()
  let canaryFingerprint: string | undefined
  if (!matched) {
    if (!piChatAllowed(chatJid, live, env.WORK_PI_ALL_CHATS_ENABLED)) return null
    if (env.WORK_PI_LIVE_CANARY) {
      const canary = activePiCanary(env.WORK_PI_LIVE_CANARY, now)
      if (!canary || receivedAt < canary.startsAt || receivedAt >= canary.expiresAt ||
        await piCanaryFingerprint(sessionId, chatJid, item.key.fromMe, item.text) !== canary.fingerprint) return null
      canaryFingerprint = canary.fingerprint
    }
  }

  const prompt = parsePiTrigger(item.text)
  if (!prompt) return null

  const effectKey = await effectKeyFor(sessionId, item.key)
  const id = await hash(preview ? [source, preview.id, effectKey] : [source, effectKey])
  const input: PiRunInput = {
    ...(!matched && env.WORK_LOADING_REACTIONS_ENABLED === 'true' && { triggerKey: item.key }),
    jobId: id,
    scope: { sessionId, chatJid, previewId: matched?.id ?? null, source },
    expiresAt: now + PI_TRANSCRIPT_MS,
    deadline: now + PI_HANDOFF_DEADLINE_MS,
    text: prompt,
    ...(canaryFingerprint !== undefined && { canaryFingerprint }),
  }
  const contextScope = await hash([scopeHash, source, matched?.id ?? ''])
  const allHistoryChats = matched ? undefined : env.WORK_PI_ALL_CHATS_ENABLED
  if (env.WORK_PI_HISTORY_ENABLED === 'true' &&
    (source === 'synthetic' || piChatAllowed(chatJid, historyChats, allHistoryChats))) {
    input.history = {
      scopeHash: contextScope,
      receivedAt,
    }
    input.historyText = item.text
  }
  if (env.WORK_PI_CONVERSATION_ENABLED === 'true') {
    input.conversation = { scopeHash: contextScope, receivedAt }
  }
  const admission = await admit(env, input, effectKey, now)
  if (!admission || admission.row.preview_id !== input.scope.previewId ||
    admission.row.canary_fingerprint !== (canaryFingerprint ?? null)) return null
  const { row, created } = admission
  const stub = env.PI_JOBS!.getByName(jobName(row))
  if (row.state !== 'admitted') {
    const stored = preview && row.expires_at > now ? await stub.results() : null
    return {
      created,
      receipt: {
        id, source, state: row.state,
        ...(stored?.effects && { effects: stored.effects }),
        ...(stored?.failureCode && { failureCode: stored.failureCode }),
      },
    }
  }
  const active = row.expires_at > now
  const result: PiRunResult = active
    ? await stub.run({ ...input, expiresAt: row.expires_at })
    : {
      state: 'failed',
      failure: { stage: 'job', code: 'pi_attempt_closed', message: 'The Pi job expired before it could run.' },
    }
  const failureDetail = result.state === 'failed' && result.failure ? serializePiFailure(result.failure) : null
  const updated = await env.DB.prepare("UPDATE work_pi_jobs SET state = ?, failure_detail = ? WHERE id = ? AND state = 'admitted'")
    .bind(result.state, failureDetail, id).run()
  if (updated.meta.changes && source === 'bridge' && !matched) {
    const format = formatPiFailureAlert(result, item, chatJid, receivedAt)
    if (format) {
      const report = reportOperatorPiFailure(env, Date.now(), sessionId, id, format)
      if (ctx) ctx.waitUntil(report)
      else await report
    }
  }
  return {
    created,
    receipt: {
      id, source, state: result.state,
      ...(preview && result.effects && { effects: result.effects }),
      ...(preview && result.failureCode && { failureCode: result.failureCode }),
    },
  }
}

async function processPi(
  env: WorkEnv, envelope: WorkEnvelope, now: number, preview: PreviewRow | null, ctx?: ExecutionContext,
) {
  const { sessionId, receivedAt } = envelope
  const jobs: PreviewReceipt[] = []
  let pending = false
  let budgetRejected = false
  let created = 0
  if (sessionId && envelope.event === 'messages.upsert' &&
    receivedAt > now - PI_TRANSCRIPT_MS && receivedAt <= now + 300_000) {
    const live = parseAllowlist(env.WORK_PI_JID_ALLOWLIST)
    const historyChats = parseAllowlist(env.WORK_PI_HISTORY_JID_ALLOWLIST)
    const work = envelope.items.map(item =>
      runItem(env, item, sessionId, receivedAt, preview, now, live, historyChats, ctx))
    for (const result of await Promise.allSettled(work)) {
      if (result.status === 'rejected') {
        pending = true
        if (result.reason instanceof Error && result.reason.message === 'pi_resource_budget') budgetRejected = true
      }
      else if (result.value) {
        jobs.push(result.value.receipt)
        if (result.value.created) created++
      }
    }
  }
  if (budgetRejected && !preview) {
    const report = reportOperatorBudgets(env, now, 'Pi admission')
    if (ctx) ctx.waitUntil(report)
    else await report
  }
  return {
    accepted: !pending,
    ...(pending && { retryable: true, code: budgetRejected ? 'pi_resource_budget' : 'work_incomplete' }),
    created,
    duplicates: jobs.length - created,
    skipped: envelope.itemCount - jobs.length,
    states: jobs.map(job => job.state),
    ...(preview && { jobs }),
  }
}

export function handlePiHandoff(env: WorkEnv, envelope: WorkEnvelope, ctx?: ExecutionContext) {
  if (!env.PI_JOBS) return Promise.resolve({ accepted: false, code: 'work_incomplete', created: 0 })
  return processPi(env, envelope, Date.now(), null, ctx)
}

export async function handlePiPreview(request: Request, env: WorkEnv, path: string, ctx?: ExecutionContext): Promise<Response> {
  if (env.WORK_PI_ENABLED !== 'true' || !env.PI_JOBS ||
    !await authorized(request, env.WORK_PI_PREVIEW_TOKEN)) return new Response(null, { status: 404 })
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return json({ code: 'json_required' }, 415)
  }
  const now = Date.now()
  if (!await reservePiResources(env, 'preview', now)) {
    return json({ code: 'pi_resource_budget' }, 429)
  }
  const raw = await readBoundedJson(request.body, MAX_HANDOFF_BODY_BYTES + 256)
  if (!raw.ok) return json({ code: raw.code }, raw.code === 'body_too_large' ? 413 : 400)
  const body = record(raw.value)
  if (!body) return json({ code: 'invalid_input' }, 400)

  if (path === '/v1/pi/preview/sessions') return openPreview(env, body, now)
  const { previewId } = body
  if (typeof previewId !== 'string' || !ID.test(previewId)) return json({ code: 'invalid_scope' }, 400)
  const preview = await env.DB.prepare('SELECT * FROM work_pi_previews WHERE id = ?')
    .bind(previewId).first<PreviewRow>()
  if (!preview || preview.expires_at + PI_TRANSCRIPT_MS <= now) return json({ code: 'preview_missing' }, 404)

  if (path === '/v1/pi/preview/events') {
    if (Object.keys(body).length !== 2) return json({ code: 'invalid_input' }, 400)
    if (preview.expires_at <= now) return json({ code: 'preview_expired' }, 409)
    const parsed = parseHandoffEnvelope(body.envelope)
    if (!parsed.ok) return json({ code: parsed.code }, 400)
    const envelope = parsed.value
    if (!envelope.sessionId || envelope.event !== 'messages.upsert' ||
      envelope.receivedAt < preview.starts_at || envelope.receivedAt >= preview.expires_at) {
      return json({ code: 'invalid_scope' }, 400)
    }
    const scopes = await Promise.all(envelope.items.map(item =>
      hash([envelope.sessionId!, item.key.remoteJid ?? ''])))
    if (scopes.some(scope => scope !== preview.scope_hash)) return json({ code: 'invalid_scope' }, 400)
    const summary = await processPi(env, envelope, now, preview, ctx)
    return json(summary)
  }

  const { jobId = null } = body
  if (Object.keys(body).some(key => key !== 'previewId' && key !== 'jobId') ||
    (jobId !== null && (typeof jobId !== 'string' || !DIGEST.test(jobId)))) {
    return json({ code: 'invalid_input' }, 400)
  }
  const rows = await env.DB.prepare(`
    SELECT * FROM work_pi_jobs WHERE preview_id = ? AND expires_at > ?
      AND (? IS NULL OR id = ?)
    ORDER BY expires_at DESC, id LIMIT ?
  `).bind(previewId, now, jobId, jobId, MAX_JOBS_PER_ENVELOPE).all<JobRow>()
  const jobs = await Promise.all(rows.results.map(async row => {
    const stored = await env.PI_JOBS!.getByName(jobName(row)).results()
    return {
      id: row.id, source: row.source, state: row.state, effects: stored?.effects ?? [],
      ...(stored?.failureCode && { failureCode: stored.failureCode }),
    }
  }))
  return json({ jobs })
}

export async function purgePi(env: WorkEnv, now: number): Promise<void> {
  if (!env.PI_JOBS) return
  const rows = await env.DB.prepare(`
    SELECT id, preview_id, expires_at FROM work_pi_jobs WHERE purged = 0 AND expires_at <= ?
    ORDER BY expires_at LIMIT 20
  `).bind(now).all<Pick<JobRow, 'id' | 'preview_id' | 'expires_at'>>()
  for (const row of rows.results) {
    await env.PI_JOBS.getByName(jobName(row)).purge(row.expires_at)
    await env.DB.prepare('UPDATE work_pi_jobs SET purged = 1 WHERE id = ?').bind(row.id).run()
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM work_pi_jobs WHERE purged = 1 AND expires_at <= ?').bind(now - RETENTION_MS),
    env.DB.prepare('DELETE FROM work_pi_previews WHERE expires_at <= ?').bind(now - 2 * PI_TRANSCRIPT_MS),
  ])
}

/** Protect admitted bridge effects and recently captured traffic across a Pi gate rollback. */
export async function legacyAfterPi(env: WorkEnv, envelope: WorkEnvelope): Promise<WorkEnvelope | null> {
  if (envelope.event !== 'messages.upsert') return envelope
  const items = envelope.items.filter(item => !isOperatorAlert(item))
  if (items.length === 0 && envelope.items.length > 0) return null
  if (items.length !== envelope.items.length) envelope = { ...envelope, items, itemCount: items.length }
  if (!env.PI_JOBS || !envelope.sessionId) return envelope
  const { sessionId, receivedAt } = envelope
  const identities = await Promise.all(envelope.items.map(async (item, index) => {
    if (!item.key.remoteJid) return { index, scope: null, id: null }
    const alias = resolvePiChat(item.key)
    const [scope, aliasScope, key] = await Promise.all([
      hash([sessionId, item.key.remoteJid]),
      alias && alias !== item.key.remoteJid ? hash([sessionId, alias]) : null,
      effectKeyFor(sessionId, item.key),
    ])
    return { index, scope, aliasScope, id: await hash(['bridge', key]) }
  }))
  const blocked = await env.DB.prepare(`
    SELECT json_extract(input.value, '$.index') AS position FROM json_each(?) AS input
    WHERE EXISTS (SELECT 1 FROM work_pi_jobs WHERE id = json_extract(input.value, '$.id'))
       OR EXISTS (SELECT 1 FROM work_pi_previews
         WHERE scope_hash IN (json_extract(input.value, '$.scope'), json_extract(input.value, '$.aliasScope'))
           AND starts_at <= ? AND expires_at > ?)
  `).bind(JSON.stringify(identities), receivedAt, receivedAt).all<{ position: number }>()
  if (blocked.results.length === 0) return envelope
  const blockedPositions = new Set(blocked.results.map(row => row.position))
  const remaining = envelope.items.filter((_, index) => !blockedPositions.has(index))
  return remaining.length ? { ...envelope, items: remaining, itemCount: remaining.length } : null
}
