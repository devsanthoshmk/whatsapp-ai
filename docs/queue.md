# Phase 2 — Queue and retries

**Read when:** changing event intake, retry behavior, dead-letter handling or the receipt
Durable Object.
**Source of truth:** this page for the Phase 2 contract; [`status.md`](status.md) for deployment
state; [`bridge.md`](bridge.md) for the signature the bridge produces.

## Design

```text
Bridge (Phase 1)
  → signed POST /events
  → Cloudflare ingress Worker (verify, bound, enqueue raw bytes)
  → Queue
  → consumer Worker
      → durable receipt / effect
      → ack, retry or dead-letter
```

The queue is the first durable owner. The bridge may drop an event before the queue accepts
it; there is no local outbox. Once accepted, Cloudflare owns retries and retention.

## Intake contract

For the new bridge, the ingress Worker exposes `POST /events`:

1. Read at most **120 KiB** of raw UTF-8 bytes with a streaming cap.
2. Verify the HMAC over the exact bytes using the lowercase hex key as UTF-8 text:
   `v1.<timestamp>.<event-id>.<raw body>`.
3. Require a fresh timestamp (for example ±300 seconds) and that the header event ID equals
   the body `id`.
4. Validate `version: 1`, the event name, the envelope shape and the allowed event set.
5. Await `env.WHATSAPP_EVENTS.send(raw)`; return `202` only after the queue accepts the
   message. Return `503` on enqueue failure.
6. Keep signing secrets in Worker secrets. Do not enqueue credentials, pairing challenges,
   or data the consumer does not need.

The queue message limit is **128 KB**. The bridge caps at 120 KiB, so do not add large
parsed copies or metadata. Enqueue the raw body once, not both parsed and raw.

The prototype currently accepts only `messages.upsert` with `type: "notify"`, a non-empty
`messages` array and a non-empty `key.id` on every message. Other events in the bridge catalog
need their own validation before intake.

## Consumer contract

- Deduplicate by envelope ID for exact redelivery, and by session + WhatsApp message key for
  effects that can repeat under a new envelope ID.
- Acknowledge only after the effect and its checkpoint are durable.
- Acknowledge a duplicate only after confirming its durable receipt.
- Retry transient failures; route persistent failures to the dead-letter queue.
- Delivery can duplicate or reorder messages. Do not depend on queue order.
- A delayed message from an older session must be reconciled, not executed against the
  current WhatsApp link.
- Do not log payloads. Log event type, counters and error codes only.

Recommended batch settings (currently deployed): batch 5, one-second wait, three retries,
dead-letter queue, 24-hour retention.

## Durable Object receipt

The prototype consumer uses one SQLite Durable Object, `QueueReceipts`, named
`queue-test` / `chat-assist-event-queue`:

- Table `receipts(seq, event_id UNIQUE, digest, message_count)`.
- A transaction returns `recorded`, `duplicate` or `conflict`.
- Retains the latest 1,000 receipts.
- Deduplication is bounded by that window: once an ID is evicted, a delayed redelivery can be
  recorded again. Phase 3 still needs effect deduplication by session + message key.
- A conflicting body for a retained ID retries, then dead-letters.
- `GET /receipts/:id` reads the receipt behind the caller token for verification.

This proves bounded receipt deduplication at intake, not exactly-once processing: a repeat is
still enqueued and the consumer discards it only while its receipt is retained. It is **not** an
event log and does not run application work.

## Fault behavior (verified)

The local and hosted harness covered:

| Fault | Result |
| --- | --- |
| Bad signature, stale timestamp, mismatched ID, oversized body | `401` / `400` / `413`; nothing enqueued |
| Exact duplicate | `202`; one durable receipt; duplicate acknowledged |
| Transient `429`, `500`, `503`, `504`, `507` | Retried once, then acknowledged with a receipt |
| Persistent `400`, `507` | Four delivery attempts, then dead-letter |
| Receipt written, throw before ack | Redelivered; duplicate detected; acknowledged |
| Mixed batch with one interrupted item | Sibling redelivered; each event still had one receipt |
| Restart with the same local state | Receipts survived; duplicate still acknowledged |
| Live signed `POST /events` (2026-12-13) | `202`; one receipt; repeat and re-signed duplicate still one row |
| Live bad signature / mismatched ID / unsupported event | `401` / `400` / `400`; nothing enqueued |

The harness does not exhaust Cloudflare CPU, memory or quota, and does not send WhatsApp
messages or call AI.

## Live routes

The deployed `chat-assist-event-queue` serves:

| Route | Purpose |
| --- | --- |
| `POST /events` | Full-envelope signed intake. Deployed and verified 2026-12-13. |
| `GET /link/v1/status` | Authenticated relay to the bridge status. |
| `POST /link/v1/operations/<name>` | Authenticated relay to the read-only operation allowlist. |
| `GET /receipts/:id` | Authenticated receipt lookup for one event ID. |
| `POST /bridge/v2/archive` | Legacy rollback shadow; metadata-only. |

`/events` accepts only `messages.upsert` / `notify`, validates the envelope and enqueues the
exact raw bytes. The bridge's `LINK_URL` opens the WSS at `/link`; the hello token is offered as
the `v1.hello.<hmac>` subprotocol and checked before the relay allocates a socket. Callers
authenticate with `Authorization: Bearer HMAC-SHA-256("v1.caller", WEBHOOK_KEY ??
WEBHOOK_SECRET)` and may only reach `GET /v1/status` plus the read-only allowlist in
`relay-protocol.ts`. Operations must send `X-Bridge-Session-Id`; the relay forwards it
unchanged so a stale caller gets `409 session_changed`. Missing session returns `428`. The
relay caps four pending calls, times out at 20 seconds, rejects responses over 300 KiB and
binds each pending call to the socket that received it. See [`bridge.md`](bridge.md) for the
bridge side.

`GET /receipts/:id` is a diagnostic route, not a public API. It returns `{id, recorded}` for
one envelope ID and uses the same caller token.

The legacy archive route still forwards to the old application Worker and enqueues a synthetic
metadata-only event. It is a rollback shadow, not the new path.

## Limits and cost

Cloudflare Queues on Workers Free currently includes **10,000 operations/day** and 24-hour
retention. Each write, read or delete counts per 64 KB block; retries consume more operations.
A normal small delivery uses write + read + delete. Budget roughly:

- ~3,333 small deliveries/day, or
- ~1,666 two-block deliveries/day,

before retries, dead-letter and other workloads. The 70% stop line is about **2,333 small
deliveries/day** or **1,166 two-block deliveries/day**. Keep the account on Workers Free for a
zero-cost rollout. Verify current pricing and limits at rollout.

The alternative SQLite Durable Object event log (Kafka-style offsets, consumer checkpoints,
leases) was designed but is **not built**. Build it only if retained replay and independent
consumer offsets are required; otherwise the managed queue is simpler.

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

## Gaps

- Only `messages.upsert` / `notify` is accepted; no updates, reactions, deletes, history or
  receipts.
- The relay allowlist is read-only; replies and other mutations are not exposed yet.
- The consumer does no AI, tools, context, media or reply work.
- No effect-level idempotency yet; the receipt DO deduplicates envelopes only.
- The bridge → queue hop is lossy.
