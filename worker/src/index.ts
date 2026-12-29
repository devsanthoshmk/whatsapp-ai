import {
  AI_TIMEOUT_MS, MAX_HANDOFF_BODY_BYTES, PURGE_LIMIT, PURGE_PENDING_MS, RETENTION_MS,
  readConfig, utcDay,
} from './config.ts'
import type { WorkConfig } from './config.ts'
import { createAiRunner } from './ai.ts'
import { parseHandoffEnvelope, readBoundedJson } from './envelope.ts'
import { logger } from './log.ts'
import { purgeConversation, purgePublicUsage } from './pi-conversation.ts'
import { reservePiResources } from './pi-budget.ts'
import { purgeHistory } from './pi-history.ts'
import { observeOperatorSession, purgeOperatorAlerts, reportOperatorBudgets } from './operator-alerts.ts'
import { handlePiHandoff, handlePiPreview, legacyAfterPi, purgePi } from './pi-admission.ts'
import { createRelaySender } from './reply.ts'
import { purgeExpired, reserveGroupTool } from './repository.ts'
import { processEnvelope, recoverJobs, summaryLogFields } from './run.ts'
import {
  MAX_GROUP_TOOL_BODY_BYTES, createGroupCreator, parseGroupCreateInput,
} from './tools.ts'
import type { WorkEnv } from './types.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function depsFor(env: WorkEnv, config: WorkConfig, ctx?: ExecutionContext) {
  const reportBudget = (reason: 'Workers AI budget' | 'Workers AI rate limit' | 'Legacy admission' | 'Pi relay') => {
    const check = reportOperatorBudgets(env, Date.now(), reason)
    if (!ctx) return check
    ctx.waitUntil(check)
    return Promise.resolve()
  }
  const sender = config.replyEnabled ? createRelaySender(env.RELAY, env.RELAY_CALLER_KEY) : null
  return {
    config,
    reportBudget,
    ai: createAiRunner(env.AI, AI_TIMEOUT_MS),
    relay: sender && {
      async send(target: Parameters<typeof sender.send>[0]) {
        if (!await reservePiResources(env, 'relay', Date.now())) {
          await reportBudget('Pi relay')
          return { kind: 'gate_closed' as const, code: 'relay_budget_exhausted' }
        }
        return sender.send(target)
      },
    },
    logger,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  }
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/

function toolFailure(
  state: 'rejected' | 'retry' | 'gate_closed' | 'stopped',
  code: string,
  status: number,
  retryable = false,
): Response {
  logger.warn('tool_groups_create', { state, code, status })
  return json({
    ok: false,
    code,
    ...(retryable ? { retryable: true } : {}),
  }, status)
}

function stoppedStatus(code: string): number {
  if (code === 'relay_unauthorized' || code === 'unauthorized') return 401
  if (code === 'operation_not_allowed') return 403
  if (code === 'invalid_input') return 400
  if (code === 'session_required') return 428
  if (code === 'session_changed' || code === 'idempotency_conflict' ||
    code === 'outcome_unknown' || code === 'relay_conflict') {
    return 409
  }
  return 502
}

/**
 * Tools-only group creation. The route is internal like `/v1/handoff` (no route and
 * `workers_dev = false`), so a public URL cannot reach it. It reuses the queue's authenticated
 * private mutation entrypoint and the bridge's `groups.create`, session check and idempotency
 * receipt. No model is called. Each attempt reserves one row in `work_daily_usage` before the
 * relay, so the route has a hard daily bound.
 */
async function handleGroupCreate(
  request: Request, env: WorkEnv, config: WorkConfig, ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }
  if (!config.groupToolEnabled) return toolFailure('rejected', 'tools_disabled', 403)

  const sessionId = request.headers.get('x-bridge-session-id') ?? ''
  if (!sessionId) return toolFailure('rejected', 'session_required', 428)
  if (sessionId.length > 128) return toolFailure('rejected', 'invalid_input', 400)

  const idempotencyKey = request.headers.get('idempotency-key') ?? ''
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return toolFailure('rejected', 'idempotency_key_required', 400)
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return toolFailure('rejected', 'json_required', 415)
  }

  const raw = await readBoundedJson(request.body, MAX_GROUP_TOOL_BODY_BYTES)
  if (!raw.ok) {
    return toolFailure('rejected', raw.code, raw.code === 'body_too_large' ? 413 : 400)
  }
  const input = parseGroupCreateInput(raw.value)
  if (!input.ok) return toolFailure('rejected', 'invalid_input', 400)

  const creator = createGroupCreator(env.RELAY, env.RELAY_CALLER_KEY)
  if (!creator) return toolFailure('rejected', 'relay_unconfigured', 503)

  const now = Date.now()
  let reserved: boolean
  try {
    reserved = await reserveGroupTool(env.DB, utcDay(now), now, config.groupToolsPerDay)
  } catch {
    return toolFailure('retry', 'schema_missing', 503, true)
  }
  if (!reserved) {
    const report = reportOperatorBudgets(env, now, 'Group creation')
    if (ctx) ctx.waitUntil(report)
    else await report
    return toolFailure('rejected', 'daily_group_tool_cap', 429)
  }

  const result = await creator.create(input.value, sessionId, idempotencyKey)
  if (result.kind === 'created') {
    logger.info('tool_groups_create', { state: 'created' })
    return json({ ok: true, groupJid: result.groupJid })
  }
  if (result.kind === 'retry') return toolFailure('retry', result.code, 503, true)
  if (result.kind === 'gate_closed') return toolFailure('gate_closed', result.code, 403)
  return toolFailure('stopped', result.code, stoppedStatus(result.code))
}

/**
 * Internal Worker. `workers_dev = false` and no route: the only caller is the Phase 2 queue
 * consumer through the WORK service binding. Nothing here is browser-facing.
 */
export default {
  async fetch(request, env, ctx?: ExecutionContext) {
    const url = new URL(request.url)
    const config = readConfig(env)

    if (url.pathname === '/health' && request.method === 'GET') {
      try {
        await env.DB.prepare('SELECT 1 AS ok FROM work_jobs LIMIT 0').all()
      } catch {
        logger.warn('work_schema_missing', { code: 'schema_missing' })
        return json({ ok: false, code: 'schema_missing' }, 503)
      }
      return json({
        ok: true,
        replyEnabled: config.replyEnabled,
        groupToolEnabled: config.groupToolEnabled,
        groupToolsPerDay: config.groupToolsPerDay,
        model: config.model,
        allowlistSize: config.jidAllowlist.size,
      })
    }

    if (url.pathname === '/v1/tools/groups.create') {
      return handleGroupCreate(request, env, config, ctx)
    }

    if (['/v1/pi/preview/sessions', '/v1/pi/preview/events', '/v1/pi/preview/results'].includes(url.pathname)) {
      try {
        return await handlePiPreview(request, env, url.pathname, ctx)
      } catch {
        return json({ code: 'internal', retryable: true }, 503)
      }
    }

    if (url.pathname !== '/v1/handoff') return new Response(null, { status: 404 })
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    }

    const raw = await readBoundedJson(request.body, MAX_HANDOFF_BODY_BYTES)
    if (!raw.ok) {
      const status = raw.code === 'body_too_large' ? 413 : 400
      logger.warn('work_handoff_rejected', { code: raw.code, status })
      return json({ accepted: false, code: raw.code }, status)
    }
    const parsed = parseHandoffEnvelope(raw.value)
    if (!parsed.ok) {
      logger.warn('work_handoff_rejected', { code: parsed.code, status: 400 })
      return json({ accepted: false, code: parsed.code }, 400)
    }

    const deps = depsFor(env, config, ctx)
    await observeOperatorSession(env, parsed.value, Date.now())

    try {
      if (env.WORK_PI_ENABLED === 'true') {
        const summary = await handlePiHandoff(env, parsed.value, ctx)
        if (ctx && summary.created) ctx.waitUntil(reportOperatorBudgets(env, Date.now()))
        return json(summary, summary.code === 'pi_resource_budget' ? 429 : 200)
      }
      const envelope = await legacyAfterPi(env, parsed.value)
      if (!envelope) {
        return json({ accepted: true, created: 0, duplicates: 0, skipped: parsed.value.itemCount, states: [] })
      }
      const summary = await processEnvelope(env.DB, envelope, deps)
      if (ctx && summary.created) ctx.waitUntil(reportOperatorBudgets(env, Date.now()))
      logger.info('work_handoff', {
        name: parsed.value.event,
        items: parsed.value.items.length,
        ...summaryLogFields(summary),
      })
      return json(summary)
    } catch {
      // Never log exception text: it can contain SQL or bound values.
      logger.warn('work_handoff_failed', { code: 'internal', status: 500 })
      return json({ accepted: false, code: 'internal' }, 500)
    }
  },
  async scheduled(_controller, env, ctx) {
    const config = readConfig(env)
    const deps = depsFor(env, config, ctx)
    ctx.waitUntil((async () => {
      const now = Date.now()
      await reportOperatorBudgets(env, now)
      await purgeOperatorAlerts(env, now).catch(() => logger.warn('work_operator_alert', { code: 'purge_failed' }))
      await purgePi(env, now).catch(() => logger.warn('pi_retention_failed', { code: 'internal' }))
      if (env.PI_JOBS) {
        await purgeHistory(env.DB, now).catch(() => logger.warn('pi_history_retention_failed', { code: 'internal' }))
        await purgeConversation(env.DB, now).catch(() => logger.warn('pi_context_retention_failed', { code: 'internal' }))
        await purgePublicUsage(env.DB, now).catch(() => logger.warn('pi_context_retention_failed', { code: 'internal' }))
      }
      const purged = await purgeExpired(
        env.DB, now, now - RETENTION_MS, now - PURGE_PENDING_MS, PURGE_LIMIT,
      ).catch(() => false)
      if (purged) logger.info('work_retention', {})
      const count = env.WORK_PI_ENABLED === 'true' ? 0 : await recoverJobs(env.DB, deps)
      if (count > 0) logger.info('work_recovery', { jobs: count })
    })().catch(() => {
      logger.warn('work_recovery_failed', { code: 'internal' })
    }))
  },
} satisfies ExportedHandler<WorkEnv>
