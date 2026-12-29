import type { BaileysEventMap, WASocket } from '@whiskeysockets/baileys'
import type { MetadataCache } from './metadata.js'
import type { Store } from './store.js'

// Keep the subscription catalog exhaustive against the pinned Baileys event map.
const names = [
  'connection.update', 'creds.update',
  'messages.upsert', 'messages.update', 'messages.delete', 'messages.reaction',
  'messages.media-update', 'message-receipt.update', 'message-capping.update',
  'messaging-history.set', 'messaging-history.status',
  'chats.upsert', 'chats.update', 'chats.delete', 'chats.lock',
  'contacts.upsert', 'contacts.update', 'lid-mapping.update', 'presence.update',
  'groups.upsert', 'groups.update', 'group-participants.update', 'group.join-request',
  'group.member-tag.update', 'blocklist.set', 'blocklist.update', 'call',
  'labels.edit', 'labels.association', 'newsletter.reaction', 'newsletter.view',
  'newsletter-participants.update', 'newsletter-settings.update', 'settings.update',
] as const satisfies readonly (keyof BaileysEventMap)[]
export type EventName = typeof names[number]
export const eventNames: ReadonlySet<EventName> = new Set(names)
type MissingEvents = Exclude<keyof BaileysEventMap, EventName>
export const isEventName = (name: string): name is EventName =>
  eventNames.has(name as EventName)

// The constraint makes a new upstream event a type-check failure.
type Exhaustive<T extends never> = T
export type EventCatalogCheck = Exhaustive<MissingEvents>

export function bindEvents(
  socket: WASocket,
  store: Store,
  subscribed: ReadonlySet<string>,
  publish: (event: string, data: unknown, fallbackData?: unknown) => void,
  fail: (reason: string) => void,
  liveOnly = false,
  isCurrent = () => true,
  metadata?: MetadataCache,
  sessionId?: () => string | undefined,
) {
  socket.ev.process(events => {
    if (!isCurrent()) return
    try {
      metadata?.applyEvents(events, sessionId?.())
      const upsert = events['messages.upsert']
      if (upsert && (!liveOnly || upsert.type === 'notify')) {
        for (const message of upsert.messages) store.remember(message)
      }
      for (const message of events['messaging-history.set']?.messages ?? []) store.remember(message)
      for (const [event, data] of Object.entries(events)) {
        if (!subscribed.has(event)) continue
        if (event === 'messages.upsert' && liveOnly && upsert?.type !== 'notify') continue
        if (event === 'creds.update') {
          publish(event, { updated: true })
        } else if (event === 'connection.update') {
          const update = events['connection.update']
          const disconnect = update?.lastDisconnect
          const error = disconnect?.error
          publish(event, {
            connection: update?.connection,
            isNewLogin: update?.isNewLogin,
            isOnline: update?.isOnline,
            receivedPendingNotifications: update?.receivedPendingNotifications,
            reachoutTimeLock: update?.reachoutTimeLock,
            lastDisconnect: disconnect && {
              date: disconnect.date,
              initiatedBy: disconnect.initiatedBy,
              statusCode: error && 'output' in error ? error.output.statusCode : undefined,
            },
          })
        } else if (event === 'messages.upsert' && upsert?.type === 'notify' && metadata) {
          const messages = upsert.messages.map(message => metadata.enrichMessage(message))
          const changed = messages.some((message, index) => message !== upsert.messages[index])
          publish(event, changed ? { ...upsert, messages } : upsert, changed ? upsert : undefined)
        } else {
          publish(event, data)
        }
      }
    } catch (error) {
      fail('event persistence failed (' + (error instanceof Error ? error.name : 'unknown') + ')')
    }
  })
}
