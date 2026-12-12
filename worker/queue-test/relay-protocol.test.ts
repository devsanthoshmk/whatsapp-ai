import { createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  linkToken, normalizeSecret, relayOperations, relayRequestAllowed, safeEqual, validRelayStatus,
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
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.edit'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/messages.media-download'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/pairing'), false)
  assert.equal(relayRequestAllowed('DELETE', '/v1/pairing/one'), false)
  assert.equal(relayRequestAllowed('PUT', '/v1/subscriptions/messages.upsert'), false)
  assert.equal(relayRequestAllowed('GET', '/v1/operations/groups.list'), false)
  assert.equal(relayRequestAllowed('POST', '/v1/operations/unknown.operation'), false)
  assert.ok(relayOperations.size > 0)
})
