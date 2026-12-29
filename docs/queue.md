# Phase 2 — Queue and retries

**Read when:** changing event intake, retry behavior, dead-letter handling or the receipt
Durable Object.
**Source of truth:** this page for the Phase 2 contract; [`status.md`](status.md) for deployment
state; [`bridge.md`](bridge.md) for the signature the bridge produces.

## Design

```text
Bridge (Phase 1)
  → signed POST /events
  → Cloudflare ingress Worker (verify, bound, validate, enqueue raw bytes)
  → Queue
  → consumer Worker
      → durable receipt in the receipt Durable Object
      → normalise and hand the event to Phase 3 over the WORK service binding
      → ack only when Phase 3 durably owns the job (or no binding exists)
```

The queue is the first durable owner. The bridge may drop an event before the queue accepts
it; there is no local outbox. Once accepted, Cloudflare owns retries and retention.

## Early handoff for AI mentions

After a successful enqueue, live ingress uses `waitUntil` to normalize signed upserts.
For the first chunk containing a possible AI mention with a session, ingress records
the same full-envelope digest as the consumer. Only a new receipt starts an immediate
private Work handoff. Work owns trigger validation, previews, admission and effects.
The HTTP response does not wait for Work. The ordinary consumer always processes
every chunk and owns acknowledgment, retries and recovery. A candidate can therefore
have two receipt deliveries even without a Queue retry.

At 500 single-message events/day, even if all match, allow up to 500 extra private
Work requests, 500 receipt RPCs and 500 duplicate counter updates. An overlapping
job can add a job RPC and a history insert attempt. At 25 seconds per job RPC and
128 MiB, 175 admitted jobs add up to about 547 GB-s. Allow roughly 5,000 extra
indexed D1 row reads and up to 500 session refresh attempts. The same admission
and job IDs keep AI, reaction and reply budgets unchanged. No new Queue messages,
retained payloads or external network calls are required.

## Intake contract

The ingress Worker exposes `POST /events`:

1. Read at most **120 KiB** of raw UTF-8 bytes with a streaming cap.
2. Verify the HMAC over the exact bytes using the lowercase hex key as UTF-8 text:
   `v1.<timestamp>.<event-id>.<raw body>`.
3. Require a ten-digit Unix-seconds timestamp within ±300 seconds, a UUID header event ID,
   and a 64-character lowercase hex signature.
4. Require the header event ID to equal the body `id`.
5. Validate `version: 1`, the event name, the envelope and the per-event shape below.
6. Await `env.WHATSAPP_EVENTS.send(raw)`; return `202` only after the queue accepts the
   message. Return `503` on enqueue failure.

Enqueued bytes are the signed bytes, unmodified. The queue message limit is **128 KB**; the
120 KiB bridge cap leaves room for the envelope and any Queue metadata. Never enqueue a
parsed copy as well.

### Envelope

Exactly these keys are accepted; unknown top-level keys are rejected so a signed body cannot
smuggle history, credentials or media wrappers past the event name:

| Field | Rule |
| --- | --- |
| `version` | `1` |
| `id` | UUID grammar. The bridge uses v4; the legacy archive shadow derives v8 IDs, so the version nibble is not restricted. |
| `event` | One of the accepted events below. |
| `receivedAt` | Positive safe integer (milliseconds). |
| `sessionId` | Optional non-empty string, at most 128 characters. The legacy shadow omits it. |
| `data` | Required; shape per event. |

Baileys objects inside `data` may carry additional protocol fields; required identity fields
are validated and unknown protobuf fields are allowed. The body cap bounds them.

### Accepted events

| Event | `data` shape | Item count |
| --- | --- | --- |
| `messages.upsert` | Object with exactly `messages`, `type`, optional `requestId`. `type` must be `notify`; `messages` is a non-empty array; each item has a `key` with a non-empty `id`; `message`, when present, is an object or `null`. | `messages.length` |
| `messages.update` | Non-empty array of `{key, update}`: key with non-empty `id`; `update` object (may contain `message: null` for a revoke). | array length |
| `messages.delete` | Exactly one form: `{keys: [{id, ...}, ...]}` with at least one key, or `{jid: string, all: true}`. Both forms together, an empty key list or extra fields are rejected. | `keys.length`, or `1` for the all-by-JID form |
| `messages.reaction` | Non-empty array of `{key, reaction}`: key with non-empty `id`; `reaction` object. `reaction.text` may be absent, `null` or a string (empty/`null` is a removal); a nested actor `reaction.key` is validated when present. | array length |
| `message-receipt.update` | Non-empty array of `{key, receipt}`: key with non-empty `id`; `receipt` object, with optional string `userJid` (inside the receipt, as Baileys emits it). | array length |

The key check requires a non-empty `id` (at most 512 characters), allows nullable
`remoteJid`/`participant`/`fromMe` and the LID alias fields, and allows extra key fields. An
empty string in an optional identity field is treated as absent; the handoff emits `null` for
it, so the Phase 3 effect key matches the shape where Baileys omits the field.

`connection.update` is **not** accepted in this rollout. The bridge redacts it, but many
updates carry only `{}` and Phase 2 has no use for the metadata; accepting it would add a
queue round trip and a receipt for no effect. Add it with a dedicated metadata validator when
Phase 3 needs it.

Rejected by name, with `400 unknown_event`: `creds.update`, pairing/QR material,
`messaging-history.set`, `messages.media-update` (media ciphertext and IV), `chats.*`,
`contacts.*`, `groups.*`, calls, newsletters and every other bridge event. A recursive key
check also rejects the known carriers of media bytes, history payloads, pairing material and
credentials: `mediaData`, `qr`, `historySync`,
`protocolMessage.historySyncNotification`, `protocolMessage.appStateSyncKeyShare`,
`pairingEphemeralKeyPair`, `advSecretKey`, `noiseKey`, `signedIdentityKey`, `signedPreKey`,
`registrationId`, `rootKey`, `appStateSyncKey` and `accountSignatureKey`, wherever they are
nested inside an accepted event. Ordinary message content, media descriptors and small
thumbnails are allowed. This is a field-name denylist over a 120 KiB authenticated body, not
a content classifier: it blocks the named Baileys branches and the size cap bounds everything
else. Do not add payload inspection in the intake path.

### HTTP responses

| Status | Meaning |
| --- | --- |
| `202` | Queue accepted the raw bytes. Body is empty. |
| `400` | Invalid JSON or envelope, unknown event, invalid event shape, forbidden nested material, or header/body ID mismatch. |
| `401` | Missing/bad signature, timestamp outside ±300 seconds, or malformed event-ID header. |
| `413` | Body exceeds 120 KiB. |
| `503` | Intake is unconfigured (missing/malformed secret) or the queue send failed. |
| `404` / `405` | Wrong path / method. |

## Consumer contract

The live consumer uses a zero-second batch timeout so an isolated trigger
does not wait for another event. Up to five queued events can still arrive together.
At 500 events/day, expect up to 500 consumer invocations before retries, already
included in the one-batch-per-event estimate below. Queue operations are unchanged.

The consumer is event-agnostic:

1. Parse the queue bytes with the same validator as intake.
2. Compute SHA-256 over the exact queue bytes.
3. Ask the receipt Durable Object to record `{id, digest, event, itemCount}`.
4. After the durable receipt, normalise the event and hand it to Phase 3 over the optional
   `WORK` service binding (see [Phase 3 handoff](#phase-3-handoff)). A missing binding keeps
   the previous receipt-only behavior.
5. Ack only when the receipt is `recorded`/`duplicate` **and** every handoff chunk reports
   `accepted: true`. Retry a receipt conflict, a malformed body, a failed receipt write or a
   failed/unaccepted handoff. A `work_incomplete` handoff asks the broker for a 30-second
   delay, because a live job lease can be holding the work. A `pi_resource_budget` handoff
   keeps the fixed reason and delays its next attempt by one hour to avoid rapid retries.
6. After the fourth attempt the broker moves the message to the dead-letter queue; log
   `event_retry_exhausted` but do not claim the transfer happened.
7. Do no AI, tool, media or reply work. That is Phase 3.

`MAX_DELIVERY_ATTEMPTS = 4` matches the deployed `max_retries = 3` (one initial attempt plus
three retries); a unit test keeps the constant and all three Wrangler configs in sync. Batch
items are independent; delivery can duplicate or reorder messages. Malformed queue bytes are
poison: they get only the bounded broker retries and no downstream work.

## Durable Object receipt

One SQLite Durable Object, `QueueReceipts`, named `queue-test`:

- Table `receipts(seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, digest TEXT NOT
  NULL, message_count INTEGER NOT NULL, event TEXT NOT NULL, deliveries INTEGER NOT NULL)`.
- `message_count` is the physical item-count column carried over from the upsert-only
  release; `event` defaults to `messages.upsert` and `deliveries` to `1`.
- A transaction returns `recorded`, `duplicate` (same digest) or `conflict` (different
  digest for the same ID). A duplicate increments a content-free counter, so a redelivery is
  visible without storing a second row; a conflict changes nothing.
- A conflict retries, then dead-letters.
- Retains the latest **1,000 receipts**, trimmed by `seq`.
- Deduplication is bounded by that window: once an ID is evicted, a delayed redelivery can be
  recorded again. Phase 3 still needs effect deduplication by session + message key.
- Schema setup is additive and idempotent. On a live upsert-only table it runs
  `ALTER TABLE receipts ADD COLUMN event TEXT NOT NULL DEFAULT 'messages.upsert'` and the same
  for `deliveries`; existing `seq`, `event_id`, `digest` and `message_count` values are kept.
  A previous Worker release can still insert after the migration, and `record(id, digest,
  count)` plus `hasReceipt(id)` remain on the Durable Object for rolling deploy and rollback.
- SQLite cursors are lazy in the Durable Object: every migration and write must read its
  cursor (`.toArray()`), or the statement does not run. Unit tests reproduce this laziness.
- `GET /receipts/:id` reads `{id, recorded, event, items, deliveries}` behind the caller
  token. It is a content-free diagnostic route, not a public API, and returns `no-store`.

This proves bounded receipt deduplication at intake, not exactly-once processing: a repeat is
still enqueued and the consumer discards it only while its receipt is retained. It is **not**
an event log and does not run application work.

## Observability

The Worker emits one structured JSON line per outcome, using an allowlist of scalar fields:
`at`, `name`, `items`, `bytes`, `code`, `status`, `attempt`. It never logs event IDs, session
IDs, JIDs, message content, headers, tokens or exception text.

| Line | When |
| --- | --- |
| `event_accepted` | After the queue accepted the bytes (`name`, `items`, `bytes`). |
| `event_rejected` | Every intake rejection, with a fixed code and HTTP status. |
| `event_delivered` | Receipt recorded. |
| `event_duplicate` | Same digest under a retained ID. |
| `event_conflict` / `receipt_failed` | Retryable consumer outcomes. |
| `work_handoff_failed` | The normalized handoff was rejected or the work Worker was unreachable; the queue message is retried. Carries only a fixed code and status. |
| `event_retry_exhausted` | Final attempt; the broker is expected to move it to the DLQ. |
| `queue_message_invalid` | Queue bytes failed validation. |

Workers Logs is enabled for the live script with `invocation_logs = false`, full sampling.
Cloudflare measures ingestion as uncompressed event size including enriched attributes, not
just the serialized application line, and the free plan hard-stops at **0.5 GB/day** shared
with traces and the account's other observability products. A live queue event measured about
0.6 KB for a 200-byte payload; at roughly 1 KB per ingested event, a fetch plus a consumer line
per event puts 200,000 log events/day near 200 MB (about 40% of the allowance). The 70% working
stop is about 350,000 log events/day. Current synthetic volume is a few MB/day. Re-check the
account's observability usage before traffic approaches that stop line, and lower
`head_sampling_rate` rather than accepting dropped or overage logs.

## Phase 3 handoff (implemented 2026-12-13)

- The only queue is `chat-assist-whatsapp-events`. Cloudflare Queues allows **one consumer
  Worker per queue**, so Phase 2's `queue()` handler performs the handoff itself after the
  durable receipt. There is no second queue, second consumer or extra queue operation.
- Phase 2 creates the normalized envelope in `handoff.ts`:
  - `version`, original `envelopeId`, event, `receivedAt`, `sessionId`, `itemCount` and items.
  - Items carry the full WhatsApp key, `kind: "text" | "unsupported"`, text capped at 2,000
    characters and the message timestamp. For possible AI triggers (`/@(?:ai|assist)/i`) on
    `messages.upsert`, Queue also forwards optional `senderContactName` and `chatTitle` from
    the message object (never `pushName`). Each value strips control characters, collapses
    whitespace, trims and caps at 120 UTF-16 code units (surrogate-pair safe).
    `senderContactName` is omitted when `fromMe` is `true`. Invalid, empty or non-string
    metadata values are omitted safely without rejecting the message; chunks are packed
    without metadata first and metadata is attached per chunk only if it stays within the
    60 KiB cap, so metadata never shifts chunk boundaries, envelope IDs, or effect keys, and
    never causes `too_large` or `too_many_items`. Metadata is never logged or used in model
    inputs. This adds zero Queue, DO, D1 or network operations. Roll out Work before Queue
    (because older Work rejects unknown item keys), then Bridge.
  - An upsert is split into chunks of at most **5 items and 60 KiB** of encoded JSON. Chunk 0
    keeps the original ID; later chunks use a deterministic UUID-shaped SHA-256 of
    `<id>:chunk:<index>`, so a retry produces the same IDs and Phase 3's envelope marker
    deduplicates them. A delivery is bounded to **8 chunks / 40 items**; a larger upsert is
    rejected as `too_many_items` before any chunk is sent, so no sibling is stranded.
  - A non-upsert event or an ineligible item is sent with no items (or `unsupported`), so the
    envelope marker still accounts for the delivery. No media, history or credentials cross.
  - The encoded envelope is capped at 60 KiB; a single item that cannot fit is a permanent
    handoff failure.
- The work client posts to the internal `/v1/handoff` path over the `WORK` service binding,
  with a 25-second timeout, a 60 KiB request cap and an 8 KiB response cap. Only a fixed
  allowlist of codes may reach a log line.
- The consumer acks only after every chunk returns HTTP 2xx with `accepted: true`. A non-2xx,
  an unreadable body, `accepted: false` or an unreachable Worker is retried; after the broker
  limit it reaches the DLQ. A failed chunk does not stop later chunks: all chunks are attempted,
  the failure is recorded once, and the whole delivery retries. Already-admitted chunks replay
  their stored outcome, so the retry is idempotent. A payload validation failure
  (`invalid_shape`/`too_large`) is still a retry, not a silent drop; the same bytes will fail
  again and dead-letter.
- With no `WORK` binding, the consumer keeps today's receipt-only behavior and returns the
  same `recorded`/`duplicate` result.
- Phase 3 deduplicates effects, not envelopes. A redelivery of one state transition must be a
  no-op; a later, distinct transition must not be swallowed by envelope-level dedup. This
  slice implements the `messages.upsert` effect only: `session + full message key`. The other
  event identities below remain the target contract.
  - `messages.update`: session + key + the update's own timestamp/version. Successive edits
    are ordered states (latest wins), not one deduplicated upsert.
  - `messages.delete`: session + key. The all-by-JID form has no message key, so apply a
    session + `remoteJid` deletion epoch/timestamp and tombstone every message at or before
    it; a late message with an earlier timestamp stays deleted.
  - `messages.reaction`: session + target key + reactor identity + reaction timestamp/ordinal.
    Add, remove and re-add are state transitions; only the same transition is idempotent.
  - `message-receipt.update`: session + target key + recipient `userJid` + receipt
    type/timestamp. Receipts from different recipients or at different stages are separate
    state.
  The full message key is `key.remoteJid`, `key.fromMe`, `key.id`, `key.participant` and the
  LID alias fields when present. Do not use a single `session + key + event name` key: it
  would collapse repeated edits, reaction toggles and per-recipient receipts.
- A missing or stale session is reconciled, not executed. The legacy archive shadow omits
  `sessionId`, carries a deterministic v8 ID and has no message content; Phase 3 records the
  envelope and skips it as `session_missing`.
- Envelope receipts only deduplicate an exact redelivery while the ID is inside the 1,000-row
  window. The Phase 3 job table is the effect-level guard for a new envelope ID carrying the
  same message.

## Fault behavior

Covered by unit tests in `worker/queue-test/*.test.ts`:

| Fault | Result |
| --- | --- |
| Bad signature, stale timestamp, malformed ID, header/body mismatch, oversized body | `401` / `401` / `401` / `400` / `413`; nothing enqueued |
| Unknown event or invalid event shape | `400`; nothing enqueued |
| Forbidden nested media, history or credential material | `400`; nothing enqueued |
| Exact duplicate delivery | `202`; one retained receipt; duplicate acknowledged and counted; one handoff |
| Conflicting bytes under a retained ID | Retried on each attempt, then expected in the DLQ |
| Receipt write failure | Retried; fourth attempt logs exhaustion |
| Malformed queue body | Retried without downstream work; fourth attempt logs exhaustion |
| Work handoff returns non-2xx or `accepted: false` | Queue message retried; no ack until Phase 3 durably owns the job |
| Work Worker unreachable / binding missing | Unreachable is retryable and dead-letters; a missing binding keeps receipt-only behavior |
| Oversized or invalid handoff envelope | Retried as a handoff failure, then dead-lettered; no partial admission |
| Chunked upsert (6–40 items) | Each chunk has a stable ID and fits 60 KiB; a retry is one envelope, not duplicate jobs |
| Upsert over 40 items or 8 chunks | Rejected as `too_many_items` before any handoff, then dead-lettered |
| Batch with one failed item | Siblings still recorded and acknowledged |
| SQLite file closed and reopened | Receipt and duplicate/conflict behavior survives |
| Legacy upsert-only table | Additively migrated; old row and old RPC shape still work |
| Lazily evaluated SQL cursor | Migration and writes still execute |

The prior hosted smoke (upsert path, 2026-12-13) exercised real Queue retries, the DLQ and a
restart. This release reuses that ack/retry/DLQ path and adds the generalized validators and
receipt columns; it was not re-run as a hosted harness deployment.

Live proof on 2026-12-13, against the queue Worker with
signed synthetic events:

```text
POST /events messages.upsert          202, receipt event=messages.upsert items=2
POST /events messages.update          202, receipt event=messages.update items=1
POST /events messages.delete (keys)   202, receipt event=messages.delete items=2
POST /events messages.delete (all)    202, receipt event=messages.delete items=1
POST /events messages.reaction        202, receipt event=messages.reaction items=1
POST /events message-receipt.update   202, receipt event=message-receipt.update items=1
exact duplicate of one envelope       202, same receipt, deliveries 1 -> 2
invalid shape / unknown event         400 / 400
nested history-sync notification      400
bad signature / stale timestamp       401 / 401
header-body mismatch                  400
oversized body                        413
previous-release receipt              200, event=messages.upsert items=1 (defaulted by migration)
```

## Live routes

The deployed `chat-assist-event-queue` serves:

| Route | Purpose |
| --- | --- |
| `POST /events` | Signed intake for the five accepted events. |
| `GET /link/v1/status` | Authenticated relay to the bridge status. |
| `POST /link/v1/operations/<name>` | Authenticated relay to the read-only operation allowlist. |
| `GET /receipts/:id` | Authenticated, content-free receipt lookup. |
| `POST /bridge/v2/archive` | Legacy rollback shadow; metadata-only. |

The mutation surface is **not** on this public fetch. It is a named entrypoint,
`WorkRelayEntrypoint`, reachable only through the Phase 3 `RELAY` service binding. `POST
/work/v1/operations/messages.text`, `POST /work/v1/operations/messages.react` or `POST /work/v1/operations/groups.create` on the
workers.dev URL returns `404`; the entrypoint then requires the work token, mutation gate,
session and idempotency key.

Callers authenticate with `Authorization: Bearer HMAC-SHA-256("v1.caller", WEBHOOK_KEY ??
WEBHOOK_SECRET)`. The bridge's `LINK_URL` opens the WSS at `/link`; the hello token is offered
as the `v1.hello.<hmac>` subprotocol and checked before the relay allocates a socket.
Operations must send `X-Bridge-Session-Id`; the relay forwards it unchanged so a stale caller
gets `409 session_changed`. Missing session returns `428`. The relay caps four pending calls,
times out at 20 seconds, rejects responses over 300 KiB and binds each pending call to the
socket that received it.

The mutation entrypoint is not a wider public surface. It additionally requires
`x-work-caller: HMAC-SHA-256("v1.work", secret)`, a valid `Idempotency-Key` (16–128 characters
from the safe alphabet), and `RELAY_MUTATIONS_ENABLED === "true"`. Only three operations pass
admission: `messages.text`, `messages.react` and `groups.create`. The public `/link` path denies any mutation
even when the gate is on. The relay protocol forwards the same `Idempotency-Key` to the
bridge link frame; the bridge validates it before calling the operation.

## Limits and cost

Cloudflare Queues on Workers Free includes **10,000 operations/day** and 24-hour retention.
Each write, read or delete counts per 64 KB block; retries consume more operations. A normal
small delivery uses write + read + delete. Budget roughly:

- ~3,333 small deliveries/day, or
- ~1,666 two-block deliveries/day,

before retries, dead-letter and other workloads. The 70% stop line is about **2,333 small
deliveries/day** or **1,166 two-block deliveries/day**. At 500 small events/day the queue
uses about 1,500 operations (15%), one Worker fetch and one consumer batch per event, one DO
request, and well under 1 MB of DO storage.

The Phase 3 handoff adds **no queue operation**: it is one service-binding fetch inside the
existing consumer delivery. It adds one `chat-assist-work` Worker request per chunk (one per
envelope up to five items and at most eight chunks per delivery), one D1 job write per effect
and, when replies are enabled, one relay request per send attempt. A `groups.create` tool call
is one internal work Worker request plus one private relay request and one D1 usage write; it
is not a queue path. The worst-case Phase 3 estimate is in
[`worker.md`](worker.md#pi-free-tier-projection) and the current caps are in
[`worker.md`](worker.md#budgets-and-free-tier). Keep the account on Workers Free for a
zero-cost rollout and verify current limits at rollout.

## Local run

```sh
cd worker/queue-test
npm ci
npm run typecheck
npm test
```

Prototype:

```sh
( umask 077; test -e .dev.vars || printf 'WEBHOOK_KEY=%s\n' "$(openssl rand -hex 32)" > .dev.vars )
npx wrangler dev --local --ip 127.0.0.1 --port 8790
```

Fault harness:

```sh
test_dir=$(mktemp -d)
printf 'WEBHOOK_KEY=%s\nHARNESS_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$test_dir/fixture.env"
npx wrangler dev -c wrangler.harness.toml --local --ip 127.0.0.1 --port 8798 \
  --persist-to "$test_dir/data" --env-file "$test_dir/fixture.env"
```

In a second shell, run `node --env-file="$test_dir/fixture.env" harness-run.ts
http://127.0.0.1:8798`.

## Rollback

The receipt schema is additive and the old Durable Object RPC methods still exist, so a
Worker rollback preserves receipts. The new consumer talks to the new RPC shape, so deploy the
Worker and its Durable Object class together; the old Worker → new DO direction is supported,
the new consumer → old DO direction is not. The old consumer cannot parse the newly accepted
event types: before rolling back, stop producers/subscriptions for `messages.update`,
`messages.delete`, `messages.reaction` and `message-receipt.update`, keep the current consumer
attached until the queue drains, then redeploy the previous Worker. Do not detach the consumer
first, or unprocessed events sit in the queue until retention expires. Already-queued new
events that reach an old consumer dead-letter rather than being recorded. See
[`deployment.md`](deployment.md).

To disable Phase 3 without rolling back the queue code, redeploy the queue Worker with the
`WORK` binding removed. The consumer returns to receipt-only behavior; `chat-assist-work` and
its additive D1 tables can be left in place or removed. Do not remove the binding after the
queue has started retrying handoffs without draining it: keep the consumer attached until the
queue settles, or those messages will exhaust their retries.

## Gaps

- `connection.update` and every event outside the five above are rejected.
- Phase 3 creates jobs only for live text upserts. Updates, deletes, reactions and receipts
  are recorded as envelope markers and acknowledged but do not change job state.
- No AI tools, context retrieval, conversation memory, media or long-context history.
- No real-chat allowlist workflow; the committed allowlist is empty and replies are gated off.
- No automatic reconciliation of `reconcile` jobs or delivery confirmation beyond the bridge
  200 response.
- The bridge → queue hop is lossy.
