import assert from 'node:assert/strict'
import test from 'node:test'
import { makeEventBuffer } from '@whiskeysockets/baileys'
import type { WAMessage, WASocket } from '@whiskeysockets/baileys'
import pino from 'pino'
import { bindEvents } from '../src/events.js'
import {
  MAX_METADATA_NAME_CHARS, cleanMetadataName, createMetadataCache,
} from '../src/metadata.js'
import type { EnrichedMessage } from '../src/metadata.js'
import { encode, openStore } from '../src/store.js'
import { createWebhook } from '../src/webhook.js'

const secret = Buffer.alloc(32, 7)

function textMessage(overrides: Partial<WAMessage> & { text?: string } = {}): WAMessage {
  const { text = '@ai hello', key, message, ...rest } = overrides
  return {
    key: {
      remoteJid: '1111111111@s.whatsapp.net',
      fromMe: false,
      id: 'MSG1',
      ...key,
    },
    message: message ?? { conversation: text },
    ...rest,
  }
}

test('caches trusted contact names only and ignores pushName, verifiedName and username fallbacks', () => {
  const cache = createMetadataCache()
  cache.applyEvents({
    'contacts.upsert': [
      { id: '1111111111:2@s.whatsapp.net', name: '  Alice   Saved\n', notify: 'Alice Push', verifiedName: 'Alice Biz' },
      { id: '2222222222@s.whatsapp.net', notify: 'Only Push', verifiedName: 'Only Biz' },
      { id: '3333333333@s.whatsapp.net', name: 'charlie_handle', username: 'charlie_handle' },
    ],
  }, 's1')

  const alice = cache.enrichMessage(textMessage({ pushName: 'Stranger Push' }))
  assert.equal(alice.senderContactName, 'Alice Saved')
  assert.equal(alice.chatTitle, 'Alice Saved')

  const pushOnly = cache.enrichMessage(textMessage({
    key: { remoteJid: '2222222222@s.whatsapp.net', fromMe: false, id: 'MSG2' },
    pushName: 'Only Push',
  }))
  assert.equal(pushOnly.senderContactName, undefined)
  assert.equal(pushOnly.chatTitle, undefined)

  const usernameFallback = cache.enrichMessage(textMessage({
    key: { remoteJid: '3333333333@s.whatsapp.net', fromMe: false, id: 'MSG3' },
  }))
  assert.equal(usernameFallback.senderContactName, undefined)
  assert.equal(usernameFallback.chatTitle, undefined)
})

test('preserves names on partial updates and clears on explicit empty or null updates', () => {
  const cache = createMetadataCache()
  cache.applyEvents({
    'lid-mapping.update': { lid: '999999999@lid', pn: '1111111111@s.whatsapp.net' },
    'contacts.upsert': [{ id: '1111111111@s.whatsapp.net', name: 'Alice' }],
    'groups.upsert': [{ id: '12345-6789@g.us', subject: 'Ops Group', owner: undefined, participants: [] }],
  }, 's1')

  cache.applyEvents({
    'contacts.update': [
      { id: '1111111111@s.whatsapp.net', imgUrl: 'changed', notify: 'New Push' },
    ],
    'groups.update': [
      { id: '12345-6789@g.us', announce: true },
    ],
  }, 's1')

  assert.equal(cache.getContactName(['999999999@lid']), 'Alice')
  assert.equal(cache.getGroupSubject('12345-6789@g.us'), 'Ops Group')

  cache.applyEvents({
    'contacts.update': [{ id: '999999999@lid', name: '' }],
    'groups.update': [{ id: '12345-6789@g.us', subject: undefined }],
  }, 's1')
  assert.equal(cache.getContactName(['1111111111@s.whatsapp.net', '999999999@lid']), undefined)
  assert.equal(cache.getGroupSubject('12345-6789@g.us'), 'Ops Group')

  cache.applyEvents({
    'groups.update': [{ id: '12345-6789@g.us', subject: '' }],
  }, 's1')
  assert.equal(cache.getGroupSubject('12345-6789@g.us'), undefined)
})

test('resolves DM and group trigger metadata across LID/PN aliases and ignores non-triggers and non-ordinary chats', () => {
  const cache = createMetadataCache()
  cache.applyEvents({
    'messaging-history.set': {
      chats: [
        { id: '12345-6789@g.us', name: 'Project Room' },
        { id: '4444444444@s.whatsapp.net', name: 'Untrusted History DM' },
      ],
      contacts: [
        { id: '4444444444@s.whatsapp.net', name: 'Untrusted History Contact' },
      ],
      messages: [],
      lidPnMappings: [{ lid: '888888888@lid', pn: '5555555555@s.whatsapp.net' }],
    },
    'contacts.upsert': [
      { id: '5555555555@s.whatsapp.net', name: 'Bob' },
    ],
  }, 's1')

  // History contacts/DM names must not be trusted.
  assert.equal(cache.getContactName(['4444444444@s.whatsapp.net']), undefined)

  // Group trigger with participant LID resolved via mapping.
  const groupIncoming = textMessage({
    key: {
      remoteJid: '12345-6789@g.us',
      fromMe: false,
      id: 'G1',
      participant: '888888888:1@lid',
    },
    message: { extendedTextMessage: { text: '@Assist summarize' } },
  })
  const enrichedGroup = cache.enrichMessage(groupIncoming)
  assert.equal(enrichedGroup.chatTitle, 'Project Room')
  assert.equal(enrichedGroup.senderContactName, 'Bob')
  // Never mutates the original WAMessage.
  assert.equal('senderContactName' in groupIncoming, false)
  assert.equal('chatTitle' in groupIncoming, false)

  // Outgoing DM and group keep chatTitle and never attribute peer as senderContactName.
  const outgoingDm = cache.enrichMessage(textMessage({
    key: { remoteJid: '888888888@lid', fromMe: true, id: 'D1' },
  }))
  assert.equal(outgoingDm.chatTitle, 'Bob')
  assert.equal(outgoingDm.senderContactName, undefined)

  const outgoingGroup = cache.enrichMessage(textMessage({
    key: { remoteJid: '12345-6789@g.us', fromMe: true, id: 'G2', participant: '5555555555@s.whatsapp.net' },
  }))
  assert.equal(outgoingGroup.chatTitle, 'Project Room')
  assert.equal(outgoingGroup.senderContactName, undefined)

  // Non-trigger message is returned unchanged with no metadata.
  const ordinary = textMessage({ text: 'just chatting' })
  assert.equal(cache.enrichMessage(ordinary), ordinary)

  // Mention after the 2000-char handoff truncation point is not enriched.
  const lateMention = textMessage({ text: 'a'.repeat(2000) + ' @ai hi' })
  assert.equal(cache.enrichMessage(lateMention), lateMention)

  // Non-ordinary chats are ignored.
  const broadcast = textMessage({ key: { remoteJid: 'status@broadcast', fromMe: false, id: 'B1' } })
  assert.equal(cache.enrichMessage(broadcast), broadcast)
})

test('cleans control characters, respects 120-code-unit cap without splitting surrogate pairs, and bounds LRU sizes', () => {
  assert.equal(cleanMetadataName('  \u0000A\n\tB\u007f  '), 'A B')
  assert.equal(cleanMetadataName('\n\t\u0000'), undefined)
  const withEmoji = 'x'.repeat(MAX_METADATA_NAME_CHARS - 1) + '😀y'
  const clipped = cleanMetadataName(withEmoji)
  assert.equal(clipped, 'x'.repeat(MAX_METADATA_NAME_CHARS - 1))

  const small = createMetadataCache({ contacts: 2, groups: 2, mappings: 2 })
  small.setContactName('1@s.whatsapp.net', 'One')
  small.setContactName('2@s.whatsapp.net', 'Two')
  assert.equal(small.getContactName(['1@s.whatsapp.net']), 'One')
  small.setContactName('3@s.whatsapp.net', 'Three')
  assert.equal(small.getContactName(['2@s.whatsapp.net']), undefined)
  assert.equal(small.getContactName(['1@s.whatsapp.net']), 'One')
  assert.equal(small.getContactName(['3@s.whatsapp.net']), 'Three')
  assert.deepEqual(small.sizes(), { contacts: 2, groups: 0, lidToPn: 0, pnToLid: 0 })

  small.setGroupSubject('1@g.us', 'G1')
  small.setGroupSubject('2@g.us', 'G2')
  small.setGroupSubject('3@g.us', 'G3')
  assert.equal(small.getGroupSubject('1@g.us'), undefined)
  assert.equal(small.getGroupSubject('3@g.us'), 'G3')

  small.recordLidMapping('1@lid', '1@s.whatsapp.net')
  small.recordLidMapping('2@lid', '2@s.whatsapp.net')
  small.recordLidMapping('3@lid', '3@s.whatsapp.net')
  assert.deepEqual(small.sizes(), { contacts: 2, groups: 2, lidToPn: 2, pnToLid: 2 })
})

test('bindEvents updates cache from unsubscribed events, isolates sessions, and skips stale sockets', t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  const ev = makeEventBuffer(pino({ level: 'silent' }))
  const socket = { ev } as unknown as WASocket
  const metadata = createMetadataCache()
  let sessionId: string | undefined = 'session-a'
  let current = true
  const delivered: { event: string; data: unknown }[] = []

  // Only messages.upsert is subscribed; contacts/groups still feed the local cache.
  bindEvents(
    socket,
    store,
    new Set(['messages.upsert']),
    (event, data) => delivered.push({ event, data }),
    reason => assert.fail(reason),
    true,
    () => current,
    metadata,
    () => sessionId,
  )

  ev.emit('contacts.upsert', [{ id: '1111111111@s.whatsapp.net', name: 'Alice' }])
  ev.emit('groups.upsert', [{ id: '12345-6789@g.us', subject: 'Team', owner: undefined, participants: [] }])
  assert.equal(delivered.length, 0)

  ev.emit('messages.upsert', {
    type: 'notify',
    messages: [textMessage({
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'M1', participant: '1111111111@s.whatsapp.net' },
      text: '@ai hi',
    }), textMessage({
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'M2', participant: '1111111111@s.whatsapp.net' },
      text: 'normal message',
    })],
  })
  assert.equal(delivered.length, 1)
  const firstBatch = delivered[0]!.data as { messages: EnrichedMessage[] }
  assert.equal(firstBatch.messages[0]?.senderContactName, 'Alice')
  assert.equal(firstBatch.messages[0]?.chatTitle, 'Team')
  assert.equal(firstBatch.messages[1]?.senderContactName, undefined)
  assert.equal(firstBatch.messages[1]?.chatTitle, undefined)

  // Rotating session clears cached metadata immediately.
  sessionId = 'session-b'
  ev.emit('messages.upsert', {
    type: 'notify',
    messages: [textMessage({
      key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'M3', participant: '1111111111@s.whatsapp.net' },
      text: '@ai after relink',
    })],
  })
  const secondBatch = delivered[1]!.data as { messages: EnrichedMessage[] }
  assert.equal(secondBatch.messages[0]?.senderContactName, undefined)
  assert.equal(secondBatch.messages[0]?.chatTitle, undefined)

  // Non-notify upserts never enrich.
  metadata.setContactName('1111111111@s.whatsapp.net', 'Alice B')
  ev.emit('messages.upsert', {
    type: 'append',
    messages: [textMessage({ key: { remoteJid: '1111111111@s.whatsapp.net', fromMe: false, id: 'M4' } })],
  })
  assert.equal(delivered.length, 2)

  // Stale socket events are dropped.
  current = false
  ev.emit('contacts.upsert', [{ id: '9999999999@s.whatsapp.net', name: 'Stale' }])
  assert.equal(metadata.getContactName(['9999999999@s.whatsapp.net']), undefined)
})

test('bindEvents keeps un-enriched notify upsert and supports chats.upsert group subject updates', t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  const ev = makeEventBuffer(pino({ level: 'silent' }))
  const socket = { ev } as unknown as WASocket
  const metadata = createMetadataCache()
  const delivered: { event: string; data: unknown }[] = []

  bindEvents(
    socket,
    store,
    new Set(['messages.upsert']),
    (event, data) => delivered.push({ event, data }),
    reason => assert.fail(reason),
    false,
    () => true,
    metadata,
    () => 's1',
  )

  ev.emit('chats.upsert', [
    { id: '12345-6789@g.us', name: 'Created Group' },
    { id: '1111111111@s.whatsapp.net', name: 'Ignored Chat DM' },
  ])
  assert.equal(metadata.getGroupSubject('12345-6789@g.us'), 'Created Group')
  assert.equal(metadata.getContactName(['1111111111@s.whatsapp.net']), undefined)

  const original = textMessage({ text: 'hello' })
  ev.emit('messages.upsert', { type: 'notify', messages: [original] })
  const batch = delivered[0]!.data as { messages: EnrichedMessage[] }
  assert.equal(batch.messages[0], original)
})

test('does not enrich unsupported media captions with trigger text', () => {
  const cache = createMetadataCache()
  cache.setContactName('1111111111@s.whatsapp.net', 'Alice')
  const imageWithCaption = textMessage({
    message: { imageMessage: { caption: '@ai describe this' } },
  })
  const blankConversation = textMessage({
    message: { conversation: '   ' },
  })
  assert.equal(cache.enrichMessage(imageWithCaption), imageWithCaption)
  assert.equal(cache.enrichMessage(blankConversation), blankConversation)
})

test('drops optional metadata via fallbackData instead of dropping a near-120 KiB webhook batch', async t => {
  const store = openStore(':memory:', secret)
  t.after(() => store.close())
  const ev = makeEventBuffer(pino({ level: 'silent' }))
  const socket = { ev } as unknown as WASocket
  const metadata = createMetadataCache()
  metadata.setContactName('1111111111@s.whatsapp.net', 'A'.repeat(120))
  metadata.setGroupSubject('12345-6789@g.us', 'G'.repeat(120))

  const sentBodies: string[] = []
  const publisher = createWebhook(new URL('http://127.0.0.1:8789/events'), '0'.repeat(64), async (_url, init) => {
    sentBodies.push(String(init?.body))
    return new Response(null, { status: 202 })
  })
  t.after(() => publisher.stop())

  // Leave enough room for the un-enriched envelope (<= 120 KiB), but not for both 120-char names.
  const baseMessage = textMessage({
    key: { remoteJid: '12345-6789@g.us', fromMe: false, id: 'NEAR1', participant: '1111111111@s.whatsapp.net' },
    text: '@ai hi',
  })
  const fillerBudget = 120 * 1024 - Buffer.byteLength(encode({
    version: 1,
    id: '00000000-0000-4000-8000-000000000000',
    event: 'messages.upsert',
    receivedAt: 1700000000000,
    sessionId: 'session-1',
    data: { type: 'notify', messages: [{ ...baseMessage, message: { conversation: '@ai ' } }] },
  })) - 100
  const nearLimit = textMessage({
    key: baseMessage.key,
    text: '@ai ' + 'x'.repeat(fillerBudget),
  })

  bindEvents(
    socket,
    store,
    new Set(['messages.upsert']),
    (event, data, fallbackData) => publisher.publish(event, data, 'session-1', fallbackData),
    reason => assert.fail(reason),
    true,
    () => true,
    metadata,
    () => 'session-1',
  )

  ev.emit('messages.upsert', { type: 'notify', messages: [nearLimit] })
  await publisher.stop()

  assert.deepEqual(publisher.status(), { inFlight: 0, accepted: 1, failed: 0, dropped: 0 })
  assert.equal(sentBodies.length, 1)
  assert.ok(Buffer.byteLength(sentBodies[0]!) <= 120 * 1024)
  const parsed = JSON.parse(sentBodies[0]!) as { data: { messages: EnrichedMessage[] } }
  assert.equal(parsed.data.messages[0]?.key.id, 'NEAR1')
  assert.equal('senderContactName' in parsed.data.messages[0]!, false)
  assert.equal('chatTitle' in parsed.data.messages[0]!, false)
})
