import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handlePiHandoff, legacyAfterPi, parsePiTrigger } from '../src/pi-admission.ts'
import type { PiRunInput } from '../src/pi-contract.ts'
import { effectKeyFor } from '../src/run.ts'
import type { WorkEnv } from '../src/types.ts'
import { CHAT, SESSION, envelope, item, sqliteDb } from './support.ts'

const echoId = '3EB0CA55A157' + 'A'.repeat(28)

test('a legacy duplicate is skipped without charging Pi admission resources', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.now()
    const message = item({ text: '@AI Already admitted legacy message' })
    const effectKey = await effectKeyFor(SESSION, message.key)
    const day = new Date(now).toISOString().slice(0, 10)
    raw.prepare(`
      INSERT INTO work_jobs (
        id, envelope_id, session_id, effect_key, message_id, chat_jid, state,
        reply_idempotency_key, day_utc, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?)
    `).run(
      'legacy-job', 'legacy-envelope', SESSION, effectKey, message.key.id, CHAT,
      'wa-work-legacy-job', day, now, now,
    )
    let runs = 0
    const env: WorkEnv = {
      DB: db,
      AI: { async run() { throw new Error('unexpected AI call') } },
      WORK_PI_JID_ALLOWLIST: CHAT,
      PI_JOBS: {
        getByName() {
          return {
            async run() {
              runs++
              return { state: 'replied' as const }
            },
            async results() { return null },
            async purge() {},
          }
        },
      },
    }
    const summary = await handlePiHandoff(
      env, envelope([message], { receivedAt: now }),
    )
    assert.deepEqual(summary, {
      accepted: true, created: 0, duplicates: 0, skipped: 1, states: [],
    })
    assert.equal(runs, 0)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_jobs').get()?.total, 0)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_daily_usage').get()?.total, 0)
  } finally {
    raw.close()
  }
})

test('Pi triggers are standalone, case-insensitive Unicode tokens', () => {
  for (const [input, expected] of [
    ['@AI: hello', 'hello'],
    ['(@assist) help', 'help'],
    ['Hey @ai, what time is it?', 'Hey what time is it?'],
    ['@AI\nSummarize this', 'Summarize this'],
    ['@Ai — first\n  second; @ASSIST', '— first\nsecond'],
    ['@ai: @assist- hello', 'hello'],
    ['@AI. What is the weather?', 'What is the weather?'],
    ['Hey @assist. Summarize this', 'Hey Summarize this'],
    ['Hey @AI, call me. @assist.', 'Hey call me.'],
    ['What is 2+2? @AI', 'What is 2+2?'],
  ]) assert.equal(parsePiTrigger(input!), expected)
  for (const input of ['@AI', '@assist!', '  @ai :  ', 'hello', 'foo@ai.com', '@air help',
    '@assistant help', '@assistance help', 'é@AI hello', '@assist９ help', 'x_@ai help',
    '@ai.com', '@assist._fixture', '@AI —', '@assist … 「」']) {
    assert.equal(parsePiTrigger(input), null, input)
  }
})

test('live admission ignores ordinary text and echoes, and accepts exact group and LID aliases', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.now()
    const runs: PiRunInput[] = []
    const group = '120000000000@g.us'
    const lid = '199999999999@lid'
    const env: WorkEnv = {
      DB: db, AI: { async run() { throw new Error('unexpected AI call') } },
      WORK_PI_JID_ALLOWLIST: CHAT + ',' + group,
      WORK_PI_HISTORY_ENABLED: 'true', WORK_PI_HISTORY_JID_ALLOWLIST: CHAT + ',' + group,
      WORK_PI_CONVERSATION_ENABLED: 'true',
      PI_JOBS: { getByName: () => ({
        async run(input) { runs.push(input); return { state: 'ready' } },
        async results() { return null },
        async purge() {},
      }) },
    }
    const ignored = await handlePiHandoff(env, envelope([
      item({ text: 'Hello' }), item({ text: '@assist!' }),
      item({ text: '@ai echo', key: { fromMe: true, id: echoId } }),
      item({ text: '@ai unknown', key: { remoteJid: lid, remoteJidAlt: '133333333333@s.whatsapp.net' } }),
      item({ text: '@ai not a linked ID', key: { remoteJid: '133333333333@s.whatsapp.net', remoteJidAlt: CHAT } }),
    ], { receivedAt: now }))
    assert.equal(ignored.created, 0)
    assert.ok('skipped' in ignored)
    assert.equal(ignored.skipped, 5)
    assert.equal(runs.length, 0)
    for (const table of ['work_pi_jobs', 'work_pi_history', 'work_pi_conversations', 'work_daily_usage']) {
      assert.equal(raw.prepare('SELECT count(*) AS total FROM ' + table).get()?.total, 0)
    }
    const messages = [
      item({ text: 'Hi @assist, group member here', key: { remoteJid: group, participant: '111111111111@s.whatsapp.net' } }),
      item({ text: '@Ai: linked ID', key: { remoteJid: lid, remoteJidAlt: CHAT } }),
    ]
    assert.equal((await handlePiHandoff(env, envelope(messages, { receivedAt: now }))).created, 2)
    const replay = await handlePiHandoff(env, envelope(messages, { receivedAt: now }))
    assert.ok('duplicates' in replay)
    assert.equal(replay.duplicates, 2)
    assert.deepEqual(runs.map(run => [run.scope.chatJid, run.text]).sort(),
      [[group, 'Hi group member here'], [CHAT, 'linked ID']].sort())
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_history').get()?.total, 2)

    const scope = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([SESSION, CHAT])))
    raw.prepare('INSERT INTO work_pi_previews (id, scope_hash, starts_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('fixture-preview', Buffer.from(scope).toString('hex'), now - 1, now + 60_000)
    const aliasEnvelope = envelope([
      item({ text: 'Ordinary preview traffic', key: { remoteJid: lid, remoteJidAlt: CHAT } }),
    ], { receivedAt: now })
    assert.equal(await legacyAfterPi(env, aliasEnvelope), null)
    assert.equal(await legacyAfterPi(env, { ...aliasEnvelope, receivedAt: now + 60_000 }) !== null, true)
  } finally {
    raw.close()
  }
})

test('all-chats admits ordinary live chats and captures scoped history only on opt-in', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.now()
    const runs: PiRunInput[] = []
    const group = '120000000000-123456@g.us'
    const lid = '199999999999@lid'
    const other = '133333333333@s.whatsapp.net'
    const env: WorkEnv = {
      DB: db, AI: { async run() { throw new Error('unexpected AI call') } },
      WORK_PI_HISTORY_ENABLED: 'true', WORK_PI_CONVERSATION_ENABLED: 'true',
      PI_JOBS: { getByName: () => ({
        async run(input) { runs.push(input); return { state: 'ready' } },
        async results() { return null },
        async purge() {},
      }) },
    }
    const deliver = (...messages: Parameters<typeof envelope>[0]) =>
      handlePiHandoff(env, envelope(messages, { receivedAt: now }))
    const dm = item({ text: '@AI Hello there', key: { remoteJid: other } })
    assert.equal((await deliver(dm)).created, 0)
    env.WORK_PI_ALL_CHATS_ENABLED = 'false'
    assert.equal((await deliver(dm)).created, 0)

    env.WORK_PI_ALL_CHATS_ENABLED = 'true'
    assert.equal((await deliver(
      item({ text: 'Ordinary message' }),
      item({ text: '@AI!' }),
      item({ text: '@AI Echo', key: { fromMe: true, id: echoId } }),
    )).created, 0)
    env.WORK_PI_JID_ALLOWLIST = CHAT
    for (const remoteJid of ['status@broadcast', '123@broadcast', '123@newsletter',
      '123@hosted', 'invalid@lid', 'status@broadcast@s.whatsapp.net', '@g.us']) {
      assert.equal((await deliver(item({
        text: '@AI Unsupported', key: { remoteJid, remoteJidAlt: CHAT },
      }))).created, 0)
    }
    assert.equal(runs.length, 0)
    for (const table of ['work_pi_jobs', 'work_pi_history', 'work_pi_conversations', 'work_daily_usage']) {
      assert.equal(raw.prepare('SELECT count(*) AS total FROM ' + table).get()?.total, 0)
    }

    env.WORK_PI_JID_ALLOWLIST = ''
    assert.equal((await deliver(
      dm,
      item({ text: '@AI Group question', key: { remoteJid: group, participant: CHAT } }),
      item({ text: '@AI Linked ID', key: { remoteJid: lid } }),
      item({ text: '@AI Phone alias', key: { remoteJid: lid, remoteJidAlt: CHAT } }),
    )).created, 4)
    assert.deepEqual(runs.map(run => run.scope.chatJid).sort(), [other, group, lid, CHAT].sort())
    assert.equal(raw.prepare('SELECT count(DISTINCT scope_hash) AS total FROM work_pi_history').get()?.total, 4)
    assert.ok(runs.every(run => run.history && run.history.scopeHash === run.conversation?.scopeHash))

    const own = [CHAT, other, group].map(remoteJid =>
      item({ text: '@Ai Hello', key: { remoteJid, fromMe: true } }))
    assert.equal((await deliver(...own)).created, 3)
    assert.deepEqual(runs.slice(-3).map(run => run.scope.chatJid).sort(), [CHAT, other, group].sort())
    assert.equal((await deliver(...own)).created, 0)
    assert.equal((await deliver(item({ text: '@AI Hello', key: { id: echoId, fromMe: false } }))).created, 1)

    const scope = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([SESSION, CHAT])))
    raw.prepare('INSERT INTO work_pi_previews (id, scope_hash, starts_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('fixture-preview', Buffer.from(scope).toString('hex'), now - 1, now + 60_000)
    const alias = item({ text: '@AI Preview alias', key: { fromMe: true, remoteJid: lid, remoteJidAlt: CHAT } })
    assert.equal(await legacyAfterPi(env, envelope([alias], { receivedAt: now })), null)
    assert.equal((await deliver(alias)).created, 1)
    assert.equal(runs.at(-1)?.scope.previewId, 'fixture-preview')
    assert.equal(runs.at(-1)?.history, undefined)

    env.WORK_PI_ALL_CHATS_ENABLED = 'false'
    env.WORK_PI_JID_ALLOWLIST = other
    assert.equal((await deliver(item({ text: '@AI Exact only', key: { remoteJid: other } }))).created, 1)
    assert.equal(runs.at(-1)?.history, undefined)
    // A rollback with the live allowlist cleared still suppresses a retained preview alias.
    assert.equal(await legacyAfterPi(env, envelope([
      item({ text: '@AI Rollback alias', key: { remoteJid: lid, remoteJidAlt: CHAT } }),
    ], { receivedAt: now })), null)
  } finally {
    raw.close()
  }
})

test('all-chats mode captures no history while WORK_PI_HISTORY_ENABLED is off', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.now()
    const runs: PiRunInput[] = []
    const env: WorkEnv = {
      DB: db, AI: { async run() { throw new Error('unexpected AI call') } },
      WORK_PI_ALL_CHATS_ENABLED: 'true',
      PI_JOBS: { getByName: () => ({
        async run(input) { runs.push(input); return { state: 'ready' } },
        async results() { return null },
        async purge() {},
      }) },
    }
    const deliver = (text: string) => handlePiHandoff(
      env, envelope([item({ text: '@AI ' + text })], { receivedAt: now }),
    )
    assert.equal((await deliver('History off')).created, 1)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_history').get()?.total, 0)
    env.WORK_PI_HISTORY_ENABLED = 'true'
    assert.equal((await deliver('History on')).created, 1)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_history').get()?.total, 1)
    assert.equal(runs.length, 2)
    assert.equal(runs[0]?.history, undefined)
    assert.ok(runs[1]?.history)
  } finally {
    raw.close()
  }
})
