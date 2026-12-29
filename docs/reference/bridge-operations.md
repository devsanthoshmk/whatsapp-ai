# Bridge operation and event catalog

**Read when:** implementing or validating one bridge operation or event shape.
**Source of truth:** the bridge operation registry and pinned Baileys release; this page is the
human-readable map. For the HTTP contract, see [`../bridge.md`](../bridge.md).

The bridge pins the scoped npm release 7.2.1. The shipped event map, socket declarations, and implementations are the contract for this build. The typed, documented socket methods handle WhatsApp protocol details. The HTTP registry gives each capability a name, a strict input schema, and an authenticated HTTP entry point. [Baileys documentation index](https://baileys.wiki/llms.txt) · [7.2.1 npm release](https://registry.npmjs.org/@whiskeysockets%2Fbaileys/7.2.1) · [Release source](https://github.com/WhiskeySockets/Baileys/tree/ad949a85666cad3447b530e651e501f447e75486/packages/baileys/src)

See the [Worker contract](../bridge.md#worker-contract) for authentication, subscriptions, errors, delivery, and idempotency. An authenticated `GET /v1/operations` returns all operation names, their JSON Schema inputs, and a `mutation` boolean. Send the operation input directly as the JSON body of `POST /v1/operations/:name`. Additional properties are rejected. Some cross-field checks apply at runtime, including same-chat quote and album keys, poll counts, status audiences, and presence destinations.

## Events

The bridge registers one `socket.ev.process` handler for publication and uses `socket.ev.on` for internal credential persistence, connection management, and group-cache invalidation. A live set gates enqueueing without reattaching listeners or reconnecting. The TypeScript catalog check requires every name in the installed `BaileysEventMap`. Event data uses the published Baileys shape serialized with `BufferJSON`, with the following delivery shapes and redactions. [Event emitter and payloads](https://baileys.wiki/concepts/events) · [Event source](https://github.com/WhiskeySockets/Baileys/blob/ad949a85666cad3447b530e651e501f447e75486/packages/baileys/src/Types/Events.ts)

| Event | Webhook `data` |
| --- | --- |
| `messages.upsert` | `{messages:WAMessage[],type,requestId?}`. The embedded WhatsApp message can be any type Baileys exposes, including media descriptors. |
| `messages.update` | `WAMessageUpdate[]`, including status, edits, revoke updates, and supported poll and event updates. |
| `messages.delete` | `{keys:WAMessageKey[]}` or `{jid,all:true}` when emitted by Baileys. |
| `messages.reaction` | `{key,reaction}[]`. Falsy reaction text means removal. |
| `messages.media-update` | `{key,media?,error?}[]`. Media retry data contains ciphertext and IV. |
| `message-receipt.update` | `MessageUserReceiptUpdate[]`, with per-user receipt details when provided. |
| `message-capping.update` | `NewChatMessageCapInfo` describing quota and cycle changes. |
| `messaging-history.set` | The Baileys batch containing `messages`, `chats`, `contacts`, optional `lidPnMappings` and `pastParticipants`, and sync metadata. |
| `messaging-history.status` | `{syncType,status,explicit}` with completion or pause. |
| `chats.upsert`, `chats.update`, `chats.delete` | `Chat[]`, `ChatUpdate[]`, and deleted JID strings respectively. |
| `chats.lock` | `{id,locked}`. |
| `contacts.upsert`, `contacts.update` | `Contact[]` and `Partial<Contact>[]`. Profile picture changes can appear as contact updates. |
| `lid-mapping.update` | `LIDMapping` for phone-number and LID association. |
| `presence.update` | `{id,presences}`; the participant-keyed map includes last known presence such as typing and recording. Use `presence.subscribe` to ask WhatsApp for contact presence. |
| `groups.upsert`, `groups.update` | `GroupMetadata[]` and `Partial<GroupMetadata>[]`. New group metadata can arrive via an upsert. |
| `group-participants.update` | `{id,author,authorPn?,authorUsername?,participants,action}`. |
| `group.join-request` | `{id,author,authorPn?,authorUsername?,participant,participantPn?,action,method}`. |
| `group.member-tag.update` | `{groupId,participant,participantAlt?,label,messageTimestamp?}`. |
| `blocklist.set`, `blocklist.update` | `{blocklist}` for the initial list and `{blocklist,type}` for changes when emitted. |
| `call` | `WACallEvent[]` with caller, call ID, status, date, and optional group, video, and latency details. |
| `labels.edit`, `labels.association` | `Label` and `{association,type}` respectively. |
| `newsletter.reaction`, `newsletter.view` | `{id,server_id,reaction}` and `{id,server_id,count}` respectively. |
| `newsletter-participants.update`, `newsletter-settings.update` | `{id,author,user,new_role,action}` and `{id,update}` respectively. |
| `settings.update` | `{setting,value}`, with the value type determined by the setting. |
| `connection.update` | Optional `connection`, `isNewLogin`, `isOnline`, `receivedPendingNotifications`, `reachoutTimeLock`, and `lastDisconnect:{date,initiatedBy?,statusCode?}`. Dates are JSON ISO strings. The bridge keeps QR codes, legacy data, and errors local. |
| `creds.update` | `{updated:true}`. The credential update itself stays in the gateway. |

Baileys coalesces some buffered events. Its 7.2.1 buffer handles keyed deletions and has a TODO for the all-by-JID deletion form during buffering. Listen to both `messages.update` and `messages.delete` to cover revoke and deletion forms upstream emits. A linked device receives the subset WhatsApp sends to it. The catalog cannot guarantee observation of every action on the primary phone, upstream receipt timing, or notification timing during disconnects. Full startup history is disabled. On-demand history requires an active `messaging-history.set` subscription and a linked primary device able to answer. [Buffer source](https://github.com/WhiskeySockets/Baileys/blob/ad949a85666cad3447b530e651e501f447e75486/packages/baileys/src/Utils/event-buffer.ts) · [History sync](https://baileys.wiki/advanced/history-sync)

## Operations

The registry uses `sendMessage` for message creation and mutations, passing typed content and generation options. It uses dedicated socket methods for other actions. The typed `sendReceipts` method is used for played receipts because `readMessages` sends only read receipts. `chatModify` builds the app-state patches internally. `requestPlaceholderResend` and `updateMediaMessage` expose narrow recovery requests without accepting raw WhatsApp payloads.

Quote, forward, message-invite acceptance, download and media refresh resolve the original message from the bounded bridge cache. The Worker can persist event data for its own history. Media uploads take up to 256 KiB of inline Base64 bytes, subject to the total HTTP size cap. Supported types use the appropriate `sendMessage` field, with PTT for audio and GIF playback for video. Status sends require an explicit audience for `status@broadcast`; text, location, poll, media and contact sends also accept `groupStatus` for group JIDs. For image polls, send the poll with ordered Base64 SHA-256 digests, then send each option image with its name as the caption and the returned key as `pollParent`. For gated channels, supported send operations accept `newsletterSubscriberOnly`. Send the album parent first and pass its key as `albumParent` on each image or video child. Send an empty `text` to `messages.react` or omit `reaction` on `channels.react` to remove a reaction.

`messages.media-download` calls the socket’s `downloadMediaMessage` helper in stream mode using a cache key. It reads up to 196,352 bytes, aborts after 15 seconds or on oversize, and returns `{result:{base64,bytes}}` only after the stream completes. The helper restricts the CDN destination and validates the media MAC on supported encrypted media. For expired descriptors, `messages.media-refresh` can request reupload; retry the download after refresh succeeds. Larger media can be retrieved on Cloudflare using supplied descriptors and media keys. JPEG picture and cover writes require optional `sharp`. The bridge only feeds JPEG input up to four megapixels into that decoder and passes the normalized image to Baileys. Install without `--omit=optional` on builds that need those operations. No upload takes a filesystem path or remote URL. URLs in interactive buttons and catalog fields are message content or metadata. Automatic link previews are disabled. [Media documentation](https://baileys.wiki/messaging/media-messages) · [Interactive documentation](https://baileys.wiki/messaging/interactive-messages)

### Messages

| Operation | Baileys method |
| --- | --- |
| `messages.text` | `sendMessage` with a [bridge-generated message ID](../bridge.md#worker-contract) and the [operator alert recipient guard](../bridge.md#operator-alert-recipient-guard) |
| `messages.location` | `sendMessage` |
| `messages.poll` | `sendMessage` |
| `messages.image-poll` | `sendMessage` |
| `messages.media` | `sendMessage` |
| `messages.contacts` | `sendMessage` |
| `messages.group-invite` | `sendMessage` |
| `messages.event` | `sendMessage` |
| `messages.album` | `sendMessage` |
| `messages.buttons` | `sendMessage` |
| `messages.list` | `sendMessage` |
| `messages.native-flow` | `sendMessage` |
| `messages.carousel` | `sendMessage` |
| `messages.template` | `sendMessage` |
| `messages.native-flow-reply` | `sendMessage` |
| `messages.phone-share` | `sendMessage` |
| `messages.phone-request` | `sendMessage` |
| `messages.disappearing` | `sendMessage` |
| `messages.limit-sharing` | `sendMessage` |
| `messages.placeholder-resend` | `requestPlaceholderResend` |
| `messages.media-download` | `downloadMediaMessage` |
| `messages.played` | `sendReceipts` |
| `messages.edit` | `sendMessage` |
| `messages.delete` | `sendMessage` |
| `messages.react` | `sendMessage` |
| `messages.pin` | `sendMessage` |
| `messages.read` | `readMessages` |
| `messages.forward` | `sendMessage` |
| `messages.media-refresh` | `updateMediaMessage` |
| `messages.history` | `fetchMessageHistory` |

### Presence

| Operation | Baileys method |
| --- | --- |
| `presence.update` | `sendPresenceUpdate` |
| `presence.subscribe` | `presenceSubscribe` |

### Chats

| Operation | Baileys method |
| --- | --- |
| `chats.archive` | `chatModify` |
| `chats.mark-read` | `chatModify` |
| `chats.clear` | `chatModify` |
| `chats.delete` | `chatModify` |

### Messages

| Operation | Baileys method |
| --- | --- |
| `messages.delete-for-me` | `chatModify` |

### Chats

| Operation | Baileys method |
| --- | --- |
| `chats.mute` | `chatModify` |
| `chats.pin` | `chatModify` |
| `chats.star` | `star` |
| `chats.label-add` | `addChatLabel` |
| `chats.label-remove` | `removeChatLabel` |

### Groups

| Operation | Baileys method |
| --- | --- |
| `groups.metadata` | `groupMetadata` |
| `groups.list` | `groupFetchAllParticipating` |
| `groups.create` | `groupCreate` |
| `groups.history-mode` | `groupMemberShareHistoryMode` |
| `groups.history-on-add` | `chatModify` |
| `groups.member-label` | `updateMemberLabel` |
| `groups.invite-revoke-user` | `groupRevokeInviteV4` |
| `groups.join-message-invite` | `groupAcceptInviteV4` |
| `groups.leave` | `groupLeave` |
| `groups.subject` | `groupUpdateSubject` |
| `groups.description` | `groupUpdateDescription` |
| `groups.participants` | `groupParticipantsUpdate` |
| `groups.requests` | `groupRequestParticipantsList` |
| `groups.requests-update` | `groupRequestParticipantsUpdate` |
| `groups.invite-code` | `groupInviteCode` |
| `groups.invite-info` | `groupGetInviteInfo` |
| `groups.invite-revoke` | `groupRevokeInvite` |
| `groups.join` | `groupAcceptInvite` |
| `groups.ephemeral` | `groupToggleEphemeral` |
| `groups.setting` | `groupSettingUpdate` |
| `groups.add-mode` | `groupMemberAddMode` |
| `groups.approval-mode` | `groupJoinApprovalMode` |

`groups.list` returns the full map for `{}`. Pass `limit` (1–200) and/or `offset` for a sorted
slice. The bridge still builds the full map for every page, so pagination bounds the response
size, not the Baileys work or the 256 KiB operation cap.

### Communities

| Operation | Baileys method |
| --- | --- |
| `communities.metadata` | `communityMetadata` |
| `communities.list` | `communityFetchAllParticipating` |
| `communities.create` | `communityCreate` |
| `communities.create-group` | `communityCreateGroup` |
| `communities.leave` | `communityLeave` |
| `communities.subject` | `communityUpdateSubject` |
| `communities.description` | `communityUpdateDescription` |
| `communities.groups` | `communityFetchLinkedGroups` |
| `communities.link` | `communityLinkGroup` |
| `communities.unlink` | `communityUnlinkGroup` |
| `communities.participants` | `communityParticipantsUpdate` |
| `communities.requests` | `communityRequestParticipantsList` |
| `communities.requests-update` | `communityRequestParticipantsUpdate` |
| `communities.invite-code` | `communityInviteCode` |
| `communities.invite-revoke` | `communityRevokeInvite` |
| `communities.invite-info` | `communityGetInviteInfo` |
| `communities.join` | `communityAcceptInvite` |
| `communities.invite-revoke-user` | `communityRevokeInviteV4` |
| `communities.join-message-invite` | `communityAcceptInviteV4` |
| `communities.ephemeral` | `communityToggleEphemeral` |
| `communities.setting` | `communitySettingUpdate` |
| `communities.add-mode` | `communityMemberAddMode` |
| `communities.approval-mode` | `communityJoinApprovalMode` |

### Contacts

| Operation | Baileys method |
| --- | --- |
| `contacts.lookup` | `onWhatsApp` |
| `contacts.status` | `fetchStatus` |
| `contacts.business` | `getBusinessProfile` |
| `contacts.picture` | `profilePictureUrl` |
| `contacts.disappearing` | `fetchDisappearingDuration` |
| `contacts.upsert` | `addOrEditContact` |
| `contacts.remove` | `removeContact` |

### Account

| Operation | Baileys method |
| --- | --- |
| `account.blocklist` | `fetchBlocklist` |
| `account.block` | `updateBlockStatus` |
| `account.privacy` | `fetchPrivacySettings` |
| `account.name` | `updateProfileName` |
| `account.status` | `updateProfileStatus` |
| `account.picture-update` | `updateProfilePicture` |
| `account.bot-list` | `getBotListV2` |
| `account.reachout-timelock` | `fetchAccountReachoutTimelock` |
| `account.new-chat-cap` | `fetchNewChatMessageCap` |
| `account.picture-remove` | `removeProfilePicture` |
| `account.calls` | `updateCallPrivacy` |
| `account.messages` | `updateMessagesPrivacy` |
| `account.last-seen` | `updateLastSeenPrivacy` |
| `account.online` | `updateOnlinePrivacy` |
| `account.status-privacy` | `updateStatusPrivacy` |
| `account.picture-privacy` | `updateProfilePicturePrivacy` |
| `account.read-receipts` | `updateReadReceiptsPrivacy` |
| `account.group-add` | `updateGroupsAddPrivacy` |
| `account.disappearing` | `updateDefaultDisappearingMode` |
| `account.link-previews` | `updateDisableLinkPreviewsPrivacy` |

### Labels

| Operation | Baileys method |
| --- | --- |
| `labels.set` | `addLabel` |
| `labels.message-add` | `addMessageLabel` |
| `labels.message-remove` | `removeMessageLabel` |

### Channels

| Operation | Baileys method |
| --- | --- |
| `channels.invite-metadata` | `newsletterMetadata` |
| `channels.picture-update` | `newsletterUpdatePicture` |
| `channels.picture-remove` | `newsletterRemovePicture` |
| `channels.subscribers` | `newsletterSubscribers` |
| `channels.admin-count` | `newsletterAdminCount` |
| `channels.owner-change` | `newsletterChangeOwner` |
| `channels.demote` | `newsletterDemote` |
| `channels.messages` | `newsletterFetchMessages` |
| `channels.metadata` | `newsletterMetadata` |
| `channels.create` | `newsletterCreate` |
| `channels.rename` | `newsletterUpdateName` |
| `channels.description` | `newsletterUpdateDescription` |
| `channels.delete` | `newsletterDelete` |
| `channels.follow` | `newsletterFollow` |
| `channels.unfollow` | `newsletterUnfollow` |
| `channels.mute` | `newsletterMute` |
| `channels.unmute` | `newsletterUnmute` |
| `channels.subscribe` | `subscribeNewsletterUpdates` |
| `channels.react` | `newsletterReactMessage` |

### Business

| Operation | Baileys method |
| --- | --- |
| `business.catalog` | `getCatalog` |
| `business.collections` | `getCollections` |
| `business.order-details` | `getOrderDetails` |
| `business.product-create` | `productCreate` |
| `business.product-update` | `productUpdate` |
| `business.product-delete` | `productDelete` |
| `business.profile-update` | `updateBussinesProfile` |
| `business.cover-update` | `updateCoverPhoto` |
| `business.cover-remove` | `removeCoverPhoto` |
| `business.quick-reply-set` | `addOrEditQuickReply` |
| `business.quick-reply-remove` | `removeQuickReply` |

### Calls

| Operation | Baileys method |
| --- | --- |
| `calls.link` | `createCallLink` |
| `calls.reject` | `rejectCall` |

## Capability limits

- Core Baileys emits call signaling, can reject a call, and can request a call-link token. Placing, answering and carrying media use the separate `baileys-voip` integration. The bridge includes core signaling only. [Core calls](https://baileys.wiki/advanced/calls) · [VoIP overview](https://baileys.wiki/calls/overview)
- The linked account’s WhatsApp permissions and server rollout determine what actually works. Group and channel administration require the corresponding roles, and commerce operations require applicable business account capabilities. Interactive rendering varies by client. In particular, ordinary linked-device template messages can be invisible to recipients. [Groups](https://baileys.wiki/features/groups) · [Interactive messages](https://baileys.wiki/messaging/interactive-messages)
- Some protocol shapes and toolkit functions have no general-purpose account action. The bridge does not expose arbitrary binary nodes, custom MEX/USync queries, raw protobuf sends, internal sync/repair/Signal methods, stored credentials or explicit logout over HTTP. The pairing endpoints expose only temporary challenges during recovery.
- Some upstream features still have no bridge wrapper. Examples include raw native-flow variants, poll voting via protocol messages, event editing/cancellation, and redistribution/import of group history bundles. A Baileys protobuf or helper appearing in source does not guarantee WhatsApp accepts the action. The registry can add typed wrappers as needed without changing request routing or subscriptions. [Baileys API reference](https://baileys.wiki/_llms/en/api-reference.txt)
- Webhook delivery uses one bounded HTTP attempt per event. Oversized events and events arriving at the concurrency limit are dropped. See [`../queue.md`](../queue.md) for processing and recovery.
