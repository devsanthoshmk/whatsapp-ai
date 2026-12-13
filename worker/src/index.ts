import {
  AI_TIMEOUT_MS, MAX_HANDOFF_BODY_BYTES, PURGE_LIMIT, PURGE_PENDING_MS, RETENTION_MS,
  readConfig,
} from './config.ts'
import type { WorkConfig } from './config.ts'
import { createAiRunner } from './ai.ts'
import { parseHandoffEnvelope, readBoundedJson } from './envelope.ts'
import { logger } from './log.ts'
import { createRelaySender } from './reply.ts'
import { purgeExpired } from './repository.ts'
import { processEnvelope, recoverJobs, summaryLogFields } from './run.ts'
import type { WorkEnv } from './types.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function depsFor(env: WorkEnv, config: WorkConfig) {
  return {
    config,
    ai: createAiRunner(env.AI, AI_TIMEOUT_MS),
    relay: config.replyEnabled ? createRelaySender(env.RELAY, env.RELAY_CALLER_KEY) : null,
    logger,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  }
}

/**
 * Internal Worker. `workers_dev = false` and no route: the only caller is the Phase 2 queue
 * consumer through the WORK service binding. Nothing here is browser-facing.
 */
export default {
  async fetch(request, env) {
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
        model: config.model,
        allowlistSize: config.jidAllowlist.size,
      })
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

    const deps = depsFor(env, config)

    try {
      const summary = await processEnvelope(env.DB, parsed.value, deps)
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
    const deps = depsFor(env, config)
    ctx.waitUntil((async () => {
      const now = Date.now()
      const purged = await purgeExpired(
        env.DB, now, now - RETENTION_MS, now - PURGE_PENDING_MS, PURGE_LIMIT,
      ).catch(() => false)
      if (purged) logger.info('work_retention', {})
      const count = await recoverJobs(env.DB, deps)
      if (count > 0) logger.info('work_recovery', { jobs: count })
    })().catch(() => {
      logger.warn('work_recovery_failed', { code: 'internal' })
    }))
  },
} satisfies ExportedHandler<WorkEnv>
