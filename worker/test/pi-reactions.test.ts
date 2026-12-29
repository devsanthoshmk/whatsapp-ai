import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { PiRunInput } from '../src/pi-contract.ts'
import { startReactions } from '../src/pi-reactions.ts'
import type { WorkEnv } from '../src/types.ts'
import { CHAT, SESSION, item, sqliteDb } from './support.ts'

function fixture() {
  const { db, raw } = sqliteDb()
  const calls: { key: object; text: string }[] = []
  const ids = new Set<string>()
  const env: WorkEnv = {
    DB: db, AI: { async run() { throw new Error() } },
    WORK_PI_ENABLED: 'true', REPLY_ENABLED: 'true', WORK_LOADING_REACTIONS_ENABLED: 'true',
    WORK_PI_ALL_CHATS_ENABLED: 'true', RELAY_CALLER_KEY: 'a'.repeat(64),
    RELAY: { async fetch(url, init) {
      assert.equal(url, 'https://relay/work/v1/operations/messages.react')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('x-bridge-session-id'), SESSION)
      ids.add(headers.get('idempotency-key')!)
      calls.push(JSON.parse(String(init?.body)))
      return Response.json({ result: null })
    } },
  }
  const input: PiRunInput = {
    jobId: 'a'.repeat(64), text: 'test', expiresAt: Date.now() + 60000,
    scope: { sessionId: SESSION, chatJid: CHAT, source: 'bridge', previewId: null },
    triggerKey: item({ key: { fromMe: true } }).key,
  }
  return { env, input, calls, ids, raw }
}

test('reverse moons repeat every 16 seconds, stop at 30 seconds and leave a single success', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { env, input, calls, ids } = fixture()
  const finish = startReactions(env, input)!
  for (let i = 0; i < 17; i++) {
    if (i < 15) await t.waitFor(() => assert.equal(calls.length, i + 1), { interval: 2 })
    t.mock.timers.tick(2000)
  }
  await finish.beforeReply(Infinity)
  await finish.finish({ state: 'replied' })
  t.mock.timers.tick(4000)
  assert.equal(calls.map(c => c.text).join(''), '🌑🌘🌗🌖🌕🌔🌓🌒🌑🌘🌗🌖🌕🌔🌓✨')
  assert.equal(ids.size, calls.length)
  assert.deepEqual(calls[0].key, { remoteJid: CHAT, id: input.triggerKey!.id, fromMe: true })
})

test('previews, mismatched targets, disabled replies and closed gates never react', () => {
  const { env, input } = fixture()
  assert.equal(startReactions(env, { ...input, scope: { ...input.scope, previewId: 'preview' } }), undefined)
  assert.equal(startReactions(env, { ...input, triggerKey: item({ key: { remoteJid: 'other' } }).key }), undefined)
  assert.equal(startReactions({ ...env, REPLY_ENABLED: 'false' }, input), undefined)
  assert.equal(startReactions({ ...env, WORK_LOADING_REACTIONS_ENABLED: undefined }, input), undefined)
})

test('final status waits for an in-flight moon and survives a failed reaction request', async () => {
  for (const [failureCode, emoji] of [['pi_model_timeout', '⏱️'], ['ai_failed', '🥀']]) {
    const { env, input, calls } = fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const relay = env.RELAY!
    env.RELAY = { async fetch(url, init) {
      const response = await relay.fetch(url, init)
      if (calls.length === 1) {
        entered.resolve()
        await release.promise
        throw new Error('unavailable')
      }
      return response
    } }
    const finish = startReactions(env, input)!
    await entered.promise
    const done = finish.finish({ state: 'failed', failureCode })
    await setImmediate()
    assert.equal(calls.length, 1)
    release.resolve()
    await done
    assert.deepEqual(calls.map(c => c.text), ['🌑', emoji])
  }
})

test('reactions continue past 32 daily attempts without spending the reply budget', async () => {
  const { env, input, calls, raw } = fixture()
  for (let i = 0; i < 17; i++) {
    await startReactions(env, { ...input, jobId: input.jobId + i })!.beforeReply(Infinity)
  }
  assert.equal(calls.length, 34)
  assert.equal(raw.prepare('SELECT pi_reactions FROM work_daily_usage').get()?.pi_reactions, 34)
  assert.equal(raw.prepare('SELECT pi_relay_bytes FROM work_daily_usage').get()?.pi_relay_bytes, 0)
})

test('group and linked-ID triggers keep their original participant and addressing keys', async () => {
  for (const key of [
    { remoteJid: '120000000000@g.us', participant: CHAT, participantAlt: '111111111111@lid' },
    { remoteJid: '111111111111@lid', remoteJidAlt: CHAT },
  ]) {
    const { env, input, calls } = fixture()
    const triggerKey = item({ key }).key
    const scope = { ...input.scope, chatJid: key.remoteJidAlt ?? key.remoteJid }
    await startReactions(env, { ...input, scope, triggerKey })!.beforeReply(Infinity)
    assert.deepEqual(calls[0].key, { ...key, id: triggerKey.id, fromMe: false })
  }
})

test('success waits for an in-flight moon and clears on uncertain reply delivery', async t => {
  const { env, input, calls } = fixture()
  const moon = Promise.withResolvers<void>()
  const fetch = env.RELAY!.fetch
  env.RELAY!.fetch = async (url, init) => {
    const response = await fetch(url, init)
    if (JSON.parse(String(init?.body)).text === '🌑') await moon.promise
    return response
  }
  const reactions = startReactions(env, input)!
  await t.waitFor(() => assert.equal(calls[0]?.text, '🌑'))
  const ready = reactions.beforeReply(Infinity)
  await setImmediate()
  assert.deepEqual(calls.map(call => call.text), ['🌑'])
  moon.resolve()
  await ready
  assert.deepEqual(calls.map(call => call.text), ['🌑', '✨'])
  await reactions.finish({ state: 'reconcile', failureCode: 'outcome_unknown' })
  assert.deepEqual(calls.map(call => call.text), ['🌑', '✨', ''])
})

test('a stalled success reaction only waits for the reaction timeout', async () => {
  const { env, input } = fixture()
  const fetch = env.RELAY!.fetch
  env.RELAY!.fetch = async (url, init) => {
    if (JSON.parse(String(init?.body)).text === '✨') return new Promise(() => {})
    return fetch(url, init)
  }
  const reactions = startReactions(env, input)!
  await reactions.beforeReply(Infinity)
  await reactions.finish({ state: 'replied' })
})
