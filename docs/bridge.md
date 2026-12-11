# Chat Assist WhatsApp bridge

The [bridge](../bridge/) runs one Baileys 7.2.0 socket on Node 22. The Worker owns agent logic, durable chat history, search, and inbound media retrieval. The bridge stores linked-device credentials, protocol keys, up to 256 recent protocol retry lookup entries, including PN/LID aliases, webhook deliveries awaiting acknowledgment and mutation receipts. SQLite payloads use AES-256-GCM. Record identifiers and timestamps remain visible to the OS user. Set a dedicated state key and keep it separate from the database.

## Local use

From `bridge/`, run `npm ci --omit=optional`, `npm run typecheck`, `npm test`, and `npm audit --omit=optional`. The tests exercise HTTP request validation, idempotency across reopen, encrypted SQLite state and signed HTTP callbacks with retries. They use synthetic data and do not open a WhatsApp session.

To use an approved real account, create a private state directory and three independent 32-byte hex secrets using `openssl rand -hex 32`. Set `STATE_KEY_FILE`, `BRIDGE_TOKEN_FILE` and `WEBHOOK_KEY_FILE` to files containing the respective keys. For local use the corresponding environment variables without `_FILE` also work. Set `STATE_DIRECTORY` to the private state directory. Keep credentials, SQLite files and QR codes out of logs, captures and Git.

Pair once in a private interactive terminal with `npm start -- --pair`. Scan the QR from Linked Devices on the approved phone. Pairing opens no HTTP listener and forwards no events. Keep the allowlist variables unset for this command. Use one process per state directory.

For normal operation set configuration as follows, then run `npm run build` and `npm start`. The test command also builds the TypeScript sources.

```dotenv
PORT=8788
BRIDGE_OPERATIONS=messages.text,messages.react,groups.metadata
BRIDGE_EVENTS=messages.upsert,messages.update,messages.reaction
WEBHOOK_URL=https://your-worker.workers.dev/whatsapp/events
```

Each allowlist defaults to empty. `http://127.0.0.1:<port>` is accepted for local webhook testing. The API listens on IPv4 loopback.

## Worker contract

Send `Authorization: Bearer <BRIDGE_TOKEN>` on every request. The authenticated `GET /v1/status` gives WhatsApp connection state and outbox depth. `GET /v1/operations` lists every enabled operation with its JSON input schema and mutation flag. Enable reviewed operation names from [operations.ts](../bridge/src/operations.ts). Use `POST /v1/operations/<name>` with an `application/json` body.

For example, `messages.text` accepts `{"jid":"<user-or-group-jid>","text":"hello"}`. Use the original JID and message key from webhook events. Preserve LID and phone-number alternate fields when present. A successful send returns `{"result":{"key":{...}}}`. The text endpoint disables automatic link preview fetches. Uploads accept at most 256 KiB of inline media and never accept Worker-supplied URLs or paths. Inbound events may contain media descriptors and keys so the Worker can fetch media directly. Supported operations include text, small media, polls, locations, edits, deletion, reactions, pinning, read receipts, presence, chat changes, groups, contacts, profile and privacy, channel management, and call rejection. Quote, forward and media refresh operations return HTTP 404 `message_not_cached` if the original message has left the protocol cache. Profile photo uploads require an image processing dependency and are outside this build. Raw socket methods, credentials, bulk group history redistribution, and VoIP are outside this API. The pinned set of supported calls is the operation registry.

For a mutation, send a unique 16–128 character `Idempotency-Key` (for example, a UUID), reuse it with an identical body for retries, and stop retrying if the bridge returns `outcome_unknown`. Completed responses are retained for seven days. A key with different input returns HTTP 409. A request arriving before connection readiness returns 503 and can be retried with the same key. Indeterminate operations stay reserved for manual investigation. Presence and history requests also require keys because they trigger WhatsApp traffic. Keep Workers' application-level effects idempotent independently.

The Worker receives HTTP POST with a UTF-8 JSON body containing `version`, `id`, `event`, `receivedAt` (milliseconds), and `data`. Read the raw bytes and verify HMAC-SHA-256 using the lowercase hex `WEBHOOK_KEY` **as UTF-8 text**. Verify the lowercase hex signature in `X-Bridge-Signature` over `v1.<timestamp>.<event-id>.<raw body>`. The other headers are `X-Bridge-Timestamp` (Unix seconds) and `X-Bridge-Event-Id`. Use Web Crypto verification, require a fresh timestamp (for example ±300 seconds), and confirm that header and body IDs agree. Durably record the event ID together with the event or enqueue idempotently before returning 2xx. Treat duplicate IDs as success. Each retry has a fresh signature timestamp and the same ID and bytes. WhatsApp itself may re-emit a message under a new delivery ID. Deduplicate message effects using the WhatsApp key and distinguish live `notify` events from appended history and `fromMe` messages.

See [events.ts](../bridge/src/events.ts) for event names. Upserts are delivered one message at a time. On-demand history requires both `messages.history` and `messaging-history.set` and uses the oldest key and Unix timestamp in milliseconds. History fragments carry sync metadata and a single record, followed by a metadata-only event. Full startup history is disabled. Baileys buffers and may combine some underlying events. Binary data uses Baileys BufferJSON. The outbox is FIFO, retries one event at a time, and has a 256-event limit with a 256 KiB per-event cap. A persistent non-2xx response blocks later events. On quota or persistence failure the process exits with status 78. Repair the receiver, set `BRIDGE_DRAIN_ONLY=true`, and start the service to drain existing deliveries without a WhatsApp connection or API listener. After it exits and reports zero pending events, remove that setting and restart. An event rejected at exhaustion may require reconciliation or on-demand retrieval.

## Existing GCE deployment

Use the [live inventory and IAP access instructions](deployment.md). Keep the current VM, disk, IPv6 configuration, egress guard and ledger. Stage a release under `/opt/chat-assist-bridge` with root-owned files and build with `npm run build` and stage `dist/src/` with locked production dependencies (`npm ci --omit=dev --omit=optional`) off-VM on a compatible Linux environment to avoid consuming the VM's egress budget. Create a system account named `chat-assist` and a private systemd state directory `/var/lib/chat-assist-bridge` owned by it. Put the dotenv-style configuration in `/etc/chat-assist-bridge/config` and the three credential files next to it, root-owned mode 0600. The [unit](../bridge/systemd/chat-assist-bridge.service) expects Node at `/usr/bin/node`, nftables at `/usr/sbin/nft`, and the existing `whatsapp-egress-guard.service`. Verify these paths and run `systemd-analyze verify` on the target. Stage the unit with `systemctl daemon-reload` before enabling it. Disable the previous service at cutover so it cannot start on reboot. Install [the egress guard drop-in](../bridge/systemd/whatsapp-egress-guard.service.d/chat-assist.conf) to retarget the existing guard’s recovery and shutdown hooks, after confirming the installed guard honors that variable.

The new state directory uses a fresh encrypted store. The archived auth folder and webhook queue remain part of the previous deployment. Preserve them for rollback. Obtain authorization for any existing-session migration or new linked device before cutover. Run the pairing command as the bridge user with a privately readable temporary credential and hold the same `session.lock` via `flock`. Set `STATE_DIRECTORY=/var/lib/chat-assist-bridge` for pairing.

Configure a named Cloudflare Tunnel using IPv6 to the edge and `http://127.0.0.1:8788` as origin. Protect the hostname with an Access Service Auth policy and configure the Worker to send the Access client ID and secret along with bridge authorization. Use an existing Cloudflare zone. Verify TLS, IPv6 connectivity, Service Auth, loopback binding, and bridge authentication before enabling any write operations. Avoid opening a public GCE port. For a dedicated cloudflared service, install [the connector drop-in](../bridge/systemd/cloudflared.service.d/egress-guard.conf) to order it after the egress guard and cap its RAM. The bridge source does not provision the Tunnel. [Tunnel configuration](https://developers.cloudflare.com/tunnel/reference/run-parameters/) · [Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

Before enabling the service, verify the billing account has free capacity for the shared VM-hours, standard disk and relevant network SKU. Check that external IPv6 reaches both WhatsApp and Cloudflare and confirm the pricing tier and destinations. Inspect the current kernel egress rules, ledger, cutoff flags, and reboot behavior. Ensure both the bridge and connector are covered by the kernel quota and the old guard's service-name hooks target the intended service. A table-presence check alone does not establish that every outbound path is capped. Avoid public IPv4, NAT, paid images and disks, managed load balancers, snapshots, and paid logging. Stop rollout if eligibility or hard cutoff is uncertain. See the [research notes](bridge-research.md) for pricing and remaining checks.

For rollback, stop the new bridge and its ingress, remove the egress guard drop-in and reload systemd before restarting the previous service. Preserve both state directories and the egress ledger.

## Live validation

The local suite and independent review can run with synthetic data. For a real account, approve the account/session or new link, the exact chat and action, and any external webhook destination or subscription scope first. An initial pass can verify connection state, reconnect after restart, and a single approved self-chat send and signed callback. Measure process RSS and VM egress on the existing VM before widening the allowlists.

### Local real-account validation

The approved linked-device test on 2026-12-11 connected and reopened after a process restart. One text was submitted to Message Yourself and Baileys returned its message key. Local process RSS after reconnect was approximately 127 MiB. No test data went to Cloudflare.

The first startup with all message upserts enabled exceeded an event persistence limit before readiness. Set `BRIDGE_LIVE_MESSAGES_ONLY=true` to accept only `notify` upserts and skip caching `append` upserts. Use this setting when the Worker only needs incoming live notifications. Baileys emits its own sends as `append`; the approved test's live-only filter skipped that event. A separate replay of the saved outgoing message verified the signed loopback webhook without a second WhatsApp send. Automatic webhook delivery from a real WhatsApp event remains unverified.
