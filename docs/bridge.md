# Phase 1 — WhatsApp bridge

**Read when:** changing or deploying the bridge, its event contract or its operations.
**Source of truth:** this page for the bridge contract; [`status.md`](status.md) for deployment
state; [`reference/bridge-operations.md`](reference/bridge-operations.md) for the operation
catalog.

## Scope

The bridge runs one Baileys 7.2.1 socket on Node 22. It owns the linked-device session,
filters subscribed events, signs webhook batches, exposes typed WhatsApp operations and
handles QR/phone-code pairing. It does **not** run AI, store chat history or search.

## Runtime and state

- One process per state directory; one WhatsApp socket at a time.
- State is encrypted SQLite: credentials, Signal keys, subscriptions, up to 256 recent
  messages (64 KiB each) and mutation receipts.
- AES-256-GCM with a separate `STATE_KEY`; record IDs and timestamps remain visible to the
  OS user.
- Command receipts live for seven days. An unresolved mutation stays reserved for manual
  reconciliation.
- The HTTP API binds to `127.0.0.1:8788` by default and uses bearer authentication.
- An optional outbound WSS link exposes read-only operations and the three gated mutations to the
  queue Worker without an inbound port or Tunnel.

Local use:

```sh
cd bridge
npm ci
npm run typecheck
npm test
npm run build
```

Install production dependencies on the VM with `npm ci --omit=dev` after the build.

Create a private state directory and three independent 32-byte hex secrets. Set
`STATE_KEY_FILE`, `BRIDGE_TOKEN_FILE` and `WEBHOOK_KEY_FILE`, plus `STATE_DIRECTORY`.
Keep credentials, SQLite files and QR codes out of logs, captures and Git.

```dotenv
PORT=8788
BRIDGE_ALLOWED_EVENTS=messages.upsert,messages.update,messages.delete,messages.reaction
BRIDGE_EVENTS=messages.upsert
WEBHOOK_URL=https://your-worker.workers.dev/events
LINK_URL=wss://your-worker.workers.dev/link
# Keep the relay read-only. Set true only for the reviewed mutation allowlist.
RELAY_MUTATIONS_ENABLED=false
```

`BRIDGE_ALLOWED_EVENTS` is the operator scope. Omitted or empty denies every event; list the
events the operator may subscribe to. `BRIDGE_EVENTS` seeds the initial subscription set. After first start the
encrypted database is authoritative. A first start with `BRIDGE_EVENTS` outside the allowed
set, or without `WEBHOOK_URL`, fails instead of silently widening. A fresh bridge reports
`state: "operator_required"`.

`RELAY_MUTATIONS_ENABLED` is the bridge's own relay mutation gate and defaults to false. While
false, the outbound link refuses all allowlisted mutations even when the queue's gate is on.
A request for one of those known mutations is then `403 mutations_disabled`; an operation
outside the allowlist is `403 operation_not_allowed`. Turning it on exposes only
`messages.text`, `messages.react` and `groups.create`; every other mutation, media download and pairing stays on
the loopback bearer API.

## Worker contract

Send `Authorization: Bearer <BRIDGE_TOKEN>` on every request. All responses are
`Cache-Control: no-store`.

| Endpoint | Behavior |
| --- | --- |
| `GET /v1/status` | `{state, sessionId, webhook, link}`. Connection states: `operator_required`, `pairing`, `connecting`, `open`, `close`, `closing`. `webhook` is null or `{inFlight, accepted, failed, dropped}`; counters reset with the process. `link` is null or `{connected, lastError}`. |
| `GET /v1/operations` | Every operation with its JSON input schema and `mutation` flag. |
| `POST /v1/operations/<name>` | Execute one operation. JSON body; additional properties rejected; runtime cross-field checks apply. |
| `GET /v1/subscriptions` | Webhook configuration and per-event `allowed` / `subscribed` state. |
| `PUT/DELETE /v1/subscriptions/:event` | Idempotent subscribe/unsubscribe; persisted; no body. |

For `messages.text`, the bridge generates the WhatsApp ID before sending. It uses
`3EB0CA55A157` followed by 28 random hexadecimal digits. Work uses this reserved
format to skip outgoing echoes even if they arrive before the operation returns.

Example: `POST /v1/operations/messages.text` with
`{"jid":"<user-or-group-jid>","text":"hello"}`. A success returns
`{"result":{"key":{...}}}`. A void operation returns `{"result":null}`. HTTP 200 means the
bridge completed the call; delivery receipts arrive later as events.

`groups.list` accepts optional `limit` (1–200) and `offset` and returns a sorted slice of the
group map. Without them it returns every group, which can exceed the 256 KiB response cap on a
large account. Use `groups.metadata` for one group instead.

### Idempotency and session

- Mutations require `Idempotency-Key` (16–128 characters). Reuse the same key and body for
  retries; a different body with the same key returns `409 idempotency_conflict`.
- A new request before connection readiness returns `503 whatsapp_unavailable` and can be
  retried with the same key.
- Completed receipts can replay while disconnected. An `outcome_unknown` result must be
  reconciled manually; do not blindly retry.
- Send `X-Bridge-Session-Id` with every operation once a session ID exists. An upgraded
  session that reports `sessionId: null` accepts `legacy` or omission.
- A relink rotates the session ID and clears old credentials/cache. A `409 session_changed`
  means queued work from the old session must be reconciled, not executed.

### Errors

| Status | Codes |
| --- | --- |
| 400 | `invalid_json`, `invalid_input`, `idempotency_key_required`, `invalid_image` |
| 401 | `unauthorized` |
| 403 | `event_disabled`, `operation_not_allowed` |
| 404 | `unknown_event`, `unknown_operation`, `message_not_cached`, `invite_not_cached`, `pairing_not_found` |
| 409 | `webhook_unconfigured`, `history_subscription_required`, `idempotency_conflict`, `outcome_unknown`, `session_changed`, `pairing_unavailable` |
| 413 | `body_too_large` (above 352 KiB) or `media_too_large` |
| 415 | `json_required` |
| 428 | `session_required` |
| 500 | `bridge_error` |
| 502 | `upstream_error`, `response_too_large`, initial `outcome_unknown` |
| 503 | `whatsapp_unavailable`, `busy` (four concurrent operations), `command_store_full`, `image_processor_unavailable` |

Errors are `{"error":"<code>"}`. Upstream errors stay private. A completed mutation above the
16 KiB receipt cap returns `{"result":null,"resultOmitted":true}`. Read responses cap at
256 KiB.

### Operator alert recipient guard

The alert header `*Chat Assist operator alert*` is reserved for
[Work operator alerts](worker.md#operator-alerts). At send time the bridge checks
the active socket’s own phone identity, removing its device suffix for comparison.
Text sends, edits and cached text forwards with this header may target only the
exact canonical self-chat phone JID. A destination alias, a group, a mismatched
number or an unavailable phone identity yields `403 operation_not_allowed`.
The response includes no account or alert details. New alert text sends and edits
disable link previews. The check uses the current socket identity without extra
network calls or storage.

## Signed webhook delivery

Each subscribed Baileys batch becomes one HTTP `POST` with a UTF-8 JSON body:

```json
{ "version": 1, "id": "<uuid>", "event": "messages.upsert",
  "receivedAt": 1700000000000, "sessionId": "<optional>", "data": { } }
```

Headers: `X-Bridge-Timestamp` (Unix seconds), `X-Bridge-Event-Id`, `X-Bridge-Signature`.
The signature is HMAC-SHA-256 over `v1.<timestamp>.<event-id>.<raw body>` using the lowercase
hex `WEBHOOK_KEY` as UTF-8 text. Verify the exact raw bytes, the header/body ID match, and a
fresh timestamp (for example ±300 seconds). Await durable acceptance by the queue before
returning 2xx.

Delivery is best effort: one attempt per batch, eight in flight, ten-second timeout, 120 KiB
UTF-8 body cap. Oversized, failed and saturated batches are counted and discarded. There is
no local outbox and no replay. WhatsApp may re-emit the same message under a new event ID, so
consumers must deduplicate effects by session + message key.

The event catalog is exhaustive against the pinned Baileys map (34 names), including
`messages.upsert`, updates, deletes, reactions, receipts, history, chats, contacts, groups,
calls, labels, newsletters and connection events. The delivery shapes and operation mappings
are in [`reference/bridge-operations.md`](reference/bridge-operations.md).

For `messages.upsert` batches with `type: "notify"`, the bridge attaches optional
`senderContactName` and `chatTitle` directly onto a shallow copy of each message whose
first 2,000 text characters match a possible AI trigger (`/@(?:ai|assist)/i`) in an ordinary
DM or group (`@s.whatsapp.net`, `@lid`, `@g.us`). Values come strictly from bounded,
session-local, in-memory LRU caches populated by existing Baileys events (no extra network
calls, no SQLite persistence, cleared on session change/relink and restart):

- Contact cache (512 entries) and LID↔PN maps (512 entries each): populated only from
  `contacts.upsert`/`contacts.update` `name` (never `notify`/pushName, `verifiedName`, or
  `username` fallback) plus LID mappings from `contacts.*`, `lid-mapping.update`, and
  `messaging-history.set.lidPnMappings`. `messaging-history.set.contacts` is ignored because
  Baileys merges `displayName` and `username` into `name`.
- Group subject cache (128 entries): populated from `groups.upsert`/`groups.update`
  `subject`, group `chats.upsert`/`chats.update`/`messaging-history.set.chats` `name`, and
  already-fetched `groupMetadata` responses during `sendMessage`.
- For DMs, `chatTitle` is the saved peer contact name and `senderContactName` matches it only
  when `fromMe` is not `true`. For groups, `chatTitle` is the cached group subject and
  `senderContactName` is the saved participant name only when `fromMe` is not `true`.
- Values strip control characters, collapse whitespace, trim, and cap at 120 UTF-16 code
  units (surrogate-pair safe). Empty or unavailable fields are omitted. If attaching
  metadata would push a batch over the 120 KiB webhook cap, `webhook.publish` falls back to
  the un-enriched batch instead of dropping it. Old consumers ignore these extra message
  fields; no new webhook subscriptions are required.
- Cost impact: zero extra network calls, Queue operations, disk writes or logs; RAM is
  bounded under roughly 256 KiB and worst-case JSON overhead stays under ~1.4 KiB per trigger
  message within the existing 120 KiB body cap.

## Outbound link (Worker → bridge)

`LINK_URL` opens one outbound WSS connection from the bridge to the queue Worker, so the
Worker can reach the loopback API without an inbound port, Tunnel or Access policy. The bridge
offers the hello token as the `v1.hello.<hmac>` WebSocket subprotocol; the Worker verifies it
before allocating any socket. It then sends
`{"type":"hello","token":"<hmac>","sessionId":...,"state":...}` and expects `{"type":"ready"}`
within 10 seconds. The token is HMAC-SHA-256 over `v1.hello` keyed by `WEBHOOK_KEY` (or
`WEBHOOK_SECRET` when only that is set on the queue Worker).

The relay may call `GET /v1/status`, the read-only operations listed in
`bridge/src/link.ts` (mirrored in `worker/queue-test/relay-protocol.ts`) and exactly three
mutations: `messages.text`, `messages.react` and `groups.create`. All three mutations also require the bridge gate
`RELAY_MUTATIONS_ENABLED=true`, an `Idempotency-Key` and `X-Bridge-Session-Id`; only the queue
Worker's named `WorkRelayEntrypoint` supplies them, and its own `RELAY_MUTATIONS_ENABLED` gate
must be on too. A disabled gate on either side reports `mutations_disabled`; an operation
outside the allowlist reports `operation_not_allowed`. Every other mutation, media download,
pairing and subscription change is not exposed. Operations carry `X-Bridge-Session-Id`; the
relay forwards the caller's expected session unchanged, so a call queued before a relink fails
with `409 session_changed` instead of reading the new account.
At most four calls are pending, each times out after 20 seconds, and a response over 300 KiB
is rejected. Reconnect backoff is 1–30 seconds; a handshake error, socket error, send failure
or missing `ready` frame schedules another attempt. A relay outage does not stop the WhatsApp
socket or signed webhook delivery. The tokens are static bearer values: rotate the key and
restart both sides to revoke old holders; there is no key version in a live socket. The caller
contract and authentication are in [`queue.md`](queue.md).

## Pairing and recovery

The Worker owns the user-facing recovery page, authentication and rate limiting. The bridge
exposes only the server-to-server endpoints:

1. `GET /v1/status` to detect `operator_required` and read the session ID.
2. `POST /v1/pairing` with `{"method":"qr"}` or
   `{"method":"code","phone":"15551234567"}`. `202` returns
   `{id, method, state, expiresAt}`. One attempt; 30-second start throttle; two-minute timeout;
   `409 pairing_unavailable` while connected or cooling down.
3. `GET /v1/pairing/:id` about every two seconds. States: `starting`, `waiting`,
   `connecting`, `linked`, `failed`, `expired`, `cancelled`. A transient `qr` or `code`
   appears only while waiting. Render the QR locally; never put challenges in URLs, storage,
   logs or analytics.
4. `DELETE /v1/pairing/:id` to cancel an unconfirmed attempt. `204` on success; a confirmed
   link cannot be cancelled.

A confirmed link restarts the socket and preserves subscriptions. A relink replaces auth and
protocol cache and assigns a new session ID. Show completion only after `linked` and a fresh
status of `open`.

## Live testing

The receiver simulates a Worker on loopback without WhatsApp calls or persistence:

```sh
cd bridge
npm run build
node dist/test/live-receiver.js          # port 8789 by default
```

Point `WEBHOOK_URL` at `http://127.0.0.1:8789/events`, subscribe to the events under test,
and compare `/counts` with the bridge's webhook counters. Use a separate approved test
account for inbound actions. Do not widen subscriptions on a real account without explicit
approval.

## Limits and known gaps

- No local delivery queue; events can be lost before Cloudflare accepts them.
- Recent message cache is 256 entries, not a chat archive.
- Saved contact names and group subjects are volatile, bounded session-local caches
  (512 contacts, 128 groups, 512 LID↔PN pairs each); names are omitted until Baileys emits
  them in the current process session, and `messaging-history.set.contacts` is skipped to
  avoid mislabeling `displayName`/`username`.
- Media download through the bridge is bounded to about 192 KiB and 15 seconds.
- One socket; starting a pairing attempt replaces the previous connection.
- The relay exposes only `messages.text`, `messages.react` and `groups.create` as gated mutations. Every other
  mutation still needs a reviewed allowlist entry, idempotency and a session check.
- Deployment steps are in [`deployment.md`](deployment.md); current deployed state is in
  [`status.md`](status.md).
