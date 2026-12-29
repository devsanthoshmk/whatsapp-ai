import assert from 'node:assert/strict'
import { test } from 'node:test'
import { utcDay } from '../src/config.ts'
import {
  isOperatorAlert, observeOperatorSession, purgeOperatorAlerts, reportOperatorBudgets, reportOperatorPiFailure,
} from '../src/operator-alerts.ts'
import type { WorkEnv } from '../src/types.ts'
import { CHAT, SESSION, envelope, item, sqliteDb } from './support.ts'

const now = Date.parse('2026-12-21T12:00:00Z')

function fixture() {
  const { db, raw } = sqliteDb()
  const requests: Request[] = []
  let aiCalls = 0
  const env: WorkEnv = {
    DB: db,
    AI: { async run() { aiCalls++; throw new Error('unexpected AI call') } },
    RELAY: { async fetch(input, init) {
      requests.push(new Request(input, init))
      return Response.json({ result: null })
    } },
    RELAY_CALLER_KEY: 'a'.repeat(64),
    WORK_OPERATOR_ALERTS_ENABLED: 'true',
    WORK_OPERATOR_ALERT_JID: CHAT,
    REPLY_ENABLED: 'false',
  }
  const usage = async (neurons: number) => {
    await db.prepare(`
      INSERT INTO work_daily_usage (day_utc, ai_neurons_est, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(day_utc) DO UPDATE SET ai_neurons_est = excluded.ai_neurons_est
    `).bind(utcDay(now), neurons, now).run()
  }
  return { env, raw, requests, usage, aiCalls: () => aiCalls }
}

test('alerts report thresholds and rejections once through the relay with replies off', async () => {
  const { env, raw, requests, usage, aiCalls } = fixture()
  try {
    await observeOperatorSession(env, envelope([], { receivedAt: now }), now)
    await usage(7199)
    await reportOperatorBudgets(env, now)
    assert.equal(requests.length, 0)

    for (const value of [7200, 8100, 9000]) {
      await usage(value)
      await Promise.all([reportOperatorBudgets(env, now), reportOperatorBudgets(env, now)])
    }
    await reportOperatorBudgets(env, now, 'Workers AI budget')
    await reportOperatorBudgets(env, now, 'Workers AI budget')
    assert.equal(requests.length, 4)
    assert.equal(aiCalls(), 0)
    const seen: string[] = []
    for (const request of requests) {
      assert.equal(new URL(request.url).pathname, '/work/v1/operations/messages.text')
      assert.equal(request.headers.get('x-bridge-session-id'), SESSION)
      const { jid, text } = await request.json() as { jid: string; text: string }
      assert.equal(jid, CHAT)
      assert.match(text, /2026-12-22 00:00 UTC/)
      assert.ok(text.length <= 256)
      assert.equal(isOperatorAlert(item({ text, key: { fromMe: true } })), true)
      assert.equal(isOperatorAlert(item({ text })), false)
      seen.push(text)
    }
    assert.match(seen[0]!, /WARNING.*80% \(7200\/9000\)/)
    assert.match(seen[1]!, /WARNING.*90% \(8100\/9000\)/)
    assert.match(seen[2]!, /ERROR.*100% \(9000\/9000\)/)
    assert.match(seen[3]!, /ERROR.*rejected \(Workers AI budget 9000\/9000\)/)
  } finally {
    raw.close()
  }
})

test('the Pi failure gate defaults closed and budget alerts can still send', async () => {
  const { env, raw, requests, usage } = fixture()
  try {
    await observeOperatorSession(env, envelope([], { receivedAt: now }), now)
    let formats = 0
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      await reportOperatorPiFailure({ ...env, WORK_PI_FAILURE_ALERTS_ENABLED: value },
        now, SESSION, 'a'.repeat(64), () => {
          formats++
          return 'failure alert'
        })
    }
    assert.equal(formats, 0)
    assert.equal(requests.length, 0)
    assert.deepEqual(raw.prepare('SELECT alert_key FROM work_operator_alerts').all(), [])

    await usage(9000)
    await reportOperatorBudgets({ ...env, WORK_PI_FAILURE_ALERTS_ENABLED: 'false' }, now)
    assert.equal(requests.length, 1)
  } finally {
    raw.close()
  }
})

test('the gate, invalid recipient and missing or stale session prevent alert attempts', async () => {
  const { env, raw, requests, usage } = fixture()
  try {
    await usage(9000)
    const gated = { ...env, WORK_OPERATOR_ALERTS_ENABLED: 'false' }
    await observeOperatorSession(gated, envelope([], { receivedAt: now }), now)
    await reportOperatorBudgets(gated, now)
    await reportOperatorBudgets(env, now)
    await observeOperatorSession(env, envelope([], { receivedAt: now - 86_400_001 }), now)
    await reportOperatorBudgets(env, now)
    raw.prepare('INSERT INTO work_operator_session VALUES (1, ?, ?)').run(SESSION, now - 86_400_001)
    await reportOperatorBudgets(env, now)
    assert.equal(requests.length, 0)

    await observeOperatorSession(env, envelope([], { receivedAt: now }), now)
    await reportOperatorBudgets({ ...env, WORK_OPERATOR_ALERT_JID: '123456789@g.us' }, now)
    assert.equal(requests.length, 0)
    await reportOperatorBudgets(env, now)
    assert.equal(requests.length, 1)
  } finally {
    raw.close()
  }
})

test('expired alert claims are pruned even while alerts are disabled', async () => {
  const { env, raw } = fixture()
  try {
    const oldDay = utcDay(now - 3 * 86_400_000)
    const day = utcDay(now)
    raw.prepare('INSERT INTO work_operator_alerts VALUES (?, ?)').run(oldDay, 'old')
    raw.prepare('INSERT INTO work_operator_alerts VALUES (?, ?)').run(day, 'current')
    await purgeOperatorAlerts({ ...env, WORK_OPERATOR_ALERTS_ENABLED: 'false' }, now)
    const rows = raw.prepare('SELECT alert_key FROM work_operator_alerts')
      .all() as { alert_key: string }[]
    assert.deepEqual(rows.map(row => row.alert_key), ['current'])
  } finally {
    raw.close()
  }
})
