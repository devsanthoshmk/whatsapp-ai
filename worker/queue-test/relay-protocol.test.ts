import { createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  linkToken, normalizeSecret, publicOperationName, relayMutationOperations, relayOperations,
  relayRequestAllowed, safeEqual, validIdempotencyKey, validRelayStatus, workOperationName,
  workToken,
} from './relay-protocol.ts'

const secret = 'ab'.repeat(32)

test('relay token matches the bridge HMAC and normalizes quoted secrets', async () => {
  assert.equal(await linkToken(secret, 'hello'), createHmac('sha256', secret).update('v1.hello').digest('hex'))
  assert.equal(normalizeSecret('"' + secret + '"'), secret)
  assert.equal(normalizeSecret(secret), secret)
  assert.equal(normalizeSecret('not-hex'), undefined)
  assert.equal(normalizeSecret(undefined), undefined)
  assert.equal(safeEqual('abc', 'abc'), true)
  assert.equal(safeEqual('abc', 'abd'), false)
  assert.equal(safeEqual('abc', 'ab'), false)
})

test('the work token is purpose-separated and the idempotency key is strict', async () => {
  assert.equal(await workToken(secret), createHmac('sha256', secret).update('v1.work').digest('hex'))
  assert.notEqual(await workToken(secret), await linkToken(secret, 'caller'))
  assert.equal(validIdempotencyKey('wa-work-0000000000000001'), true)
  assert.equal(validIdempotencyKey('a'.repeat(16)), true)
  assert.equal(validIdempotencyKey('a'.repeat(15)), false)
  assert.equal(validIdempotencyKey('a'.repeat(129)), false)
  assert.equal(validIdempotencyKey('bad key with spaces!'), false)
  assert.equal(validIdempotencyKey(undefined), false)
})

test('relay status validation rejects informational and bodyless statuses', () => {
  assert.equal(validRelayStatus(200), true)
  assert.equal(validRelayStatus(404), true)
  assert.equal(validRelayStatus(502), true)
  assert.equal(validRelayStatus(100), false)
  assert.equal(validRelayStatus(199), false)
  assert.equal(validRelayStatus(204), false)
  assert.equal(validRelayStatus(205), false)
  assert.equal(validRelayStatus(304), false)
  assert.equal(validRelayStatus(600), false)
  assert.equal(validRelayStatus(200.5), false)
})

test('relay only accepts status and allowlisted read operations', () => {
  assert.equal(relayRequestAllowed('GET', '/v1/status'), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/account.privacy'), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.text'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.text', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.react'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.react', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.create'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.create', true), true)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.participants', true), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/groups.subject', true), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/messages.text', true), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/groups.create', true), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.edit'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.media-download'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/pairing'), false)
  assert.equal(relayRequestAllowed('DELETE', '/v1/pairing/one'), false)
  assert.equal(relayRequestAllowed('PUT', '/v1/subscriptions/messages.upsert'), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/groups.list'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/unknown.operation'), false)
  assert.ok(relayOperations.size > 0)
})

test('only the three reviewed mutations are allowlisted, and no wider operation is', () => {
  assert.deepEqual([...relayMutationOperations].sort(), ['groups.create', 'messages.react', 'messages.text'])
  assert.equal(relayOperations.has('groups.create'), true)
  assert.equal(relayOperations.has('messages.text'), true)
  assert.equal(relayOperations.has('groups.participants'), false)
  assert.equal(relayOperations.has('groups.subject'), false)
  assert.equal(relayOperations.has('groups.leave'), false)
  assert.equal(relayOperations.has('messages.edit'), false)
})

test('the public fetch can never route the mutation surface', () => {
  assert.equal(publicOperationName('/link/v1/operations/contacts.lookup'), 'contacts.lookup')
  assert.equal(publicOperationName('/work/v1/operations/messages.text'), null)
  assert.equal(publicOperationName('/link/v1/operations/groups.create'), 'groups.create')
  assert.equal(workOperationName('/work/v1/operations/groups.create'), 'groups.create')
  assert.equal(workOperationName('/work/v1/operations/messages.text'), 'messages.text')
  assert.equal(workOperationName('/link/v1/operations/messages.text'), null)
  assert.equal(workOperationName('/work/v1/operations/contacts.lookup'), 'contacts.lookup')
  assert.equal(workOperationName('/work/v1/operations/messages.edit'), 'messages.edit')
  assert.equal(publicOperationName('/work/other'), null)
})
