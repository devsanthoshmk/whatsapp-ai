import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_MODEL, HARD_AI_NEURONS_PER_DAY, HARD_D1_WRITES_PER_DAY, HARD_GROUP_TOOLS_PER_DAY,
  HARD_JOBS_PER_DAY, isOrdinaryPiChat, parseAllowlist, piChatAllowed, readConfig, utcDay,
} from '../src/config.ts'

test('defaults are closed and match the documented free-tier budgets', () => {
  const config = readConfig({})
  assert.equal(config.model, DEFAULT_MODEL)
  assert.equal(config.aiNeuronsPerDay, 9_000)
  assert.equal(config.d1WritesPerDay, 90_000)
  assert.equal(config.jobsPerDay, 2_000)
  assert.equal(config.groupToolsPerDay, 50)
  assert.equal(config.replyEnabled, false)
  assert.equal(config.groupToolEnabled, false)
  assert.equal(config.jidAllowlist.size, 0)
  assert.equal(HARD_AI_NEURONS_PER_DAY, 9_000)
  assert.equal(HARD_D1_WRITES_PER_DAY, 90_000)
  assert.equal(HARD_JOBS_PER_DAY, 2_000)
  assert.equal(HARD_GROUP_TOOLS_PER_DAY, 50)
})

test('a configured ceiling can only lower a hard cap, never raise it', () => {
  const lowered = readConfig({
    MAX_AI_NEURONS_PER_DAY: '25',
    MAX_D1_WRITES_PER_DAY: '15',
    MAX_JOBS_PER_DAY: '3',
    MAX_GROUP_TOOLS_PER_DAY: '2',
  })
  assert.equal(lowered.aiNeuronsPerDay, 25)
  assert.equal(lowered.d1WritesPerDay, 15)
  assert.equal(lowered.jobsPerDay, 3)
  assert.equal(lowered.groupToolsPerDay, 2)

  const raised = readConfig({
    MAX_AI_NEURONS_PER_DAY: '999999',
    MAX_D1_WRITES_PER_DAY: '999999',
    MAX_JOBS_PER_DAY: '999999',
    MAX_GROUP_TOOLS_PER_DAY: '999999',
  })
  assert.equal(raised.aiNeuronsPerDay, HARD_AI_NEURONS_PER_DAY)
  assert.equal(raised.d1WritesPerDay, HARD_D1_WRITES_PER_DAY)
  assert.equal(raised.jobsPerDay, HARD_JOBS_PER_DAY)
  assert.equal(raised.groupToolsPerDay, HARD_GROUP_TOOLS_PER_DAY)
})

test('invalid caps fail closed to zero and reply values default off', () => {
  const config = readConfig({
    MAX_AI_NEURONS_PER_DAY: '-5',
    MAX_D1_WRITES_PER_DAY: 'lots',
    MAX_JOBS_PER_DAY: '3.5',
    MAX_GROUP_TOOLS_PER_DAY: 'many',
    REPLY_ENABLED: 'TRUE',
    AI_MODEL: '   ',
  })
  assert.equal(config.aiNeuronsPerDay, 0)
  assert.equal(config.d1WritesPerDay, 0)
  assert.equal(config.jobsPerDay, 0)
  assert.equal(config.groupToolsPerDay, 0)
  assert.equal(config.replyEnabled, false)
  assert.equal(config.model, DEFAULT_MODEL)
})

test('only the exact lowercase true enables replies', () => {
  assert.equal(readConfig({ REPLY_ENABLED: 'true' }).replyEnabled, true)
  assert.equal(readConfig({ REPLY_ENABLED: '1' }).replyEnabled, false)
  assert.equal(readConfig({ REPLY_ENABLED: 'yes' }).replyEnabled, false)
})

test('the group tool is independently gated and off by default', () => {
  assert.equal(readConfig({ GROUP_TOOL_ENABLED: 'true' }).groupToolEnabled, true)
  assert.equal(readConfig({ GROUP_TOOL_ENABLED: 'TRUE' }).groupToolEnabled, false)
  assert.equal(readConfig({ GROUP_TOOL_ENABLED: '1' }).groupToolEnabled, false)
  assert.equal(readConfig({ REPLY_ENABLED: 'true' }).groupToolEnabled, false)
  assert.equal(readConfig({ GROUP_TOOL_ENABLED: 'true' }).replyEnabled, false)
})

test('the allowlist is exact, bounded and excludes non-DM chats', () => {
  const allowed = parseAllowlist(
    ' 111111111111@s.whatsapp.net , 222222222222@g.us , status@broadcast , ' +
    '333333333333@broadcast, , 444444444444@s.whatsapp.net',
  )
  assert.deepEqual([...allowed], [
    '111111111111@s.whatsapp.net',
    '222222222222@g.us',
    '444444444444@s.whatsapp.net',
  ])
  assert.equal(parseAllowlist(undefined).size, 0)
  assert.equal(parseAllowlist('').size, 0)
  assert.equal(parseAllowlist('*').size, 0)
  assert.equal(parseAllowlist('123@S.WHATSAPP.NET').size, 0)
  assert.equal(parseAllowlist('a'.repeat(129) + '@s.whatsapp.net').size, 0)
  assert.equal(parseAllowlist(
    Array.from({ length: 30 }, (_, index) => `${index}@s.whatsapp.net`).join(','),
  ).size, 20)
})

test('all-chats mode accepts only ordinary DM, group and linked-ID chats', () => {
  for (const jid of [
    '111111111111@s.whatsapp.net', '111111111111:12@s.whatsapp.net',
    '120000000000@g.us', '120000000000-123456@g.us',
    '199999999999@lid', '199999999999:12@lid',
  ]) assert.equal(isOrdinaryPiChat(jid), true, jid)
  for (const jid of [
    '', 'status@broadcast', '123@broadcast', '123@newsletter', '123@hosted', '123@hosted.lid',
    'invalid@lid', '@g.us', '123@lid@s.whatsapp.net', '1'.repeat(25) + '@s.whatsapp.net',
    '1234567890123456789012345@lid', '123456789012345678901234:123456@lid',
  ]) assert.equal(isOrdinaryPiChat(jid), false, jid)

  const exact = new Set(['111111111111@s.whatsapp.net'])
  const other = '222222222222@s.whatsapp.net'
  assert.equal(piChatAllowed('111111111111@s.whatsapp.net', exact, undefined), true)
  assert.equal(piChatAllowed(other, exact, undefined), false)
  assert.equal(piChatAllowed(other, exact, 'false'), false)
  for (const value of ['true', 'TRUE', '1', 'yes', ' true ', '']) {
    assert.equal(piChatAllowed(other, exact, value), value === 'true', value)
  }
  assert.equal(piChatAllowed('199999999999@lid', exact, 'true'), true)
  assert.equal(piChatAllowed('status@broadcast', exact, 'true'), false)
  assert.equal(piChatAllowed('123@hosted', exact, 'true'), false)
})

test('utcDay is the UTC calendar day', () => {
  assert.equal(utcDay(Date.parse('2026-12-13T00:00:00Z')), '2026-12-13')
  assert.equal(utcDay(Date.parse('2026-12-13T23:59:59.999Z')), '2026-12-13')
  assert.equal(utcDay(Date.parse('2026-12-14T00:00:00Z')), '2026-12-14')
})
