import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handlePiHandoff } from '../src/pi-admission.ts'
import { canDispatchPiLive, piCanaryFingerprint } from '../src/pi-canary.ts'
import type { PiRunInput } from '../src/pi-contract.ts'
import type { WorkEnv } from '../src/types.ts'
import { CHAT, SESSION, envelope, item, sqliteDb } from './support.ts'

test('a scoped canary claims one job across concurrent bridge triggers and exact reply echoes', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.now()
    const text = '@AI Local canary trigger unique to this attempt'
    const fingerprint = await piCanaryFingerprint(SESSION, CHAT, true, text)
    const calls: PiRunInput[] = []
    const makeStub = () => ({
      async run(input: PiRunInput) {
        calls.push(input)
        return { state: 'replied' as const }
      },
      async results() { return null },
      async purge() {},
    })
    const other = '122222222222@s.whatsapp.net'
    const env: WorkEnv = {
      DB: db, PI_JOBS: { getByName: makeStub }, WORK_PI_ALL_CHATS_ENABLED: 'true',
      AI: { async run() { throw new Error('unreachable') } },
      WORK_PI_LIVE_CANARY: `${now - 5_000}:${now + 60_000}:${fingerprint}`,
    }
    const trigger = () => item({ text, key: { fromMe: true } })
    await handlePiHandoff(env, envelope([
      item({ text, key: { fromMe: false } }),
      item({ text, key: { fromMe: true, remoteJid: other } }),
      item({ text: '@AI Different text', key: { fromMe: true } }),
    ], { receivedAt: now }))
    await handlePiHandoff(env, envelope([trigger()], { receivedAt: now, sessionId: 'different-session' }))
    await handlePiHandoff(env, envelope([trigger()], { receivedAt: now - 6_000 }))
    assert.equal(calls.length, 0)
    assert.equal(raw.prepare('SELECT count(*) AS rows FROM work_daily_usage').get()?.rows, 0)

    const triggers = [
      trigger(),
      item({ text, key: { fromMe: true, remoteJid: '199999999999@lid', remoteJidAlt: CHAT } }),
    ]
    const concurrent = await Promise.all(triggers.map(message =>
      handlePiHandoff(env, envelope([message], { receivedAt: now }))))
    assert.ok(concurrent.every(summary => summary.accepted))
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.text, 'Local canary trigger unique to this attempt')
    assert.equal(calls[0]?.canaryFingerprint, fingerprint)
    assert.equal(calls[0]?.scope.chatJid, CHAT)
    await handlePiHandoff(env, envelope([trigger(), ...triggers], { receivedAt: now }))
    assert.equal(calls.length, 1)
    assert.equal(raw.prepare('SELECT count(*) AS jobs FROM work_pi_jobs').get()?.jobs, 1)
    const usage = raw.prepare('SELECT pi_do_rows_est, d1_writes_est FROM work_daily_usage').get()!
    assert.deepEqual({ ...usage }, { pi_do_rows_est: 512, d1_writes_est: 32 })

    assert.equal(canDispatchPiLive(env.WORK_PI_LIVE_CANARY, fingerprint, now), true)
    assert.equal(canDispatchPiLive(env.WORK_PI_LIVE_CANARY, fingerprint, now + 60_000), false)
    assert.equal(canDispatchPiLive(env.WORK_PI_LIVE_CANARY, undefined, now), false)
    assert.equal(canDispatchPiLive('', fingerprint, now), false)
    assert.equal(canDispatchPiLive('malformed', fingerprint, now), false)
    env.WORK_PI_LIVE_CANARY = ''
    const echo = item({ text, key: { fromMe: true, id: '3EB0CA55A157' + 'B'.repeat(28) } })
    await handlePiHandoff(env, envelope([echo], { receivedAt: now }))
    assert.equal(calls.length, 1)

    const group = '120000000000@g.us'
    const groupFingerprint = await piCanaryFingerprint(SESSION, group, true, text)
    env.WORK_PI_ALL_CHATS_ENABLED = 'false'
    env.WORK_PI_JID_ALLOWLIST = group
    env.WORK_PI_LIVE_CANARY = `${now - 5_000}:${now + 60_000}:${groupFingerprint}`
    const ownerGroupItem = item({ text, key: { remoteJid: group, fromMe: true, participant: CHAT } })
    const incomingGroupItem = item({ text, key: { remoteJid: group, fromMe: false, participant: other } })
    await handlePiHandoff(env, envelope([incomingGroupItem, ownerGroupItem], { receivedAt: now }))
    assert.equal(calls.length, 2)
    assert.equal(calls[1]?.scope.chatJid, group)
    assert.equal(calls[1]?.canaryFingerprint, groupFingerprint)

    const alternateText = '@assist Local alternate identity test'
    const alternateFingerprint = await piCanaryFingerprint(SESSION, CHAT, true, alternateText)
    env.WORK_PI_JID_ALLOWLIST = CHAT
    env.WORK_PI_LIVE_CANARY = `${now - 5_000}:${now + 60_000}:${alternateFingerprint}`
    await handlePiHandoff(env, envelope([
      item({ text: alternateText, key: { fromMe: true, remoteJid: other, remoteJidAlt: CHAT } }),
      item({ text: alternateText, key: { fromMe: true, remoteJid: '199999999999@lid' } }),
    ], { receivedAt: now }))
    assert.equal(calls.length, 2)
    await handlePiHandoff(env, envelope([
      item({ text: alternateText, key: { fromMe: true, remoteJid: '199999999999@lid', remoteJidAlt: CHAT } }),
    ], { receivedAt: now }))
    assert.equal(calls.length, 3)
    assert.equal(calls[2]?.scope.chatJid, CHAT)

    const linked = '199999999999@lid'
    const linkedText = '@AI Linked canary identity'
    const phoneFingerprint = await piCanaryFingerprint(SESSION, CHAT, true, linkedText)
    const linkedFingerprint = await piCanaryFingerprint(SESSION, linked, true, linkedText)
    const window = `${now - 5_000}:${now + 60_000}`
    env.WORK_PI_ALL_CHATS_ENABLED = 'true'
    env.WORK_PI_JID_ALLOWLIST = ''
    env.WORK_PI_LIVE_CANARY = `${window}:${phoneFingerprint}`
    await handlePiHandoff(env, envelope([
      item({ text: linkedText, key: { fromMe: true, remoteJid: linked } }),
    ], { receivedAt: now }))
    assert.equal(calls.length, 3)
    env.WORK_PI_LIVE_CANARY = `${window}:${linkedFingerprint}`
    await handlePiHandoff(env, envelope([
      item({ text: linkedText, key: { fromMe: true, remoteJid: linked } }),
    ], { receivedAt: now }))
    assert.equal(calls.length, 4)
    assert.equal(calls[3]?.scope.chatJid, linked)
    env.WORK_PI_LIVE_CANARY = `${window}:${phoneFingerprint}`
    await handlePiHandoff(env, envelope([
      item({ text: linkedText, key: { fromMe: true, remoteJid: linked, remoteJidAlt: CHAT } }),
    ], { receivedAt: now }))
    assert.equal(calls.length, 5)
    assert.equal(calls[4]?.scope.chatJid, CHAT)
  } finally {
    raw.close()
  }
})
