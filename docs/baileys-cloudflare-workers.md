# Baileys on Cloudflare Workers

Live tests ran on the temporary `whatsapp-baileys-demo` Worker on 2026-12-11.
The production `whatsapp-ai-worker` deployment is separate. See the
[demo API reference](../demo/baileys-worker/API.md) for routes and the
[deployment inventory](deployment.md) for access and cleanup.

## Verified in the live demo

| Capability | Result |
| --- | --- |
| Pairing and reconnect | Paired by QR, then stopped and reopened the WhatsApp socket with saved credentials and no new QR. Also reconnected after redeploying the Worker. |
| Shared session and storage | HTTP requests reached one Durable Object. SQLite stored credentials, Signal keys, contact and chat records, and an archive of message metadata and plain text. Archived messages remained readable while the socket was disconnected. |
| Incoming messages and initial sync | The Worker received live message events. The initial pairing synced 10,034 historical messages, and the Worker saw 727 chats during that test. The SQLite archive was added later. |
| Contact and group lookup | Found a contact by name, checked a phone number through Baileys, listed 158 participating groups, filtered groups by name, and fetched group metadata by ID. Contact search covers records available in the local archive. |
| Chat browsing and older history | Retrieved and paginated messages by chat ID. An on-demand request for 10 older self-chat messages returned 9. All 10 archived self-chat messages remained readable during a controlled disconnect. |
| Outbound messaging | Sent and retrieved a self-chat text over HTTP. The Worker also sent a labeled group test message, quoted it in a reply, reacted to it, and included a mention of the linked account in a group message. |
| Group updates | Observed a `groups.update` event. Changed the group description, checked it through WhatsApp, then restored and verified the original description. |

## Failed in the live demo

Changing who can edit group information returned an error reported as code 500.
The original permission remained in place. The test did not establish the cause.

## Expected behavior and open tests

| Capability | Expectation and remaining test |
| --- | --- |
| Incremental ingestion and queue processing | Live message events can be used as input to a Cloudflare Queue for AI processing. Test enqueueing, retries, deduplication, and messages sent while the socket is offline. In the proposed bridge design, verify whether the notification contains a message ID or payload the Worker can resolve. |
| History across other chats | Baileys can submit the same on-demand request for a chat with a usable message anchor. Test it across direct chats and groups. The self-chat result leaves full-history coverage and the oldest retrievable message unverified. |
| Other outbound operations | Editing, deleting, and additional message types are candidates because the session can already send encrypted messages. Each operation still needs a live test for permissions and delivery. |
| Media | Uploads and downloads need separate tests. Thumbnail generation and transcoding may depend on Node filesystem APIs, native modules, or executables. |
| Other group administration | Test participant changes, membership approvals, and posting permissions individually in a test group. The description update establishes one successful write operation. |
| Long-running connection | Test eviction, redeploys, and network loss with automatic reconnect. Saved credentials survived a restart during the demo. The outbound WhatsApp WebSocket must be re-established when its Durable Object instance is replaced. |

## Runtime adaptations

The demo pinned Baileys 7.2.0, enabled Node.js compatibility, and fetched the
current WhatsApp Web protocol version when connecting. Its build imported the
Baileys core WASM as a Workers module, adapted WebSocket transport to the Workers
API, and adjusted protobuf string encoding after an encryption attempt failed.
Review these adaptations and rerun the smoke test when upgrading Baileys or
changing the Workers compatibility date.

- [Baileys upstream](https://github.com/WhiskeySockets/Baileys)
- [Baileys history sync](https://github.com/WhiskeySockets/docs/blob/main/advanced/history-sync.mdx)
- [Cloudflare Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
