import { Readable } from 'node:stream'
import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WAMessageKey, WASocket } from '@whiskeysockets/baileys'
import type { Store } from './store.js'
import { z } from 'zod'

const text = z.string().min(1).max(4096)
const short = z.string().min(1).max(256)
const user = z.string().regex(/^\d{1,24}(:\d{1,5})?@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/)
const group = z.string().regex(/^\d{1,24}(-\d{1,24})?@g\.us$/)
const chat = z.union([user, group])
const channel = z.string().regex(/^\d{1,24}@newsletter$/)
const jid = z.union([chat, channel, z.literal('status@broadcast')])
const people = z.array(user).min(1).max(32)
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const key = z.strictObject({
  remoteJid: jid, id: messageId, fromMe: z.boolean(), participant: user.optional(),
  remoteJidAlt: chat.optional(), participantAlt: user.optional(),
  remoteJidUsername: short.optional(), participantUsername: short.optional(),
  server_id: messageId.optional(), addressingMode: z.enum(['pn', 'lid']).optional(),
  isViewOnce: z.boolean().optional(),
})
const sentKey = key.refine(value => value.fromMe)
const timestamp = z.number().int().nonnegative()
const flag = z.boolean()
const choice = z.enum
const scope = choice(['all', 'contacts', 'contact_blacklist', 'none'])
const invite = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const media = z.string().max(349528).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value =>
  value.length % 4 === 0 && Buffer.from(value, 'base64').length <= 262144)
const file = (value: string) => ({ stream: Readable.from([Buffer.from(value, 'base64')]) })
const expiry = z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(7776000)])

type Runner<F extends z.ZodRawShape> = (
  socket: WASocket, input: z.output<z.ZodObject<F>>, store: Store,
) => unknown

function custom<F extends z.ZodRawShape>(fields: F, run: Runner<F>, mutation = true) {
  const schema = z.strictObject(fields)
  return {
    schema,
    mutation,
    prepare(payload: unknown) {
      const parsed = schema.safeParse(payload)
      if (!parsed.success) return undefined
      return {
        value: parsed.data,
        run: (socket: WASocket, store: Store) => run(socket, parsed.data, store),
      }
    },
  }
}

const read = <F extends z.ZodRawShape>(fields: F, run: Runner<F>) => custom(fields, run, false)
const change = custom

function send<F extends z.ZodRawShape>(
  fields: F,
  content: (input: z.output<z.ZodObject<F>>) => AnyMessageContent,
) {
  return custom({ jid, ...fields }, async (socket, input, store) => {
    // Zod cannot simplify the generic intersection, although these fields are fixed by this schema.
    const data = input as z.output<z.ZodObject<F>> & {
      jid: string; quote?: z.output<typeof key>; audience?: string[]
    }
    const quoted = data.quote && await storedMessage(store, data.quote)
    const options: MiscMessageGenerationOptions = {
      ...(quoted ? { quoted } : {}),
      ...(data.jid === 'status@broadcast' ? { statusJidList: data.audience } : {}),
    }
    const message = await socket.sendMessage(data.jid, content(data), options)
    if (!message?.key) throw new Error('Missing WhatsApp message key')
    return message
  })
}

export class MessageNotCachedError extends Error {}

async function storedMessage(store: Store, key: WAMessageKey): Promise<WAMessage> {
  const message = await store.getMessage(key)
  if (!message) throw new MessageNotCachedError('Message is no longer in the protocol cache')
  return { key, message }
}

export const operations = {
  'messages.text': send({ text, mentions: people.optional(), audience: people.optional(), quote: key.optional() },
    ({ text, mentions }) => ({ text, mentions })),
  'messages.location': send({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) },
    ({ latitude, longitude }) => ({ location: { degreesLatitude: latitude, degreesLongitude: longitude } })),
  'messages.poll': send({ name: short, values: z.array(short).min(2).max(12), selectableCount: z.number().int().min(1).max(12) },
    ({ name, values, selectableCount }) => ({ poll: { name, values, selectableCount } })),
  'messages.media': send({
    kind: choice(['image', 'video', 'audio', 'document', 'sticker']), base64: media,
    mimeType: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/).max(100),
    caption: text.optional(), fileName: short.optional(),
  }, ({ kind, base64, mimeType: mimetype, caption, fileName }) => {
    const upload = file(base64)
    switch (kind) {
      case 'image': return { image: upload, mimetype, caption }
      case 'video': return { video: upload, mimetype, caption }
      case 'audio': return { audio: upload, mimetype }
      case 'document': return { document: upload, mimetype, caption, fileName }
      case 'sticker': return { sticker: upload, mimetype }
    }
  }),
  'messages.edit': custom({ key: sentKey, text }, (socket, input) =>
    socket.sendMessage(input.key.remoteJid, { text: input.text, edit: input.key })),
  'messages.delete': custom({ key }, (socket, { key }) =>
    socket.sendMessage(key.remoteJid, { delete: key })),
  'messages.react': custom({ key, text: z.string().max(32) }, (socket, { key, text }) =>
    socket.sendMessage(key.remoteJid, { react: { text, key } })),
  'messages.pin': custom({ key, pin: flag, duration: z.union([z.literal(86400), z.literal(604800), z.literal(2592000)]) },
    (socket, { key, pin, duration }) =>
    socket.sendMessage(key.remoteJid, { pin: key, type: pin ? 1 : 0, time: duration })),
  'messages.read': change({ keys: z.array(key).min(1).max(32) }, (socket, { keys }) => socket.readMessages(keys)),
  'messages.forward': custom({ jid: chat, key }, async (socket, input, store) =>
    socket.sendMessage(input.jid, { forward: await storedMessage(store, input.key) })),
  'messages.media-refresh': custom({ key }, async (socket, { key }, store) => {
    const refreshed = await socket.updateMediaMessage(await storedMessage(store, key))
    store.remember(refreshed)
    return { descriptor: refreshed.message }
  }),
  'messages.history': change({ count: z.number().int().min(1).max(25), oldestKey: key, oldestTimestamp: timestamp },
    (socket, { count, oldestKey, oldestTimestamp }) => socket.fetchMessageHistory(count, oldestKey, oldestTimestamp)),
  'presence.update': change({ type: choice(['available', 'unavailable', 'composing', 'recording', 'paused']), jid: chat.optional() },
    (socket, { type, jid }) => socket.sendPresenceUpdate(type, jid)),
  'presence.subscribe': change({ jid: chat }, (socket, { jid }) => socket.presenceSubscribe(jid)),
  'chats.archive': custom({ jid: chat, archive: flag, last: key, timestamp }, (socket, input) =>
    socket.chatModify({ archive: input.archive, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.mark-read': custom({ jid: chat, read: flag, last: key, timestamp }, (socket, input) =>
    socket.chatModify({ markRead: input.read, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.clear': custom({ jid: chat, last: key, timestamp }, (socket, input) =>
    socket.chatModify({ clear: true, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.delete': custom({ jid: chat, last: key, timestamp }, (socket, input) =>
    socket.chatModify({ delete: true, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'messages.delete-for-me': custom({ key, timestamp, deleteMedia: flag }, (socket, input) =>
    socket.chatModify({ deleteForMe: input }, input.key.remoteJid)),
  'chats.mute': custom({ jid: chat, duration: timestamp.nullable() }, (socket, { jid, duration }) =>
    socket.chatModify({ mute: duration }, jid)),
  'chats.pin': custom({ jid: chat, pin: flag }, (socket, { jid, pin }) => socket.chatModify({ pin }, jid)),
  'chats.star': change({ jid: chat, keys: z.array(z.strictObject({ id: messageId, fromMe: flag })).min(1).max(32), star: flag },
    (socket, { jid, keys, star }) => socket.star(jid, keys, star)),
  'chats.label-add': change({ jid: chat, label: short }, (socket, { jid, label }) => socket.addChatLabel(jid, label)),
  'chats.label-remove': change({ jid: chat, label: short }, (socket, { jid, label }) => socket.removeChatLabel(jid, label)),
  'groups.metadata': read({ jid: group }, (socket, { jid }) => socket.groupMetadata(jid)),
  'groups.list': read({}, socket => socket.groupFetchAllParticipating()),
  'groups.create': change({ subject: short, participants: people },
    (socket, { subject, participants }) => socket.groupCreate(subject, participants)),
  'groups.leave': change({ jid: group }, (socket, { jid }) => socket.groupLeave(jid)),
  'groups.subject': change({ jid: group, subject: short }, (socket, { jid, subject }) => socket.groupUpdateSubject(jid, subject)),
  'groups.description': change({ jid: group, description: z.string().max(2048) },
    (socket, { jid, description }) => socket.groupUpdateDescription(jid, description)),
  'groups.participants': change({ jid: group, participants: people, action: choice(['add', 'remove', 'promote', 'demote']) },
    (socket, { jid, participants, action }) => socket.groupParticipantsUpdate(jid, participants, action)),
  'groups.requests': read({ jid: group }, (socket, { jid }) => socket.groupRequestParticipantsList(jid)),
  'groups.requests-update': change({ jid: group, participants: people, action: choice(['approve', 'reject']) },
    (socket, { jid, participants, action }) => socket.groupRequestParticipantsUpdate(jid, participants, action)),
  'groups.invite-code': read({ jid: group }, (socket, { jid }) => socket.groupInviteCode(jid)),
  'groups.invite-info': read({ code: invite }, (socket, { code }) => socket.groupGetInviteInfo(code)),
  'groups.invite-revoke': change({ jid: group }, (socket, { jid }) => socket.groupRevokeInvite(jid)),
  'groups.join': change({ code: invite }, (socket, { code }) => socket.groupAcceptInvite(code)),
  'groups.ephemeral': change({ jid: group, duration: expiry }, (socket, { jid, duration }) => socket.groupToggleEphemeral(jid, duration)),
  'groups.setting': change({ jid: group, setting: choice(['announcement', 'not_announcement', 'locked', 'unlocked']) },
    (socket, { jid, setting }) => socket.groupSettingUpdate(jid, setting)),
  'groups.add-mode': change({ jid: group, mode: choice(['admin_add', 'all_member_add']) },
    (socket, { jid, mode }) => socket.groupMemberAddMode(jid, mode)),
  'groups.approval-mode': change({ jid: group, mode: choice(['on', 'off']) },
    (socket, { jid, mode }) => socket.groupJoinApprovalMode(jid, mode)),
  'contacts.lookup': read({ phone: z.string().regex(/^\+?[1-9]\d{4,14}$/) }, (socket, { phone }) => socket.onWhatsApp(phone)),
  'contacts.status': read({ jid: user }, (socket, { jid }) => socket.fetchStatus(jid)),
  'contacts.business': read({ jid: user }, (socket, { jid }) => socket.getBusinessProfile(jid)),
  'contacts.picture': read({ jid: chat, size: choice(['preview', 'image']).optional() },
    (socket, { jid, size }) => socket.profilePictureUrl(jid, size)),
  'contacts.disappearing': read({ jid: user }, (socket, { jid }) => socket.fetchDisappearingDuration(jid)),
  'contacts.upsert': change({
    jid: user,
    contact: z.strictObject({
      fullName: short, firstName: short.optional(), lidJid: user.optional(), pnJid: user.optional(),
      saveOnPrimaryAddressbook: flag.optional(),
    }),
  }, (socket, { jid, contact }) => socket.addOrEditContact(jid, contact)),
  'contacts.remove': change({ jid: user }, (socket, { jid }) => socket.removeContact(jid)),
  'account.blocklist': read({}, socket => socket.fetchBlocklist()),
  'account.block': change({ jid: user, action: choice(['block', 'unblock']) },
    (socket, { jid, action }) => socket.updateBlockStatus(jid, action)),
  'account.privacy': read({}, socket => socket.fetchPrivacySettings()),
  'account.name': change({ name: short }, (socket, { name }) => socket.updateProfileName(name)),
  'account.status': change({ status: short }, (socket, { status }) => socket.updateProfileStatus(status)),
  'account.picture-remove': change({ jid: chat }, (socket, { jid }) => socket.removeProfilePicture(jid)),
  'account.calls': change({ value: choice(['all', 'known']) }, (socket, { value }) => socket.updateCallPrivacy(value)),
  'account.messages': change({ value: choice(['all', 'contacts']) }, (socket, { value }) => socket.updateMessagesPrivacy(value)),
  'account.last-seen': change({ value: scope }, (socket, { value }) => socket.updateLastSeenPrivacy(value)),
  'account.online': change({ value: choice(['all', 'match_last_seen']) }, (socket, { value }) => socket.updateOnlinePrivacy(value)),
  'account.status-privacy': change({ value: scope }, (socket, { value }) => socket.updateStatusPrivacy(value)),
  'account.picture-privacy': change({ value: scope }, (socket, { value }) => socket.updateProfilePicturePrivacy(value)),
  'account.read-receipts': change({ value: choice(['all', 'none']) }, (socket, { value }) => socket.updateReadReceiptsPrivacy(value)),
  'account.group-add': change({ value: choice(['all', 'contacts', 'contact_blacklist']) },
    (socket, { value }) => socket.updateGroupsAddPrivacy(value)),
  'account.disappearing': change({ duration: expiry }, (socket, { duration }) => socket.updateDefaultDisappearingMode(duration)),
  'account.link-previews': change({ disabled: flag }, (socket, { disabled }) => socket.updateDisableLinkPreviewsPrivacy(disabled)),
  'channels.metadata': custom({ jid: channel }, (socket, { jid }) => socket.newsletterMetadata('jid', jid), false),
  'channels.create': change({ name: short, description: text.optional() },
    (socket, { name, description }) => socket.newsletterCreate(name, description)),
  'channels.rename': change({ jid: channel, name: short }, (socket, { jid, name }) => socket.newsletterUpdateName(jid, name)),
  'channels.description': change({ jid: channel, description: text },
    (socket, { jid, description }) => socket.newsletterUpdateDescription(jid, description)),
  'channels.delete': change({ jid: channel }, (socket, { jid }) => socket.newsletterDelete(jid)),
  'channels.follow': change({ jid: channel }, (socket, { jid }) => socket.newsletterFollow(jid)),
  'channels.unfollow': change({ jid: channel }, (socket, { jid }) => socket.newsletterUnfollow(jid)),
  'channels.mute': change({ jid: channel }, (socket, { jid }) => socket.newsletterMute(jid)),
  'channels.unmute': change({ jid: channel }, (socket, { jid }) => socket.newsletterUnmute(jid)),
  'channels.subscribe': change({ jid: channel }, (socket, { jid }) => socket.subscribeNewsletterUpdates(jid)),
  'channels.react': change({ jid: channel, id: messageId, reaction: z.string().max(32).optional() },
    (socket, { jid, id, reaction }) => socket.newsletterReactMessage(jid, id, reaction)),
  'calls.reject': change({ id: messageId, from: user }, (socket, { id, from }) => socket.rejectCall(id, from)),
}

export type OperationName = keyof typeof operations
export const isOperationName = (name: string): name is OperationName => Object.hasOwn(operations, name)
