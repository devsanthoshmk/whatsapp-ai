# Chat Assist WhatsApp bridge

The [bridge](../bridge/) runs one Baileys 7.2.1 socket on Node 22. The Worker owns agent logic, durable chat history, search, and bulk media retrieval. The bridge stores linked-device credentials, protocol keys, up to 256 recent protocol retry lookup entries, including PN/LID aliases, webhook subscriptions and mutation receipts. SQLite payloads use AES-256-GCM. Record identifiers and timestamps remain visible to the OS user. Set a dedicated state key and keep it separate from the database.

## Local use

From `bridge/`, run `npm ci --omit=optional`, `npm run typecheck`, `npm test`, and `npm audit --omit=optional`. The tests cover request validation, subscription changes, redacted session events, bounded media downloads, idempotency across reopen, encrypted SQLite state, and signed single-attempt callbacks. They use synthetic data and do not open a WhatsApp session.

To use an approved real account, create a private state directory and three independent 32-byte hex secrets using `openssl rand -hex 32`. Set `STATE_KEY_FILE`, `BRIDGE_TOKEN_FILE` and `WEBHOOK_KEY_FILE` to files containing the respective keys. For local use the corresponding environment variables without `_FILE` also work. Set `STATE_DIRECTORY` to the private state directory. Keep credentials, SQLite files and QR codes out of logs, captures and Git.

A fresh bridge starts with `state: "operator_required"`. Link it through the authenticated pairing API described in the [Worker implementation handoff](bridge-worker-handoff.md). Local terminal pairing remains available with `npm start -- --pair` and opens no HTTP listener. Use one process per state directory.

For normal operation set configuration as follows, then run `npm run build` and `npm start`. The test command also builds the TypeScript sources.

```dotenv
PORT=8788
BRIDGE_ALLOWED_EVENTS=messages.upsert,messages.update,messages.delete,messages.reaction
BRIDGE_EVENTS=messages.upsert
WEBHOOK_URL=https://your-worker.workers.dev/whatsapp/events
```

With a webhook configured, an omitted `BRIDGE_ALLOWED_EVENTS` allows the bearer to select any catalog event. Set it explicitly to grant a smaller event scope. An empty value grants no events. `BRIDGE_EVENTS` seeds the initial subscription set, which defaults to empty. After initialization the encrypted database is authoritative. A narrower operator allowlist is applied on startup and removes disallowed active subscriptions. Configure the webhook URL and signing key before the Worker can subscribe. The allowed destination is operator-configured HTTPS, with `http://127.0.0.1:<port>` accepted for local tests. The API listens on IPv4 loopback.

## Worker contract

Send `Authorization: Bearer <BRIDGE_TOKEN>` on every request. The authenticated `GET /v1/status` returns `{state,sessionId,webhook}`. Connection states are `operator_required`, `pairing`, `connecting`, `open`, `close`, and `closing`. `webhook` is null when delivery is unconfigured. Webhook counters include `inFlight`, `accepted`, `failed` and `dropped` and reset with the process. Every registered action is available to the authenticated Worker. `GET /v1/operations` lists its JSON input schema and mutation flag. This release rejects the obsolete `BRIDGE_OPERATIONS` and `BRIDGE_DRAIN_ONLY` settings at startup. Remove them and enforce end-user action authorization in the Worker. Use `POST /v1/operations/<name>` with an `application/json` body.

The [capability reference](bridge-capabilities.md) maps every operation to its Baileys method and lists event schemas and upstream limits. The operation registry generates the exact request schemas at runtime. For example, `messages.text` takes `{"jid":"<user-or-group-jid>","text":"hello"}`, with an optional `quote` message key to reply. Use original JIDs and message keys from events, including alternate PN/LID fields when present. A successful send returns `{"result":{"key":{...}}}`. Other operations return `{"result":<Baileys result>}` or `{"result":null}` for void. Results from bulk queries can include per-item statuses. HTTP 200 confirms that the bridge completed the call. Check WhatsApp receipts or other events for later delivery or state changes.

### Event subscriptions

| Request | Response |
| --- | --- |
| `GET /v1/subscriptions` | `{"webhookConfigured":true,"available":[{"event":"messages.upsert","allowed":true,"subscribed":false}, ...]}` |
| `PUT /v1/subscriptions/:event` | `{"event":"messages.upsert","subscribed":true}` |
| `DELETE /v1/subscriptions/:event` | `{"event":"messages.upsert","subscribed":false}` |

PUT and DELETE take no body and are idempotent. Use the same bearer authentication as operations. The bridge validates the exact event name and operator allowlist, commits the new set to encrypted SQLite, then updates the live filter. Changes work while WhatsApp is offline and survive restarts. Subscriptions apply when Baileys exposes an event to the bridge. There is no replay on subscribe. Unsubscribing prevents new delivery attempts. Already in-flight requests can still arrive.

### Operation requests

For a mutation, send a unique 16–128 character `Idempotency-Key` (for example, a UUID), reuse it with an identical body for retries, and stop retrying if the bridge returns `outcome_unknown`. Completed responses are retained for seven days. A key with different input returns HTTP 409. A new request arriving before connection readiness returns 503 and can be retried with the same key. Completed mutations can replay their saved receipt while disconnected. Indeterminate operations stay reserved for manual investigation. Presence and history requests also require keys because they trigger WhatsApp traffic. Keep Workers' application-level effects idempotent independently. A relink rotates the session ID, clears WhatsApp credentials and the message cache, and preserves existing command IDs so an old retry cannot replay across accounts. Send `X-Bridge-Session-Id` with every operation. The header is required once a session ID exists. An upgraded session that reports `sessionId: null` accepts `legacy` or omission.

| Status | Error codes and meaning |
| --- | --- |
| 400 | `invalid_json`, `invalid_input`, `idempotency_key_required`, `invalid_image` |
| 401 | `unauthorized` |
| 403 | `event_disabled` |
| 404 | `unknown_event`, `unknown_operation`, `message_not_cached`, `invite_not_cached`, `pairing_not_found` |
| 409 | `webhook_unconfigured`, `history_subscription_required`, `idempotency_conflict`, `outcome_unknown` on retry, `session_changed`, `pairing_unavailable` |
| 413 | `body_too_large` above 352 KiB, or `media_too_large` on download |
| 415 | `json_required` |
| 428 | `session_required` |
| 500 | `bridge_error` |
| 502 | `upstream_error`, `response_too_large`, or `outcome_unknown` on an initial mutation |
| 503 | `whatsapp_unavailable`, `busy` at four concurrent operations, `command_store_full`, `image_processor_unavailable` |

Errors have the JSON shape `{"error":"<code>"}`. Upstream errors remain private. A completed mutation above the 16 KiB durable receipt cap yields `{"result":null,"resultOmitted":true}` and stores that receipt. Read responses have a separate 256 KiB cap.

### Signed webhook delivery

The Worker receives HTTP POST with a UTF-8 JSON body containing `version`, `id`, `event`, `receivedAt` (bridge publish time in Unix milliseconds), optional `sessionId`, and `data`. Read the raw bytes and verify HMAC-SHA-256 using the lowercase hex `WEBHOOK_KEY` **as UTF-8 text**. Verify the lowercase hex signature in `X-Bridge-Signature` over `v1.<timestamp>.<event-id>.<raw body>`. The other headers are `X-Bridge-Timestamp` (Unix seconds) and `X-Bridge-Event-Id`. Use Web Crypto verification, require a fresh timestamp (for example ±300 seconds), and confirm that header and body IDs agree. Await durable acceptance by the [event log](event-log-plan.md) or a configured Cloudflare Queue before returning 2xx. WhatsApp itself may re-emit a message under a new event ID. Deduplicate event effects and distinguish live `notify` events from appended history and `fromMe` messages.

The bridge sends Baileys event batches as emitted, including message upserts and history, using Baileys BufferJSON. On-demand history requires subscribing to `messaging-history.set` and uses the oldest key and Unix timestamp in milliseconds. Full startup history is disabled. Delivery is best effort with one attempt, eight concurrent requests, a ten-second timeout and a 120 KiB body limit. There is no delivery order guarantee. Failed, oversized and saturated events are counted and discarded. Remove `BRIDGE_DRAIN_ONLY`. On first startup after upgrade, the old SQLite outbox table and its pending contents are removed after state and configuration checks. A nonzero removed count is logged. Use the previous release to drain any entries you need before upgrading. See the [Cloudflare Queues handoff](bridge-queues-handoff.md).

## Maintenance and troubleshooting

Run `npm ci --omit=optional`, `npm run typecheck`, and `npm test` from `bridge/`. Use a fresh state directory to check authenticated status and discovery without a WhatsApp connection. For bug reports, record the route, HTTP status, error code, counter deltas and runtime versions. Keep account identifiers, message content, tokens and pairing challenges out of reports.

Check the upstream release with `npm view @whiskeysockets/baileys version gitHead`. Review its release diff before updating the exact npm pin and lockfile together. Run strict typing, the bridge suite and `npm audit --omit=optional` on a clean install. Review changed event payloads, auth persistence, QR and phone-code pairing, reconnect behavior, and socket action semantics. Type checking detects changes to the event catalog and typed socket signatures. Verify migration with an offline copy of encrypted state and keep a pre-upgrade copy for rollback. [Baileys documentation and release notes](https://baileys.wiki/llms.txt)

If `command_store_full` persists after completed receipts expire, investigate outstanding ambiguous mutations before clearing them. Stop the bridge and back up the database. Use SQLite to inspect `SELECT id, at FROM commands WHERE value IS NULL`. After reconciling an ID with the Worker, remove only that reviewed row using a bound parameter and retire the ID in the Worker before resuming traffic. An unresolved mutation can have been applied by WhatsApp.

## Existing GCE deployment

Use the [live inventory and IAP access instructions](deployment.md). Keep the current VM, disk, IPv6 configuration, egress guard and ledger. Stage a release under `/opt/chat-assist-bridge` with root-owned files and build with `npm run build` and stage `dist/src/` with locked production dependencies (`npm ci --omit=dev --omit=optional`, or `npm ci --omit=dev` when enabling JPEG profile, channel, or business cover updates) off-VM on a compatible Linux environment to avoid consuming the VM's egress budget. Create a system account named `chat-assist` and a private systemd state directory `/var/lib/chat-assist-bridge` owned by it. Put the dotenv-style configuration in `/etc/chat-assist-bridge/config` and the three credential files next to it, root-owned mode 0600. The [unit](../bridge/systemd/chat-assist-bridge.service) expects Node at `/usr/bin/node`, nftables at `/usr/sbin/nft`, and the existing `whatsapp-egress-guard.service`. Verify these paths and run `systemd-analyze verify` on the target. Stage the unit with `systemctl daemon-reload` before enabling it. Disable the previous service at cutover so it cannot start on reboot. Install [the egress guard drop-in](../bridge/systemd/whatsapp-egress-guard.service.d/chat-assist.conf) to retarget the existing guard’s recovery and shutdown hooks, after confirming the installed guard honors that variable.

A fresh state directory uses a new encrypted store. Any separately archived auth folder and webhook queue remain part of the previous deployment. Preserve them for rollback. Obtain authorization for any existing-session migration or new linked device before cutover. Run the pairing command as the bridge user with a privately readable temporary credential and hold the same `session.lock` via `flock`. Set `STATE_DIRECTORY=/var/lib/chat-assist-bridge` for pairing.

Configure a named Cloudflare Tunnel using IPv6 to the edge and `http://127.0.0.1:8788` as origin. Protect the hostname with an Access Service Auth policy and configure the Worker to send the Access client ID and secret along with bridge authorization. Use an existing Cloudflare zone. Verify TLS, IPv6 connectivity, Service Auth, loopback binding, and bridge authentication before enabling any write operations. Avoid opening a public GCE port. For a dedicated cloudflared service, install [the connector drop-in](../bridge/systemd/cloudflared.service.d/egress-guard.conf) to order it after the egress guard and cap its RAM. The bridge source does not provision the Tunnel. [Tunnel configuration](https://developers.cloudflare.com/tunnel/reference/run-parameters/) · [Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

Before enabling the service, verify the billing account has free capacity for the shared VM-hours, standard disk and relevant network SKU. Check that external IPv6 reaches both WhatsApp and Cloudflare and confirm the pricing tier and destinations. Inspect the current kernel egress rules, ledger, cutoff flags, and reboot behavior. Ensure both the bridge and connector are covered by the kernel quota and the old guard's service-name hooks target the intended service. A table-presence check alone does not establish that every outbound path is capped. Avoid public IPv4, NAT, paid images and disks, managed load balancers, snapshots, and paid logging. Stop rollout if eligibility or hard cutoff is uncertain. See the [research notes](bridge-research.md) for pricing and remaining checks.

For rollback, stop the new bridge and its ingress, remove the egress guard drop-in and reload systemd before restarting the previous service. Preserve both state directories and the egress ledger.

## Live validation

The local suite and independent review can run with synthetic data. For a real account, approve the account/session or new link, the exact chat and action, and any external webhook destination or subscription scope first. An initial pass can verify connection state, reconnect after restart, and a single approved self-chat send and signed callback. Measure process RSS and VM egress on the existing VM before widening event subscriptions.

### Local real-account validation

The approved linked-device test on 2026-12-11 connected and reopened after a process restart. One text was submitted to Message Yourself and Baileys returned its message key. Local process RSS after reconnect was approximately 127 MiB. No test data went to Cloudflare.

The first startup with all message upserts enabled exceeded an event persistence limit before readiness. Set `BRIDGE_LIVE_MESSAGES_ONLY=true` to accept only `notify` upserts and skip caching `append` upserts. Use this setting when the Worker only needs incoming live notifications. Baileys emits its own sends as `append`; the approved test's live-only filter skipped that event. A separate replay of the saved outgoing message verified the signed loopback webhook without a second WhatsApp send. Automatic webhook delivery from a real WhatsApp event remains unverified.
