import { normalizeMessageContent, proto } from '@whiskeysockets/baileys'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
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
const broadcast = z.string().regex(/^\d{1,24}@broadcast$/)
const jid = z.union([chat, channel, broadcast, z.literal('status@broadcast')])
const people = z.array(user).min(1).max(32)
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const key = z.strictObject({
  remoteJid: jid, id: messageId, fromMe: z.boolean(), participant: user.optional(),
  remoteJidAlt: chat.optional(), participantAlt: user.optional(),
  remoteJidUsername: short.optional(), participantUsername: short.optional(),
  server_id: messageId.optional(), addressingMode: z.enum(['pn', 'lid']).optional(),
  isViewOnce: z.boolean().optional(),
})
const sentKey = key.extend({ fromMe: z.literal(true) })
const timestamp = z.number().int().nonnegative()
const lastTimestamp = timestamp.positive()
const flag = z.boolean()
const choice = z.enum
const scope = choice(['all', 'contacts', 'contact_blacklist', 'none'])
const invite = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const media = z.string().max(349528).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value =>
  value.length % 4 === 0 && Buffer.from(value, 'base64').length <= 262144)
const file = (value: string) => ({ stream: Readable.from([Buffer.from(value, 'base64')]) })
const phone = z.string().regex(/^\+?[1-9]\d{4,14}$/)
const httpsUrl = z.url({ protocol: /^https$/ }).max(2048)
const historyMode = choice(['admin_share', 'all_member_share'])
const name = z.string().min(1).max(100)
const description = z.string().max(2048)
const location = {
  degreesLatitude: z.number().min(-90).max(90),
  degreesLongitude: z.number().min(-180).max(180),
}
const quote = key.optional()
const quoteAndAudience = {
  quote, audience: people.optional(), statusMentions: z.array(chat).min(1).max(5).optional(),
  groupStatus: flag.optional(),
}
const postOptions = { ...quoteAndAudience, newsletterSubscriberOnly: flag.optional() }
const menu = z.array(z.strictObject({
  title: short.optional(),
  rows: z.array(z.strictObject({ id: short, title: short, description: short.optional() })).min(1).max(10),
})).min(1).max(5)
const replyButton = z.strictObject({ id: short, text: short })
const actionButton = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('cta_url'), text: short, url: httpsUrl }),
  z.strictObject({ type: z.literal('cta_call'), text: short, phoneNumber: phone }),
  z.strictObject({ type: z.literal('cta_copy'), text: short, code: short }),
  z.strictObject({ type: z.literal('single_select'), title: short, sections: menu }),
  z.strictObject({ type: z.literal('send_location'), text: short.optional() }),
])
const nativeButtons = z.union([
  z.array(replyButton.extend({ type: z.literal('quick_reply') })).min(1).max(10),
  z.array(actionButton).min(1).max(3),
])
const day = choice(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])
const minute = z.string().regex(/^\d{1,4}$/).refine(value => Number(value) < 1440)
const productFields = {
  name, retailerId: short.optional(), url: httpsUrl.optional(), description,
  price: z.number().nonnegative().max(1_000_000_000), currency: z.string().regex(/^[A-Z]{3}$/),
  isHidden: flag.optional(), image: media,
}
const expiry = z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(7776000)])

const operatorAlertHeader = '*Chat Assist operator alert*'
const ownPhoneId = /^([1-9]\d{5,14})(?::\d{1,5})?@s\.whatsapp\.net$(?!\s)/

export class OperatorAlertRecipientError extends Error {}

function checkOperatorAlert(socket: WASocket, destination: string, body: string | null | undefined): boolean {
  if (!body?.startsWith(operatorAlertHeader)) return false
  // Use the identity of the socket that will send, never a request or contact alias.
  const number = socket.user?.id?.match(ownPhoneId)?.[1]
  if (!number || destination !== number + '@s.whatsapp.net') throw new OperatorAlertRecipientError()
  return true
}

type MessageCache = Pick<Store, 'getMessage' | 'remember'>

type Runner<F extends z.ZodRawShape> = (
  socket: WASocket, input: z.output<z.ZodObject<F>>, store: MessageCache,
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
        run: (socket: WASocket, store: MessageCache) => run(socket, parsed.data, store),
      }
    },
  }
}

const read = <F extends z.ZodRawShape>(fields: F, run: Runner<F>) => custom(fields, run, false)
const change = custom

function send<F extends z.ZodRawShape>(
  fields: F,
  content: (input: z.output<z.ZodObject<F>>) => AnyMessageContent,
  makeMessageId?: () => string,
) {
  return custom({ jid, ...fields }, async (socket, input, store) => {
    // Zod cannot simplify the generic intersection, although these fields are fixed by this schema.
    const data = input as z.output<z.ZodObject<F>> & {
      jid: string; quote?: z.output<typeof key>; audience?: string[]; statusMentions?: string[]; groupStatus?: boolean; newsletterSubscriberOnly?: boolean
    }
    const quoted = data.quote && await storedMessage(store, data.quote)
    const options: MiscMessageGenerationOptions = {
      ...(quoted ? { quoted } : {}),
      groupStatus: data.groupStatus,
      statusMentions: data.statusMentions,
      newsletterSubscriberOnly: data.newsletterSubscriberOnly,
      ...(makeMessageId && { messageId: makeMessageId() }),
      mediaUploadTimeoutMs: 15000,
      ...(data.jid === 'status@broadcast' ? { statusJidList: data.audience } : {}),
    }
    const messageContent = content(data)
    if ('text' in messageContent && checkOperatorAlert(socket, data.jid, messageContent.text)) {
      messageContent.linkPreview = null
    }
    const message = await socket.sendMessage(data.jid, messageContent, options)
    if (!message?.key) throw new Error('Missing WhatsApp message key')
    return message
  })
}

export class MessageNotCachedError extends Error {}
export class MediaTooLargeError extends Error {}
export class ImageProcessorUnavailableError extends Error {}
export class InvalidImageError extends Error {}
export class InviteNotCachedError extends Error {}

const require = createRequire(import.meta.url)
type ImageProcessor = (input: Buffer, options: { limitInputPixels: number }) => {
  resize(width: number, height: number): { jpeg(): { toBuffer(): Promise<Buffer> } }
}

let imageQueue: Promise<unknown> = Promise.resolve()

async function resizeProfileImage(base64: string) {
  let sharp: ImageProcessor
  try {
    sharp = require('sharp')
  } catch {
    throw new ImageProcessorUnavailableError()
  }
  const bytes = Buffer.from(base64, 'base64')
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new InvalidImageError()
  try {
    return await sharp(bytes, { limitInputPixels: 4_000_000 }).resize(640, 640).jpeg().toBuffer()
  } catch {
    throw new InvalidImageError()
  }
}

// libvips allocations are outside the V8 heap cap. Run one image at a time so four concurrent
// HTTP operations cannot push the cgroup past its memory limit mid-mutation.
function profileImage(base64: string) {
  const job = imageQueue.then(() => resizeProfileImage(base64))
  imageQueue = job.catch(() => undefined)
  return job
}

async function downloadMedia(socket: WASocket, store: MessageCache, key: WAMessageKey) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
  try {
    const stream = await socket.downloadMediaMessage(await storedMessage(store, key), 'stream', {
      options: { signal },
    })
    const limit = 192 * 1024 - 256
    const bytes = Buffer.alloc(limit)
    let length = 0
    for await (const chunk of stream) {
      if (length + chunk.length > limit) throw new MediaTooLargeError()
      length += Buffer.from(chunk).copy(bytes, length)
    }
    return { base64: bytes.toString('base64', 0, length), bytes: length }
  } finally {
    controller.abort()
  }
}

async function storedInvite(store: MessageCache, key: WAMessageKey) {
  const invite = (await storedMessage(store, key)).message?.groupInviteMessage
  if (!invite) throw new InviteNotCachedError()
  return invite
}


async function storedMessage(store: MessageCache, key: WAMessageKey): Promise<WAMessage> {
  const message = await store.getMessage(key)
  if (!message) throw new MessageNotCachedError('Message is no longer in the protocol cache')
  return { key, message }
}

export const operations = {
  'messages.text': send({ text, mentions: people.optional(), ...postOptions },
    ({ text, mentions }) => ({ text, mentions }),
    // Reserve a Baileys-shaped ID before send so Work can identify even an early echo.
    () => '3EB0CA55A157' + randomBytes(14).toString('hex').toUpperCase()),
  'messages.location': send({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), ...quoteAndAudience },
    ({ latitude, longitude }) => ({ location: { degreesLatitude: latitude, degreesLongitude: longitude } })),
  'messages.poll': send({ name: short, values: z.array(short).min(2).max(12), selectableCount: z.number().int().min(1).max(12), ...postOptions },
    ({ name, values, selectableCount }) => ({ poll: { name, values, selectableCount } })),
  'messages.image-poll': send({
    name: short, values: z.array(short).min(2).max(12), selectableCount: z.number().int().min(1).max(12),
    optionImageHashes: z.array(z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).min(2).max(12),
    ...postOptions,
  }, ({ name, values, selectableCount, optionImageHashes }) => ({
    poll: { name, values, selectableCount, contentType: 'IMAGE',
      optionImageHashes: optionImageHashes.map(hash => Buffer.from(hash, 'base64')) },
  })),
  'messages.media': send({
    kind: choice(['image', 'video', 'audio', 'document', 'sticker']), base64: media,
    mimeType: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/).max(100),
    caption: text.optional(), fileName: short.optional(), ...postOptions,
    ptt: flag.optional(), gifPlayback: flag.optional(), viewOnce: flag.optional(),
    albumParent: sentKey.optional(), pollParent: sentKey.optional(), hdParent: sentKey.optional(), width: z.number().int().min(1).max(8192).optional(),
    height: z.number().int().min(1).max(8192).optional(),
  }, ({ kind, base64, mimeType: mimetype, caption, fileName, ptt, gifPlayback, viewOnce, width, height, albumParent, pollParent, hdParent }) => {
    const upload = file(base64)
    const association = albumParent ? { type: 'MEDIA_ALBUM' as const, parent: albumParent }
      : pollParent ? { type: 'MEDIA_POLL' as const, parent: pollParent }
        : hdParent && { type: 'HD' as const, parent: hdParent }
    switch (kind) {
      case 'image': return { image: upload, mimetype, caption, viewOnce, width, height, association }
      case 'video': return { video: upload, mimetype, caption, gifPlayback, viewOnce, width, height, association }
      case 'audio': return { audio: upload, mimetype, ptt, viewOnce }
      case 'document': return { document: upload, mimetype, caption, fileName, viewOnce }
      case 'sticker': return { sticker: upload, mimetype, viewOnce }
    }
  }),
  'messages.contacts': send({
    displayName: short.optional(),
    contacts: z.array(z.strictObject({ displayName: short, vcard: text })).min(1).max(10),
    ...quoteAndAudience,
  }, ({ displayName, contacts }) => ({ contacts: { displayName, contacts } })),
  'messages.group-invite': send({
    groupJid: group, code: invite, expiration: timestamp, caption: text, subject: short,
  }, ({ groupJid, code, expiration, caption, subject }) => ({
    groupInvite: { jid: groupJid, inviteCode: code, inviteExpiration: expiration, text: caption, subject },
  })),
  'messages.event': send({
    name, description: description.optional(),
    start: timestamp.max(8_640_000_000_000_000), end: timestamp.max(8_640_000_000_000_000).optional(), location: z.strictObject(location).optional(),
    call: choice(['audio', 'video']).optional(), extraGuestsAllowed: flag.optional(), quote,
    isScheduleCall: flag.optional(),
  }, ({ start, end, quote: _quote, ...event }) => ({
    event: { ...event, startDate: new Date(start), endDate: end === undefined ? undefined : new Date(end) },
  })),
  'messages.album': send({
    expectedImageCount: z.number().int().min(0).max(30),
    expectedVideoCount: z.number().int().min(0).max(30),
  }, ({ expectedImageCount, expectedVideoCount }) => ({ album: { expectedImageCount, expectedVideoCount } })),
  'messages.buttons': send({
    body: text, footer: short.optional(), buttons: z.array(replyButton).min(1).max(3), quote,
  }, ({ body, footer, buttons }) => ({ replyButtons: { body, footer, buttons } })),
  'messages.list': send({
    body: text, footer: short.optional(), title: short.optional(), buttonText: short, sections: menu, quote,
  }, ({ body, footer, title, buttonText, sections }) => ({ list: { body, footer, title, buttonText, sections } })),
  'messages.native-flow': send({
    body: text, footer: short.optional(), buttons: nativeButtons, quote,
  }, ({ body, footer, buttons }) => ({ interactive: { body, footer, nativeFlow: { buttons } } })),
  'messages.carousel': send({
    body: text.optional(), footer: short.optional(), quote,
    cards: z.array(z.strictObject({
      body: text.optional(), footer: short.optional(), title: short.optional(),
      image: media, buttons: nativeButtons,
    })).min(2).max(10),
  }, ({ body, footer, cards }) => ({
    interactive: { body, footer, carousel: {
      cards: cards.map(({ image, title, ...card }) => ({ ...card, header: { title, image: file(image) } })),
    } },
  })),
  'messages.template': send({
    body: text, footer: short.optional(), templateId: short.optional(), quote,
    buttons: z.array(z.discriminatedUnion('type', [
      replyButton.extend({ type: z.literal('quick_reply') }),
      z.strictObject({ type: z.literal('url'), text: short, url: httpsUrl }),
      z.strictObject({ type: z.literal('call'), text: short, phoneNumber: phone }),
    ])).min(1).max(3),
  }, ({ body, footer, templateId, buttons }) => ({ template: { body, footer, templateId, buttons } })),
  'messages.native-flow-reply': send({
    name: short, id: short, body: text.optional(), quote: key,
  }, ({ name, id, body }) => ({ nativeFlowResponse: { name, body, params: { id } } })),
  'messages.phone-share': custom({ jid: user }, (socket, { jid }) =>
    socket.sendMessage(jid, { sharePhoneNumber: true })),
  'messages.phone-request': custom({ jid: user }, (socket, { jid }) =>
    socket.sendMessage(jid, { requestPhoneNumber: true })),
  'messages.disappearing': custom({ jid: chat, duration: expiry }, (socket, { jid, duration }) =>
    socket.sendMessage(jid, { disappearingMessagesInChat: duration })),
  'messages.limit-sharing': custom({ jid: chat, enabled: flag }, (socket, { jid, enabled }) =>
    socket.sendMessage(jid, { limitSharing: enabled })),
  'messages.placeholder-resend': change({ key }, (socket, { key }) => socket.requestPlaceholderResend(key)),
  'messages.media-download': read({ key }, (socket, { key }, store) => downloadMedia(socket, store, key)),
  'messages.played': change({ keys: z.array(key).min(1).max(32) }, (socket, { keys }) =>
    socket.sendReceipts(keys, 'played')),
  'messages.edit': custom({ key: sentKey, text }, (socket, input) => {
    const isAlert = checkOperatorAlert(socket, input.key.remoteJid, input.text)
    return socket.sendMessage(input.key.remoteJid, {
      text: input.text, edit: input.key, ...(isAlert && { linkPreview: null }),
    })
  }),
  'messages.delete': custom({ key, groupStatus: flag.optional() }, (socket, { key, groupStatus }) =>
    socket.sendMessage(key.remoteJid, { delete: key }, { groupStatus })),
  'messages.react': custom({ key, text: z.string().max(32), groupStatus: flag.optional() },
    (socket, { key, text, groupStatus }) =>
      socket.sendMessage(key.remoteJid, { react: { text, key } }, { groupStatus })),
  'messages.pin': custom({ key, pin: flag, duration: z.union([z.literal(86400), z.literal(604800), z.literal(2592000)]).optional() },
    (socket, { key, pin, duration }) =>
    socket.sendMessage(key.remoteJid, { pin: key, type: pin ? proto.PinInChat.Type.PIN_FOR_ALL : proto.PinInChat.Type.UNPIN_FOR_ALL, time: duration })),
  'messages.read': change({ keys: z.array(key).min(1).max(32) }, (socket, { keys }) => socket.readMessages(keys)),
  'messages.forward': custom({ jid: chat, key }, async (socket, input, store) => {
    const message = await storedMessage(store, input.key)
    const content = normalizeMessageContent(message.message)
    checkOperatorAlert(socket, input.jid, content?.conversation ?? content?.extendedTextMessage?.text)
    return socket.sendMessage(input.jid, { forward: message })
  }),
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
  'chats.archive': custom({ jid: chat, archive: flag, last: key, timestamp: lastTimestamp }, (socket, input) =>
    socket.chatModify({ archive: input.archive, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.mark-read': custom({ jid: chat, read: flag, last: key, timestamp: lastTimestamp }, (socket, input) =>
    socket.chatModify({ markRead: input.read, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.clear': custom({ jid: chat, last: key, timestamp: lastTimestamp }, (socket, input) =>
    socket.chatModify({ clear: true, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'chats.delete': custom({ jid: chat, last: key, timestamp: lastTimestamp }, (socket, input) =>
    socket.chatModify({ delete: true, lastMessages: [{ key: input.last, messageTimestamp: input.timestamp }] }, input.jid)),
  'messages.delete-for-me': custom({ key, timestamp, deleteMedia: flag }, (socket, input) =>
    socket.chatModify({ deleteForMe: input }, input.key.remoteJid)),
  'chats.mute': custom({ jid: chat, muteEndTimestamp: timestamp.nullable() }, (socket, { jid, muteEndTimestamp }) =>
    socket.chatModify({ mute: muteEndTimestamp }, jid)),
  'chats.pin': custom({ jid: chat, pin: flag }, (socket, { jid, pin }) => socket.chatModify({ pin }, jid)),
  'chats.star': change({ jid: chat, keys: z.array(z.strictObject({ id: messageId, fromMe: flag })).min(1).max(32), star: flag },
    (socket, { jid, keys, star }) => socket.star(jid, keys, star)),
  'chats.label-add': change({ jid: chat, label: short }, (socket, { jid, label }) => socket.addChatLabel(jid, label)),
  'chats.label-remove': change({ jid: chat, label: short }, (socket, { jid, label }) => socket.removeChatLabel(jid, label)),
  'groups.metadata': read({ jid: group }, (socket, { jid }) => socket.groupMetadata(jid)),
  'groups.list': read({
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(10000).optional(),
  }, async (socket, { limit, offset }) => {
    const groups = await socket.groupFetchAllParticipating()
    if (limit === undefined && offset === undefined) return groups
    const keys = Object.keys(groups).sort()
    const start = offset ?? 0
    const end = limit === undefined ? undefined : start + limit
    return Object.fromEntries(keys.slice(start, end).map(key => [key, groups[key]]))
  }),
  'groups.create': change({
    subject: short, participants: z.array(user).max(32), memberShareGroupHistoryMode: historyMode.optional(),
  }, (socket, { subject, participants, memberShareGroupHistoryMode }) =>
    socket.groupCreate(subject, participants, { memberShareGroupHistoryMode })),
  'groups.history-mode': change({ jid: group, mode: historyMode },
    (socket, { jid, mode }) => socket.groupMemberShareHistoryMode(jid, mode)),
  'groups.history-on-add': change({ jid: group, enabled: flag },
    (socket, { jid, enabled }) => socket.chatModify({ groupHistoryToggle: enabled }, jid)),
  'groups.member-label': change({ jid: group, label: z.string().max(30) },
    (socket, { jid, label }) => socket.updateMemberLabel(jid, label)),
  'groups.invite-revoke-user': change({ jid: group, userJid: user },
    (socket, { jid, userJid }) => socket.groupRevokeInviteV4(jid, userJid)),
  'groups.join-message-invite': change({ key }, async (socket, { key }, store) =>
    socket.groupAcceptInviteV4(key, await storedInvite(store, key))),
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
  'communities.metadata': read({ jid: group }, (socket, { jid }) => socket.communityMetadata(jid)),
  'communities.list': read({}, socket => socket.communityFetchAllParticipating()),
  'communities.create': change({ subject: short, description }, (socket, { subject, description }) =>
    socket.communityCreate(subject, description)),
  'communities.create-group': change({ subject: short, participants: people, parentJid: group },
    (socket, { subject, participants, parentJid }) => socket.communityCreateGroup(subject, participants, parentJid)),
  'communities.leave': change({ jid: group }, (socket, { jid }) => socket.communityLeave(jid)),
  'communities.subject': change({ jid: group, subject: short }, (socket, { jid, subject }) =>
    socket.communityUpdateSubject(jid, subject)),
  'communities.description': change({ jid: group, description }, (socket, { jid, description }) =>
    socket.communityUpdateDescription(jid, description)),
  'communities.groups': read({ jid: group }, (socket, { jid }) => socket.communityFetchLinkedGroups(jid)),
  'communities.link': change({ jid: group, parentJid: group }, (socket, { jid, parentJid }) =>
    socket.communityLinkGroup(jid, parentJid)),
  'communities.unlink': change({ jid: group, parentJid: group }, (socket, { jid, parentJid }) =>
    socket.communityUnlinkGroup(jid, parentJid)),
  'communities.participants': change({
    jid: group, participants: people, action: choice(['add', 'remove', 'promote', 'demote']),
  }, (socket, { jid, participants, action }) => socket.communityParticipantsUpdate(jid, participants, action)),
  'communities.requests': read({ jid: group }, (socket, { jid }) => socket.communityRequestParticipantsList(jid)),
  'communities.requests-update': change({ jid: group, participants: people, action: choice(['approve', 'reject']) },
    (socket, { jid, participants, action }) => socket.communityRequestParticipantsUpdate(jid, participants, action)),
  'communities.invite-code': read({ jid: group }, (socket, { jid }) => socket.communityInviteCode(jid)),
  'communities.invite-revoke': change({ jid: group }, (socket, { jid }) => socket.communityRevokeInvite(jid)),
  'communities.invite-info': read({ code: invite }, (socket, { code }) => socket.communityGetInviteInfo(code)),
  'communities.join': change({ code: invite }, (socket, { code }) => socket.communityAcceptInvite(code)),
  'communities.invite-revoke-user': change({ jid: group, userJid: user },
    (socket, { jid, userJid }) => socket.communityRevokeInviteV4(jid, userJid)),
  'communities.join-message-invite': change({ key }, async (socket, { key }, store) =>
    socket.communityAcceptInviteV4(key, await storedInvite(store, key))),
  'communities.ephemeral': change({ jid: group, duration: expiry },
    (socket, { jid, duration }) => socket.communityToggleEphemeral(jid, duration)),
  'communities.setting': change({
    jid: group, setting: choice(['announcement', 'not_announcement', 'locked', 'unlocked']),
  }, (socket, { jid, setting }) => socket.communitySettingUpdate(jid, setting)),
  'communities.add-mode': change({ jid: group, mode: choice(['admin_add', 'all_member_add']) },
    (socket, { jid, mode }) => socket.communityMemberAddMode(jid, mode)),
  'communities.approval-mode': change({ jid: group, mode: choice(['on', 'off']) },
    (socket, { jid, mode }) => socket.communityJoinApprovalMode(jid, mode)),
  'contacts.lookup': read({ phone }, (socket, { phone }) => socket.onWhatsApp(phone)),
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
  'account.picture-update': change({ jid: chat, base64: media }, async (socket, { jid, base64 }) =>
    socket.updateProfilePicture(jid, await profileImage(base64))),
  'account.bot-list': read({}, socket => socket.getBotListV2()),
  'account.reachout-timelock': read({}, socket => socket.fetchAccountReachoutTimelock()),
  'account.new-chat-cap': read({}, socket => socket.fetchNewChatMessageCap()),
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
  'labels.set': change({
    jid: chat, id: short, name: short.optional(), color: z.number().int().min(0).max(19).optional(),
    deleted: flag.optional(), predefinedId: z.number().int().min(0).max(20).optional(),
  }, (socket, { jid, ...label }) => socket.addLabel(jid, label)),
  'labels.message-add': change({ key, label: short }, (socket, { key, label }) =>
    socket.addMessageLabel(key.remoteJid, key.id, label)),
  'labels.message-remove': change({ key, label: short }, (socket, { key, label }) =>
    socket.removeMessageLabel(key.remoteJid, key.id, label)),
  'channels.invite-metadata': read({ code: invite }, (socket, { code }) => socket.newsletterMetadata('invite', code)),
  'channels.picture-update': change({ jid: channel, base64: media }, async (socket, { jid, base64 }) =>
    socket.newsletterUpdatePicture(jid, await profileImage(base64))),
  'channels.picture-remove': change({ jid: channel }, (socket, { jid }) => socket.newsletterRemovePicture(jid)),
  'channels.subscribers': read({ jid: channel }, (socket, { jid }) => socket.newsletterSubscribers(jid)),
  'channels.admin-count': read({ jid: channel }, (socket, { jid }) => socket.newsletterAdminCount(jid)),
  'channels.owner-change': change({ jid: channel, userJid: user }, (socket, { jid, userJid }) =>
    socket.newsletterChangeOwner(jid, userJid)),
  'channels.demote': change({ jid: channel, userJid: user }, (socket, { jid, userJid }) =>
    socket.newsletterDemote(jid, userJid)),
  'channels.messages': read({
    jid: channel, count: z.number().int().min(1).max(25), since: timestamp, after: timestamp,
  }, (socket, { jid, count, since, after }) => socket.newsletterFetchMessages(jid, count, since, after)),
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
  'channels.react': change({ jid: channel, serverId: z.string().regex(/^\d{1,32}$/), reaction: z.string().max(32).optional() },
    (socket, { jid, serverId, reaction }) => socket.newsletterReactMessage(jid, serverId, reaction)),
  'business.catalog': read({
    jid: user.optional(), limit: z.number().int().min(1).max(25), cursor: short.optional(),
  }, (socket, input) => socket.getCatalog(input)),
  'business.collections': read({ jid: user.optional(), limit: z.number().int().min(1).max(25) },
    (socket, { jid, limit }) => socket.getCollections(jid, limit)),
  'business.order-details': read({ id: short, token: z.string().min(1).max(1024) },
    (socket, { id, token }) => socket.getOrderDetails(id, token)),
  'business.product-create': change({ ...productFields, country: z.string().regex(/^[A-Z]{2}$/).optional() },
    (socket, { country, image, ...product }) =>
      socket.productCreate({ ...product, originCountryCode: country, images: [file(image)] })),
  'business.product-update': change({ id: short, ...productFields },
    (socket, { id, image, ...product }) => socket.productUpdate(id, { ...product, images: [file(image)] })),
  'business.product-delete': change({ ids: z.array(short).min(1).max(16) },
    (socket, { ids }) => socket.productDelete(ids)),
  'business.profile-update': change({
    address: short.optional(), websites: z.array(httpsUrl).max(4).optional(),
    email: z.email().max(254).optional(), description: description.optional(),
    hours: z.strictObject({
      timezone: short,
      days: z.array(z.discriminatedUnion('mode', [
        z.strictObject({ day, mode: z.literal('specific_hours'), openTimeInMinutes: minute, closeTimeInMinutes: minute }),
        z.strictObject({ day, mode: choice(['open_24h', 'appointment_only']) }),
      ])).max(7),
    }).optional(),
  }, (socket, input) => socket.updateBussinesProfile(input)),
  'business.cover-update': change({ base64: media }, async (socket, { base64 }) =>
    socket.updateCoverPhoto(await profileImage(base64))),
  'business.cover-remove': change({ id: z.string().regex(/^\d{1,32}$/) }, (socket, { id }) => socket.removeCoverPhoto(id)),
  'business.quick-reply-set': change({
    timestamp: short.optional(), shortcut: short, message: text,
    keywords: z.array(short).max(16).optional(),
  }, (socket, input) => socket.addOrEditQuickReply(input)),
  'business.quick-reply-remove': change({ timestamp: short },
    (socket, { timestamp }) => socket.removeQuickReply(timestamp)),
  'calls.link': change({ type: choice(['audio', 'video']), startTime: timestamp.optional() },
    (socket, { type, startTime }) => socket.createCallLink(type, startTime === undefined ? undefined : { startTime })),
  'calls.reject': change({ id: messageId, from: user }, (socket, { id, from }) => socket.rejectCall(id, from)),
}

export type OperationName = keyof typeof operations
export const isOperationName = (name: string): name is OperationName => Object.hasOwn(operations, name)
