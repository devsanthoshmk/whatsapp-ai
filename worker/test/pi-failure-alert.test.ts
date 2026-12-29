import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeOperatorSession, reportOperatorPiFailure } from '../src/operator-alerts.ts'
import { handlePiHandoff } from '../src/pi-admission.ts'
import { formatPiFailureAlert } from '../src/pi-failure-alert.ts'
import type { PiRunInput, PiRunResult } from '../src/pi-contract.ts'
import type { WorkEnv } from '../src/types.ts'
import { CHAT, SESSION, envelope, item, sqliteDb } from './support.ts'

const now = Date.parse('2026-12-29T12:00:00Z')
const group = '123456789-123@g.us'

test('private alert uses saved labels, fixed copy, IST and a bounded single-line excerpt', () => {
  const trigger = {
    ...item({ key: { remoteJid: group }, text: '@AI\u202e *hello*\nhttps://example.com/private ' + 'x'.repeat(200) }),
    senderContactName: 'Saved *Name*\n',
    chatTitle: 'Test Group',
  }
  const text = formatPiFailureAlert({
    state: 'failed', failure: { stage: 'model', code: 'ai_failed', message: 'private provider error' },
  }, trigger, group, now)!()
  assert.match(text, /\*Trigger:\* @AI hello \[link removed\] x+…\n/)
  assert.match(text, /\*Invoked by:\* Saved Name\n\*Chat:\* Group · Test Group/)
  assert.match(text, /17:30 IST/)
  assert.match(text, /AI service could not complete the request/)
  assert.match(text, /\*Code:\* ai_failed/)
  assert.doesNotMatch(text, /private|\u202e/)
})

test('live handoff sends a private reconciliation alert once and skips the outgoing echo', async () => {
  const { db, raw } = sqliteDb()
  const requests: Request[] = []
  const inputs: PiRunInput[] = []
  const outcome: PiRunResult = { state: 'reconcile', failureCode: 'private upstream text' }
  const env: WorkEnv = {
    DB: db,
    AI: { async run() { throw new Error('unexpected AI call') } },
    RELAY: { async fetch(input, init) {
      requests.push(new Request(input, init))
      return Response.json({ error: 'private relay error' }, { status: 503 })
    } },
    RELAY_CALLER_KEY: 'a'.repeat(64),
    WORK_OPERATOR_ALERTS_ENABLED: 'true',
    WORK_PI_FAILURE_ALERTS_ENABLED: 'true',
    WORK_OPERATOR_ALERT_JID: CHAT,
    WORK_PI_ENABLED: 'true',
    WORK_PI_ALL_CHATS_ENABLED: 'true',
    PI_JOBS: { getByName: () => ({
      async run(input) { inputs.push(input); return outcome },
      async results() { return outcome },
      async purge() {},
    }) },
  }
  try {
    const receivedAt = Date.now()
    const event = envelope([item({ key: { fromMe: true, remoteJid: group }, text: '@AI alert test' })], { receivedAt })
    await observeOperatorSession(env, event, receivedAt)
    const outcomes = await Promise.all([handlePiHandoff(env, event), handlePiHandoff(env, event)])
    assert.ok(outcomes.every(summary => summary.accepted))
    assert.equal(requests.length, 1)
    const { jid, text } = await requests[0]!.json() as { jid: string; text: string }
    assert.equal(jid, CHAT)
    assert.match(text, /Invoked by:\* You/)
    assert.match(text, /Group · 123456789-123/)
    assert.match(text, /Check the original chat/)
    assert.match(text, /outcome_unknown/)
    assert.doesNotMatch(text, /private upstream text/)
    const rows = raw.prepare('SELECT alert_key FROM work_operator_alerts').all()
    assert.match(String(rows[0]?.alert_key), /^pi-failure-[a-f0-9]{64}$/)
    const echo = envelope([item({ key: { fromMe: true }, text })], { receivedAt })
    assert.equal((await handlePiHandoff(env, echo)).created, 0)
    const replay = await handlePiHandoff(env, event)
    assert.ok('duplicates' in replay)
    assert.equal(replay.duplicates, 1)
    assert.ok(inputs.every(input => input.text === 'alert test'))
    assert.equal(requests.length, 1)

    const scopeHash = Buffer.from(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify([SESSION, group])))).toString('hex')
    raw.prepare('INSERT INTO work_pi_previews (id, scope_hash, starts_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('00000000-0000-4000-8000-000000000000', scopeHash, receivedAt - 1, receivedAt + 60_000)
    const preview = await handlePiHandoff(env, envelope([
      item({ key: { remoteJid: group }, text: '@AI scoped preview' }),
    ], { receivedAt }))
    assert.equal(preview.created, 1)
    assert.ok(inputs.at(-1)?.scope.previewId)
    assert.equal(requests.length, 1)

    await reportOperatorPiFailure(env, receivedAt, 'old-session', 'b'.repeat(64), () => 'wrong session')
    assert.equal(requests.length, 1)

    const insertBudgetClaim = raw.prepare('INSERT INTO work_operator_alerts VALUES (?, ?)')
    for (let i = 0; i < 7; i++) insertBudgetClaim.run(new Date(receivedAt).toISOString().slice(0, 10), 'budget-' + i)
    await reportOperatorPiFailure(env, receivedAt, SESSION, 'c'.repeat(64), () => 'daily cap reached')
    assert.equal(requests.length, 1)
  } finally {
    raw.close()
  }
})

test('intentional reply suppression is silent and a coded delivery stop gets a readable alert', () => {
  const trigger = item()
  assert.equal(formatPiFailureAlert({ state: 'ready' }, trigger, CHAT, now), null)
  const text = formatPiFailureAlert({
    state: 'ready', failureCode: 'relay_budget_exhausted',
  }, trigger, CHAT, now)!()
  assert.match(text, /DM · \+111111111111/)
  assert.match(text, /daily WhatsApp reply limit/)
  assert.match(text, /after the limit resets/)
})
