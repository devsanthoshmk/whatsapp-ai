import { readConfig, utcDay } from './config.ts'
import type { HandoffItem, WorkEnvelope } from './envelope.ts'
import { logger } from './log.ts'
import { MAX_PUBLIC_READS_PER_DAY, MAX_PUBLIC_SEARCHES_PER_DAY, MAX_SKILL_SELECTORS_PER_DAY } from './pi-conversation.ts'
import { PI_DO_ROWS_PER_DAY, PI_PREVIEW_REQUESTS_PER_DAY, PI_RELAY_BYTES_PER_DAY } from './pi-budget.ts'
import { GOOGLE_GEMMA_CALLS_PER_DAY, pacificDay } from './pi-google-gemma.ts'
import { createRelaySender } from './reply.ts'
import type { WorkEnv } from './types.ts'

const DAY = 86_400_000
const HOUR = 3_600_000
const ALERTS_PER_DAY = 8
const HEADER = '*Chat Assist operator alert*'

type Rejection = 'Pi admission' | 'Pi preview' | 'Pi relay' | 'Workers AI budget' |
  'Workers AI rate limit' | 'Google Gemma budget or rate limit' | 'Group creation' |
  'Legacy admission' | 'Public search' | 'Public search rate limit' | 'Public read' | 'Skill selector'

function operatorJid(env: WorkEnv): string | undefined {
  const jid = env.WORK_OPERATOR_ALERT_JID
  if (env.WORK_OPERATOR_ALERTS_ENABLED === 'true' && jid && /^[1-9]\d{5,14}@s\.whatsapp\.net$/.test(jid)) {
    return jid
  }
}

export function isOperatorAlert(item: HandoffItem): boolean {
  return item.key.fromMe === true && item.text?.startsWith(HEADER) === true
}

/** Only the authenticated Queue handoff calls this, after validation. Preview cannot seed it. */
export async function observeOperatorSession(env: WorkEnv, envelope: WorkEnvelope, now: number): Promise<void> {
  const { sessionId, receivedAt } = envelope
  if (!operatorJid(env) || !sessionId || !/^[\x21-\x7e]{1,128}$/.test(sessionId) ||
    receivedAt <= now - DAY || receivedAt > now + 300_000) return
  try {
    await env.DB.prepare(`
      INSERT INTO work_operator_session (id, session_id, observed_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, observed_at = excluded.observed_at
      WHERE excluded.observed_at > observed_at
        AND (session_id <> excluded.session_id OR excluded.observed_at >= observed_at + ?)
    `).bind(sessionId, receivedAt, HOUR).run()
  } catch {
    logger.warn('work_operator_alert', { code: 'session_store_failed' })
  }
}

interface Metric {
  label: string
  usage: number
  limit: number
}

export async function reportOperatorBudgets(env: WorkEnv, now: number, rejection?: Rejection): Promise<void> {
  const jid = operatorJid(env)
  if (!jid) return
  try {
    const day = utcDay(now)
    const config = readConfig(env)
    const [current, publicUsage, google] = await Promise.all([
      env.DB.prepare('SELECT * FROM work_daily_usage WHERE day_utc = ?').bind(day).first<Record<string, number>>(),
      env.DB.prepare('SELECT * FROM work_pi_public_usage WHERE day_utc = ?').bind(day).first<Record<string, number>>(),
      env.DB.prepare('SELECT calls FROM work_pi_google_usage WHERE day_pacific = ?')
        .bind(pacificDay.format(now)).first<Record<string, number>>(),
    ])
    const metric = (label: string, column: string, limit: number, row = current): Metric => ({
      label, limit, usage: row?.[column] ?? 0,
    })
    const metrics = [
      metric('Workers AI budget', 'ai_neurons_est', config.aiNeuronsPerDay),
      metric('D1 writes', 'd1_writes_est', config.d1WritesPerDay),
      metric('Legacy jobs', 'jobs_created', config.jobsPerDay),
      metric('Group creation', 'group_tools', config.groupToolsPerDay),
      metric('DO row writes', 'pi_do_rows_est', PI_DO_ROWS_PER_DAY),
      metric('Pi preview', 'pi_preview_requests', PI_PREVIEW_REQUESTS_PER_DAY),
      metric('Pi relay', 'pi_relay_bytes', PI_RELAY_BYTES_PER_DAY),
      metric('Public search', 'searches', MAX_PUBLIC_SEARCHES_PER_DAY, publicUsage),
      metric('Public read', 'reads', MAX_PUBLIC_READS_PER_DAY, publicUsage),
      metric('Skill selector', 'selectors', MAX_SKILL_SELECTORS_PER_DAY, publicUsage),
      metric('Google Gemma daily calls', 'calls', GOOGLE_GEMMA_CALLS_PER_DAY, google),
    ]
    const candidates: {
      key: string; severity: string; detail: string; reset?: string; previousDay?: boolean
    }[] = []
    if (rejection) {
      const label = rejection === 'Google Gemma budget or rate limit' ? 'Google Gemma daily calls'
        : rejection === 'Public search rate limit' ? 'Public search'
          : rejection === 'Workers AI rate limit' ? 'Workers AI budget' : rejection
      const relevant = rejection === 'Pi admission' ? ['D1 writes', 'DO row writes']
        : rejection === 'Legacy admission' ? ['D1 writes', 'Legacy jobs'] : [label]
      const measured = metrics.filter(entry => relevant.includes(entry.label))
        .map(({ label, usage, limit }) => `${label} ${usage}/${limit}`).join(', ')
      candidates.push({
        key: rejection + ':rejected',
        severity: '⛔ *ERROR*',
        detail: rejection + ' rejected' + (measured ? ` (${measured})` : ''),
        ...(rejection === 'Google Gemma budget or rate limit' ? { reset: 'rolling minute or midnight Pacific' }
          : rejection.endsWith('rate limit') ? { reset: 'provider rate window' } : {}),
      })
    }
    for (const { label, usage, limit } of metrics) {
      if (limit <= 0 || usage * 100 < limit * 80) continue
      const threshold = usage >= limit ? 100 : usage * 100 >= limit * 90 ? 90 : 80
      candidates.push({
        key: label + ':' + threshold + (label === 'Google Gemma daily calls' ? ':' + pacificDay.format(now) : ''),
        ...(label === 'Google Gemma daily calls' ? { reset: 'midnight Pacific', previousDay: true } : {}),
        severity: threshold === 100 ? '⛔ *ERROR*' : '⚠️ *WARNING*',
        detail: `${label} ${threshold}% (${usage}/${limit})`,
      })
    }
    if (!candidates.length) return

    const dailyReset = new Date(Date.parse(day) + DAY).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    await sendOperatorAlert(env, jid, now, candidates.map(({ key, severity, detail, reset, previousDay }) => ({
      key, previousDay,
      text: `${severity} ${detail}\n_Reset:_ ${reset ?? dailyReset}\n_Action:_ Check quota and recent usage.`,
    })))
  } catch {
    logger.warn('work_operator_alert', { code: 'report_failed' })
  }
}

interface AlertCandidate {
  key: string
  text: string
  previousDay?: boolean
}

async function sendOperatorAlert(
  env: WorkEnv, jid: string, now: number, candidates: AlertCandidate[], expectedSession?: string,
): Promise<void> {
  const sender = createRelaySender(env.RELAY, env.RELAY_CALLER_KEY)
  const session = await env.DB.prepare('SELECT session_id, observed_at FROM work_operator_session WHERE id = 1')
    .first<{ session_id: string; observed_at: number }>()
  if (!sender || !session || session.observed_at <= now - DAY) {
    logger.warn('work_operator_alert', { code: !sender ? 'relay_unconfigured' : 'session_missing_or_stale' })
    return
  }
  if (expectedSession !== undefined && session.session_id !== expectedSession) return
  const day = utcDay(now)
  for (const { key, text, previousDay } of candidates) {
    const claimed = await env.DB.prepare(`
      INSERT INTO work_operator_alerts (day_utc, alert_key)
      SELECT ?, ? WHERE (SELECT count(*) FROM work_operator_alerts WHERE day_utc = ?) < ?
        AND NOT EXISTS (SELECT 1 FROM work_operator_alerts WHERE day_utc = ? AND alert_key = ?)
      ON CONFLICT DO NOTHING
    `).bind(day, key, day, ALERTS_PER_DAY, previousDay ? utcDay(now - DAY) : day, key).run()
    if (!claimed.meta.changes) continue
    const result = await sender.send({
      jid,
      sessionId: session.session_id,
      idempotencyKey: 'wa-operator-' + day + '-' + key.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      text: HEADER + '\n' + text,
    })
    if (result.kind !== 'sent') logger.warn('work_operator_alert', { code: result.code })
    // One relay operation per report. Keep the claim even if the send was ambiguous.
    break
  }
}

export async function reportOperatorPiFailure(
  env: WorkEnv, now: number, sessionId: string, jobId: string, format: () => string,
): Promise<void> {
  if (env.WORK_PI_FAILURE_ALERTS_ENABLED !== 'true') return
  const jid = operatorJid(env)
  if (!jid || !/^[a-f0-9]{64}$/.test(jobId)) return
  try {
    await sendOperatorAlert(env, jid, now, [{
      key: 'pi-failure-' + jobId, text: format(), previousDay: true,
    }], sessionId)
  } catch {
    logger.warn('work_operator_alert', { code: 'report_failed' })
  }
}

export async function purgeOperatorAlerts(env: WorkEnv, now: number): Promise<void> {
  await env.DB.prepare('DELETE FROM work_operator_alerts WHERE day_utc < ?')
    .bind(utcDay(now - 2 * DAY)).run()
}
