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

Local use:

```sh
cd bridge
npm ci --omit=optional
npm run typecheck
npm test
npm run build
```

Create a private state directory and three independent 32-byte hex secrets. Set
`STATE_KEY_FILE`, `BRIDGE_TOKEN_FILE` and `WEBHOOK_KEY_FILE`, plus `STATE_DIRECTORY`.
Keep credentials, SQLite files and QR codes out of logs, captures and Git.

```dotenv
PORT=8788
BRIDGE_ALLOWED_EVENTS=messages.upsert,messages.update,messages.delete,messages.reaction
BRIDGE_EVENTS=messages.upsert
WEBHOOK_URL=https://your-worker.workers.dev/events
```

`BRIDGE_ALLOWED_EVENTS` is the operator scope; omitted means the bearer may select any
catalog event. `BRIDGE_EVENTS` seeds the initial subscription set. After first start the
encrypted database is authoritative. A fresh bridge reports `state: "operator_required"`.

## Worker contract

Send `Authorization: Bearer <BRIDGE_TOKEN>` on every request. All responses are
`Cache-Control: no-store`.

| Endpoint | Behavior |
| --- | --- |
| `GET /v1/status` | `{state, sessionId, webhook}`. Connection states: `operator_required`, `pairing`, `connecting`, `open`, `close`, `closing`. `webhook` is null or `{inFlight, accepted, failed, dropped}`; counters reset with the process. |
| `GET /v1/operations` | Every operation with its JSON input schema and `mutation` flag. |
| `POST /v1/operations/<name>` | Execute one operation. JSON body; additional properties rejected; runtime cross-field checks apply. |
| `GET /v1/subscriptions` | Webhook configuration and per-event `allowed` / `subscribed` state. |
| `PUT/DELETE /v1/subscriptions/:event` | Idempotent subscribe/unsubscribe; persisted; no body. |

Example: `POST /v1/operations/messages.text` with
`{"jid":"<user-or-group-jid>","text":"hello"}`. A success returns
`{"result":{"key":{...}}}`. A void operation returns `{"result":null}`. HTTP 200 means the
bridge completed the call; delivery receipts arrive later as events.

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
| 403 | `event_disabled` |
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
- Media download through the bridge is bounded to about 192 KiB and 15 seconds.
- One socket; starting a pairing attempt replaces the previous connection.
- Deployment steps are in [`deployment.md`](deployment.md). The new bridge is not deployed on
  the VM yet; see [`status.md`](status.md).
