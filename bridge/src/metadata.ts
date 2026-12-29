import { jidNormalizedUser } from '@whiskeysockets/baileys'
import type { BaileysEventMap, Chat, ChatUpdate, Contact, GroupMetadata, WAMessage } from '@whiskeysockets/baileys'

export const MAX_METADATA_NAME_CHARS = 120
export const MAX_CONTACT_NAMES = 512
export const MAX_GROUP_SUBJECTS = 128
export const MAX_LID_MAPPINGS = 512
const MAX_TRIGGER_SCAN_CHARS = 2000

const ordinaryUserJidPattern = /^\d{1,24}(?::\d{1,5})?@(?:s\.whatsapp\.net|lid)$/
const ordinaryGroupJidPattern = /^\d{1,24}(?:-\d{1,24})?@g\.us$/
const possibleTriggerPattern = /@(?:ai|assist)/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lruCache<T>(max: number) {
  const entries = new Map<string, T>()
  return {
    get(key: string): T | undefined {
      if (!entries.has(key)) return undefined
      const value = entries.get(key) as T
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key: string, value: T): void {
      entries.delete(key)
      if (entries.size >= max) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      entries.set(key, value)
    },
    delete(key: string): boolean {
      return entries.delete(key)
    },
    clear(): void {
      entries.clear()
    },
    size(): number {
      return entries.size
    },
  }
}

export function cleanMetadataName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= MAX_METADATA_NAME_CHARS) return cleaned
  let end = MAX_METADATA_NAME_CHARS
  const last = cleaned.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  const clipped = cleaned.slice(0, end).trimEnd()
  return clipped || undefined
}

function normalizeUserJid(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ordinaryUserJidPattern.test(value)) return undefined
  return jidNormalizedUser(value)
}

function normalizeGroupJid(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ordinaryGroupJidPattern.test(value)) return undefined
  return jidNormalizedUser(value)
}

function messageTextForTrigger(message: unknown): string | null {
  if (!isRecord(message)) return null
  if (typeof message.conversation === 'string') {
    const trimmed = message.conversation.trim()
    if (trimmed) return trimmed.slice(0, MAX_TRIGGER_SCAN_CHARS)
  }
  const extended = message.extendedTextMessage
  if (isRecord(extended) && typeof extended.text === 'string') {
    const trimmed = extended.text.trim()
    if (trimmed) return trimmed.slice(0, MAX_TRIGGER_SCAN_CHARS)
  }
  return null
}

export function isPossibleTriggerMessage(message: WAMessage): boolean {
  const text = messageTextForTrigger(message.message)
  return text !== null && possibleTriggerPattern.test(text)
}

export interface MessageMetadata {
  senderContactName?: string
  chatTitle?: string
}

export type EnrichedMessage = WAMessage & MessageMetadata

export function createMetadataCache(limits = {
  contacts: MAX_CONTACT_NAMES,
  groups: MAX_GROUP_SUBJECTS,
  mappings: MAX_LID_MAPPINGS,
}) {
  const contactNames = lruCache<string>(limits.contacts)
  const groupSubjects = lruCache<string>(limits.groups)
  const lidToPn = lruCache<string>(limits.mappings)
  const pnToLid = lruCache<string>(limits.mappings)
  let hasSession = false
  let currentSession: string | undefined

  function clear() {
    contactNames.clear()
    groupSubjects.clear()
    lidToPn.clear()
    pnToLid.clear()
  }

  function syncSession(sessionId: string | undefined) {
    if (!hasSession) {
      hasSession = true
      currentSession = sessionId
      return
    }
    if (sessionId !== currentSession) {
      clear()
      currentSession = sessionId
    }
  }

  function recordLidMapping(rawLid: unknown, rawPn: unknown) {
    const lid = normalizeUserJid(rawLid)
    const pn = normalizeUserJid(rawPn)
    if (!lid || !lid.endsWith('@lid') || !pn || !pn.endsWith('@s.whatsapp.net')) return
    const previousPn = lidToPn.get(lid)
    if (previousPn && previousPn !== pn) pnToLid.delete(previousPn)
    const previousLid = pnToLid.get(pn)
    if (previousLid && previousLid !== lid) lidToPn.delete(previousLid)
    lidToPn.set(lid, pn)
    pnToLid.set(pn, lid)
  }

  function mappedAlias(jid: string): string | undefined {
    return jid.endsWith('@lid') ? lidToPn.get(jid) : pnToLid.get(jid)
  }

  function setContactName(rawJid: unknown, rawName: unknown, rawUsername?: unknown) {
    const jid = normalizeUserJid(rawJid)
    if (!jid || rawName === undefined) return
    if (rawName === null) {
      contactNames.delete(jid)
      const alias = mappedAlias(jid)
      if (alias) contactNames.delete(alias)
      return
    }
    if (typeof rawName !== 'string') return
    // Baileys 7.2.1 falls back to action.username in contacts.upsert when fullName/firstName are absent.
    if (typeof rawUsername === 'string' && rawUsername.trim() !== '' &&
      rawName.trim() === rawUsername.trim()) {
      return
    }
    const cleaned = cleanMetadataName(rawName)
    const alias = mappedAlias(jid)
    if (alias) contactNames.delete(alias)
    if (!cleaned) {
      contactNames.delete(jid)
      return
    }
    contactNames.set(jid, cleaned)
  }

  function setGroupSubject(rawJid: unknown, rawSubject: unknown) {
    const jid = normalizeGroupJid(rawJid)
    if (!jid || rawSubject === undefined) return
    if (rawSubject === null) {
      groupSubjects.delete(jid)
      return
    }
    const cleaned = cleanMetadataName(rawSubject)
    if (!cleaned) {
      groupSubjects.delete(jid)
      return
    }
    groupSubjects.set(jid, cleaned)
  }

  function recordContact(contact: Partial<Contact>) {
    recordLidMapping(contact.lid, contact.phoneNumber)
    if (typeof contact.id === 'string') {
      if (contact.id.endsWith('@lid')) recordLidMapping(contact.id, contact.phoneNumber)
      else if (contact.id.endsWith('@s.whatsapp.net')) recordLidMapping(contact.lid, contact.id)
    }
    if (Object.prototype.hasOwnProperty.call(contact, 'name')) {
      setContactName(contact.id, contact.name, contact.username)
    }
  }

  function recordGroup(group: Partial<GroupMetadata>) {
    if (Object.prototype.hasOwnProperty.call(group, 'subject')) {
      setGroupSubject(group.id, group.subject)
    }
  }

  function recordChat(chat: Partial<Chat> | ChatUpdate) {
    if (typeof chat.id === 'string' && ordinaryGroupJidPattern.test(chat.id) &&
      Object.prototype.hasOwnProperty.call(chat, 'name')) {
      setGroupSubject(chat.id, chat.name)
    }
  }

  function applyEvents(events: Partial<BaileysEventMap>, sessionId?: string) {
    syncSession(sessionId)
    const lidMapping = events['lid-mapping.update']
    if (lidMapping) recordLidMapping(lidMapping.lid, lidMapping.pn)
    const history = events['messaging-history.set']
    if (history) {
      for (const mapping of history.lidPnMappings ?? []) recordLidMapping(mapping.lid, mapping.pn)
      // Do not populate contact names from history.contacts because Baileys merges
      // conversation displayName and username into name without distinguishing them.
      for (const chat of history.chats ?? []) recordChat(chat)
    }
    for (const contact of events['contacts.upsert'] ?? []) recordContact(contact)
    for (const contact of events['contacts.update'] ?? []) recordContact(contact)
    for (const group of events['groups.upsert'] ?? []) recordGroup(group)
    for (const group of events['groups.update'] ?? []) recordGroup(group)
    for (const chat of events['chats.upsert'] ?? []) recordChat(chat)
    for (const chat of events['chats.update'] ?? []) recordChat(chat)
  }

  function getContactName(rawCandidates: readonly unknown[]): string | undefined {
    const directPn: string[] = []
    const directLid: string[] = []
    const mappedPn: string[] = []
    const mappedLid: string[] = []
    const seen = new Set<string>()
    const add = (list: string[], jid: string | undefined) => {
      if (!jid || seen.has(jid)) return
      seen.add(jid)
      list.push(jid)
    }
    for (const raw of rawCandidates) {
      const normalized = normalizeUserJid(raw)
      if (!normalized) continue
      if (normalized.endsWith('@s.whatsapp.net')) add(directPn, normalized)
      else add(directLid, normalized)
    }
    for (const jid of directLid) add(mappedPn, lidToPn.get(jid))
    for (const jid of directPn) add(mappedLid, pnToLid.get(jid))
    for (const jid of [...directPn, ...directLid, ...mappedPn, ...mappedLid]) {
      const found = contactNames.get(jid)
      if (found) return found
    }
    return undefined
  }

  function getGroupSubject(rawJid: unknown): string | undefined {
    const jid = normalizeGroupJid(rawJid)
    if (!jid) return undefined
    return groupSubjects.get(jid)
  }

  function enrichMessage(message: WAMessage): EnrichedMessage {
    if (!isPossibleTriggerMessage(message)) return message
    const key = message.key
    const remoteJid = key?.remoteJid
    let senderContactName: string | undefined
    let chatTitle: string | undefined
    if (normalizeGroupJid(remoteJid)) {
      chatTitle = getGroupSubject(remoteJid)
      if (key.fromMe !== true) {
        senderContactName = getContactName([key.participant, key.participantAlt])
      }
    } else if (normalizeUserJid(remoteJid)) {
      const peerName = getContactName([key.remoteJid, key.remoteJidAlt])
      chatTitle = peerName
      if (key.fromMe !== true) senderContactName = peerName
    } else {
      return message
    }
    if (!senderContactName && !chatTitle) return message
    return {
      ...message,
      ...(senderContactName ? { senderContactName } : {}),
      ...(chatTitle ? { chatTitle } : {}),
    }
  }

  return {
    clear,
    syncSession,
    setContactName,
    setGroupSubject,
    recordLidMapping,
    applyEvents,
    getContactName,
    getGroupSubject,
    enrichMessage,
    sizes: () => ({
      contacts: contactNames.size(),
      groups: groupSubjects.size(),
      lidToPn: lidToPn.size(),
      pnToLid: pnToLid.size(),
    }),
  }
}

export type MetadataCache = ReturnType<typeof createMetadataCache>
