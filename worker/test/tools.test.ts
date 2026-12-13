import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import {
  MAX_GROUP_PARTICIPANTS, MAX_GROUP_SUBJECT_CHARS, createGroupCreator, parseGroupCreateInput,
} from '../src/tools.ts'
import type { ServiceFetcher } from '../src/types.ts'

const KEY = 'a'.repeat(64)
const PARTICIPANT = '111111111111@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

function fetcher(respond: (request: Request) => Response | Promise<Response>): ServiceFetcher & {
  requests: Request[]
} {
  const requests: Request[] = []
  return {
    requests,
    async fetch(input, init) {
      const request = new Request(input, init)
      requests.push(request)
      return respond(request)
    },
  }
}

test('parses exactly the bounded bridge groups.create input', () => {
  const parsed = parseGroupCreateInput({
    subject: 'Synthetic group',
    participants: [PARTICIPANT],
    memberShareGroupHistoryMode: 'all_member_share',
  })
  assert.deepEqual(parsed, {
    ok: true,
    value: {
      subject: 'Synthetic group',
      participants: [PARTICIPANT],
      memberShareGroupHistoryMode: 'all_member_share',
    },
  })
  assert.deepEqual(
    parseGroupCreateInput({ subject: 's', participants: [PARTICIPANT] }),
    { ok: true, value: { subject: 's', participants: [PARTICIPANT] } },
  )
})

test('rejects unknown keys, empty or oversized subjects and widened participant shapes', () => {
  const cases: unknown[] = [
    null,
    'not an object',
    {},
    { subject: '', participants: [PARTICIPANT] },
    { subject: 's', participants: [] },
    { subject: 's', participants: Array.from({ length: MAX_GROUP_PARTICIPANTS + 1 }, () => PARTICIPANT) },
    { subject: 's'.repeat(MAX_GROUP_SUBJECT_CHARS + 1), participants: [PARTICIPANT] },
    { subject: 's', participants: [PARTICIPANT, PARTICIPANT] },
    { subject: 's', participants: ['120363000000000001@g.us'] },
    { subject: 's', participants: ['status@broadcast'] },
    { subject: 's', participants: ['not-a-jid'] },
    { subject: 's', participants: [PARTICIPANT], memberShareGroupHistoryMode: 'owner' },
    { subject: 's', participants: [PARTICIPANT], extra: true },
    { subject: 's', participants: [PARTICIPANT], jid: '120363000000000001@g.us' },
  ]
  for (const value of cases) {
    assert.deepEqual(parseGroupCreateInput(value), { ok: false }, JSON.stringify(value))
  }
})

test('requires both the relay binding and a valid caller key', () => {
  assert.equal(createGroupCreator(undefined, KEY), null)
  assert.equal(createGroupCreator(fetcher(() => new Response('{}')), undefined), null)
  assert.equal(createGroupCreator(fetcher(() => new Response('{}')), 'not-a-key'), null)
})

test('posts one bounded groups.create through the private work route', async () => {
  const service = fetcher(() => new Response(JSON.stringify({
    result: { id: GROUP, subject: 'Synthetic group' },
  }), { status: 200 }))
  const creator = createGroupCreator(service, KEY)!
  const result = await creator.create({
    subject: 'Synthetic group',
    participants: ['111111111111@s.whatsapp.net'],
    memberShareGroupHistoryMode: 'admin_share',
  }, 'session-1', 'wa-work-group-0000001')

  assert.deepEqual(result, { kind: 'created', groupJid: GROUP })
  const request = service.requests[0]!
  assert.equal(new URL(request.url).pathname, '/work/v1/operations/groups.create')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.get('x-bridge-session-id'), 'session-1')
  assert.equal(request.headers.get('idempotency-key'), 'wa-work-group-0000001')
  assert.equal(request.headers.get('authorization'),
    'Bearer ' + createHmac('sha256', KEY).update('v1.caller').digest('hex'))
  assert.equal(request.headers.get('x-work-caller'),
    createHmac('sha256', KEY).update('v1.work').digest('hex'))
  assert.deepEqual(await request.json(), {
    subject: 'Synthetic group',
    participants: ['111111111111@s.whatsapp.net'],
    memberShareGroupHistoryMode: 'admin_share',
  })
})

test('a 200 without a group JID is an unconfirmed outcome, never created', async () => {
  for (const body of [
    '{"result":null}',
    '{"result":{"id":"120363000000000001@s.whatsapp.net"}}',
    '{"result":null,"resultOmitted":true}',
    'not json',
    '{}',
  ]) {
    const creator = createGroupCreator(
      fetcher(() => new Response(body, { status: 200 })), KEY,
    )!
    assert.deepEqual(
      await creator.create({ subject: 's', participants: [PARTICIPANT] }, 'session-1', 'key-0000000000001'),
      { kind: 'stopped', code: 'outcome_unknown' },
      body,
    )
  }
})

test('maps gate, transient and reconcile statuses like the reply path', async () => {
  const cases: {
    status: number
    body: string
    expected: { kind: string; code?: string }
  }[] = [
    { status: 503, body: '{"error":"whatsapp_unavailable"}', expected: { kind: 'retry', code: 'whatsapp_unavailable' } },
    { status: 429, body: '{}', expected: { kind: 'retry', code: 'whatsapp_unavailable' } },
    { status: 503, body: '{"error":"busy"}', expected: { kind: 'retry', code: 'whatsapp_unavailable' } },
    { status: 403, body: '{"error":"mutations_disabled"}', expected: { kind: 'gate_closed', code: 'mutations_disabled' } },
    { status: 403, body: '{"error":"operation_not_allowed"}', expected: { kind: 'stopped', code: 'operation_not_allowed' } },
    { status: 401, body: '{}', expected: { kind: 'stopped', code: 'relay_unauthorized' } },
    { status: 428, body: '{}', expected: { kind: 'stopped', code: 'session_required' } },
    { status: 409, body: '{"error":"session_changed"}', expected: { kind: 'stopped', code: 'session_changed' } },
    { status: 409, body: '{"error":"outcome_unknown"}', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 409, body: '{"error":"idempotency_conflict"}', expected: { kind: 'stopped', code: 'idempotency_conflict' } },
    { status: 409, body: '{}', expected: { kind: 'stopped', code: 'relay_conflict' } },
    { status: 400, body: '{"error":"invalid_input"}', expected: { kind: 'stopped', code: 'invalid_input' } },
    { status: 502, body: '', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 504, body: '', expected: { kind: 'stopped', code: 'outcome_unknown' } },
    { status: 500, body: '{"error":"internal"}', expected: { kind: 'stopped', code: 'relay_500' } },
  ]
  for (const { status, body, expected } of cases) {
    const creator = createGroupCreator(fetcher(() => new Response(body, { status })), KEY)!
    assert.deepEqual(
      await creator.create({ subject: 's', participants: [PARTICIPANT] }, 'session-1', 'key-0000000000001'),
      expected,
      String(status) + ' ' + body,
    )
  }
})

test('a network failure is retryable, never a crash', async () => {
  const creator = createGroupCreator(fetcher(() => {
    throw new Error('socket closed')
  }), KEY)!
  assert.deepEqual(
    await creator.create({ subject: 's', participants: [PARTICIPANT] }, 'session-1', 'key-0000000000001'),
    { kind: 'retry', code: 'relay_unreachable' },
  )
})
