# Phase 3 — Worker / Durable Object work

**Read when:** building the queue consumer, AI loop, context retrieval, durable state or the
reply path.
**Source of truth:** this page for the Phase 3 contract; [`status.md`](status.md) for what is
currently deployed; [`bridge.md`](bridge.md) for the bridge API; [`queue.md`](queue.md) for
intake and retries.

## Target loop

```text
Queue event
  → validate + deduplicate
  → resolve session and trigger policy
  → load durable settings/context
  → ask the bridge for more context when needed
  → run AI with bounded tools
  → compose reply
  → send through the bridge with session + idempotency
  → persist the effect
  → acknowledge the queue message
```

The consumer must be safe under redelivery, reordering and a bridge relink.

## Required components

### 1. Queue consumer

- Accept the event shape from [`queue.md`](queue.md); reject or dead-letter malformed input.
- Deduplicate by envelope ID **and** by session + WhatsApp message key.
- Distinguish live `notify` from appended history and `fromMe` messages.
- Apply per-chat policy: DM trigger, group sender allowlist, mode/tone, rate limits, daily
  spend caps.
- Acknowledge only after the durable job/effect exists.
- Bound retries; dead-letter poison events; never retry a permanent validation failure.

### 2. Durable state

Use D1 for settings, job state and short-lived conversation memory. Use a Durable Object when
you need per-chat ordering, leases or a retained event log.

- The Phase 3 schema is in `worker/migrations/`.
- `0004_purge_chat_archive.sql` clears old chat archives; D1 is not currently a chat store.
- Store outbound message IDs and idempotency keys with the effect.
- If using a DO, advance checkpoints only over a contiguous prefix of completed effects and
  use compare-and-set against the expected previous checkpoint.
- A queue redelivery must find the existing effect and acknowledge without sending again.

### 3. Bridge client

The Worker calls the bridge; the browser never does.

- Use the queue Worker's relay routes (`GET /link/v1/status`, `POST
  /link/v1/operations/<name>`) with `Authorization: Bearer HMAC-SHA-256("v1.caller",
  WEBHOOK_KEY ?? WEBHOOK_SECRET)`. This caller token is a bearer credential, not the bridge
  operator token; keep it inside the Phase 3 Worker and never in the browser. The current
  deployment derives it from the webhook key, so rotating that key also rotates relay access;
  a separate caller key is the next hardening step.
- The relay is currently read-only. Replies and other mutations need a reviewed allowlist with
  idempotency and session checks before Phase 3 can send through it.
- Keep an explicit operation allowlist; do not build an unrestricted proxy. The catalog is in
  [`reference/bridge-operations.md`](reference/bridge-operations.md).
- Send `X-Bridge-Session-Id` on every operation. Bind queued work to the session captured
  when the work was created.
- Send a stable `Idempotency-Key` for every mutation; reuse it only with an identical body.
- Treat `409 session_changed` as “reconcile, do not execute”.
- Treat `502 outcome_unknown` as indeterminate; reconcile before retrying.
- Retry `503 whatsapp_unavailable` with the same key and backoff.
- Never log tokens, phone numbers, QR/code challenges or message content.

### 4. Context retrieval

The bridge is a gateway, not an archive.

- `messages.history` requests older messages on demand (up to 25) and requires
  `messaging-history.set` to be subscribed. It is best effort and needs a linked phone.
- `groups.metadata`, `groups.list`, `contacts.lookup`, `contacts.status`, `contacts.business`
  and `contacts.picture` provide live metadata.
- `messages.media-download` returns a bounded payload (about 192 KiB) for cached messages;
  larger media must be fetched from the CDN with the descriptor and media key.
- The bridge keeps only 256 recent messages for protocol lookup. Long-context answers need a
  Cloudflare-side history store (D1/R2) or explicit on-demand history, with retention and
  access rules.
- Do not copy WhatsApp content into logs or analytics.

### 5. AI and tools

- Keep the model loop bounded (steps, tokens, time) and enforce daily free-tier caps.
- Tools must be server-side and allowlisted. The previous engine's useful shape:
  `get_chat`, `search_web`, current time/timezone, group/call metadata; plus media/audio when
  enabled.
- Never put provider keys or bridge tokens in prompts, client code or logs.
- If a tool needs WhatsApp data, call the bridge; do not open a second socket.
- Record which tools ran and the neuron/usage estimate for cost control.

### 6. Reply through the bridge

- Send via `POST /v1/operations/messages.text` (or another allowlisted operation) with
  `X-Bridge-Session-Id` and `Idempotency-Key`.
- Store the returned message key and the idempotency key with the job.
- On redelivery, replay the stored result instead of sending again.
- Check receipts/events when delivery confirmation matters; HTTP 200 only means the bridge
  completed the call.
- A relink invalidates old session commands; do not replay them into the new session.

### 7. Media

- Small media: bridge `messages.media-download` with a cache key.
- Larger media: download from WhatsApp CDN using the descriptor and media key; store in R2
  only if needed, with a retention limit.
- Verify MACs, bound bytes and time, and never trust a remote URL from message content.

## Current state

Phase 3 source is absent from this checkout, so the contract below is not implemented. See
[`status.md`](status.md) for what is deployed and which parts are missing.

## Acceptance tests

- Duplicate queue delivery produces one durable effect and one reply.
- A different envelope ID for the same WhatsApp message still deduplicates by message key.
- A transient bridge `503` retries with the same idempotency key.
- A `409 session_changed` stops execution and records the work for reconciliation.
- A poison event reaches the dead-letter queue without blocking the batch.
- A restart preserves job state and does not resend a completed reply.
- No secret, phone number, QR payload or message content appears in logs.
- Daily caps reject work cleanly before spending over the free tier.

## Boundaries

- No AI, chat archive or search on the bridge.
- No second WhatsApp socket on Cloudflare.
- No direct browser access to the bridge.
- No paid resource without explicit approval.
