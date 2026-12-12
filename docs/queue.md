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

The prototype currently accepts only `messages.upsert` with `type: "notify"` and a valid
message key. Other events in the bridge catalog need their own validation before intake.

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
- A conflicting body for a retained ID retries, then dead-letters.

This proves idempotent intake. It is **not** an event log and does not run application work.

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

The harness does not exhaust Cloudflare CPU, memory or quota, and does not send WhatsApp
messages or call AI.

## Live route and current limitation

The deployed `chat-assist-event-queue` currently uses the legacy archive ingress
`POST /bridge/v2/archive`:

- Verifies the legacy `X-Webhook-Timestamp` and `X-Webhook-Signature` with a five-minute
  window and a 32 KiB cap.
- Forwards the request to the old application Worker.
- Only after upstream success enqueues a **metadata-only** event: deterministic ID,
  timestamp, `messages.upsert` / `notify` and a synthetic message key.
- The consumer writes a receipt and acknowledges.

That route is a shadow of the old path. It omits chat, sender and content, so it cannot drive
AI. The new bridge's full-envelope `/events` ingress is local-prototype only and is not
deployed.

## Limits and cost

Cloudflare Queues on Workers Free currently includes **10,000 operations/day** and 24-hour
retention. Each write, read or delete counts per 64 KB block; retries consume more operations.
A normal small delivery uses write + read + delete. Budget roughly:

- ~3,333 small deliveries/day, or
- ~1,666 two-block deliveries/day,

before retries, dead-letter and other workloads. Keep the account on Workers Free for a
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

- Full `/events` ingress is not deployed.
- Only `messages.upsert` / `notify` is accepted; no updates, reactions, deletes, history or
  receipts.
- The live queue carries metadata only.
- The consumer does no AI, tools, context, media or reply work.
- No effect-level idempotency yet; the receipt DO deduplicates envelopes only.
- The bridge → queue hop is lossy.
