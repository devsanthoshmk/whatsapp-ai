import type { BaileysEventMap, WASocket } from '@whiskeysockets/baileys'
import type { Store } from './store.js'

// Public event names from the pinned Baileys event map. Session events stay local.
export const eventNames = new Set<keyof BaileysEventMap>([
  'messages.upsert', 'messages.update', 'messages.delete', 'messages.reaction',
  'messages.media-update', 'message-receipt.update', 'message-capping.update',
  'messaging-history.set', 'messaging-history.status',
  'chats.upsert', 'chats.update', 'chats.delete', 'chats.lock',
  'contacts.upsert', 'contacts.update', 'lid-mapping.update', 'presence.update',
  'groups.upsert', 'groups.update', 'group-participants.update', 'group.join-request',
  'group.member-tag.update', 'blocklist.set', 'blocklist.update', 'call',
  'labels.edit', 'labels.association', 'newsletter.reaction', 'newsletter.view',
  'newsletter-participants.update', 'newsletter-settings.update', 'settings.update',
])

export function bindEvents(socket: WASocket, store: Store, subscribed: ReadonlySet<string>,
  fail: (reason: string) => void, liveOnly = false) {
  socket.ev.process(events => {
    try {
      const upsert = events['messages.upsert']
      if (upsert && (!liveOnly || upsert.type === 'notify')) {
        for (const message of upsert.messages) store.remember(message)
      }
      for (const message of events['messaging-history.set']?.messages ?? []) store.remember(message)
      for (const [event, data] of Object.entries(events)) {
        if (!subscribed.has(event)) continue
        if (event === 'messages.upsert') {
          if (!upsert) continue
          const { messages, type, requestId } = upsert
          if (liveOnly && type !== 'notify') continue
          for (const message of messages) store.enqueue(event, { messages: [message], type, requestId })
        } else if (event === 'messaging-history.set') {
          const history = events['messaging-history.set']
          if (!history) continue
          const { messages, contacts, chats, lidPnMappings, pastParticipants, ...sync } = history
          for (const [kind, records] of Object.entries({ messages, contacts, chats, lidPnMappings, pastParticipants })) {
            for (const record of records ?? []) store.enqueue(event, { ...sync, [kind]: [record] })
          }
          store.enqueue(event, sync)
        } else {
          store.enqueue(event, data)
        }
      }
    } catch (error) {
      fail('event persistence failed (' + (error instanceof Error ? error.name : 'unknown') + ')')
    }
  })
}

export const isEventName = (name: string): name is keyof BaileysEventMap =>
  eventNames.has(name as keyof BaileysEventMap)
