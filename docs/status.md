# Implementation status

**Read when:** you need the current built/deployed state before choosing work.
**Source of truth:** this page. Phase contracts are in [`bridge.md`](bridge.md),
[`queue.md`](queue.md) and [`worker.md`](worker.md).

**Last verified:** 2026-12-13.

## Headline

The new bridge is **linked and `open`** on the VM and is now the only WhatsApp socket; the old
service is disabled. The queue Worker serves the signed `/events` ingress and a session-bound
read-only WebSocket relay that has executed real operations against the linked account. No
live incoming event has been observed yet, and the Phase 3 consumer is still missing. The
end-to-end target is roughly **half built**.

## Phase scorecard

| Phase | Built | Live | Main gap |
| --- | --- | --- | --- |
| 1. Bridge | ~95% | ~90% | Linked and serving; live incoming event not observed yet |
| 2. Queue | ~85% | ~75% | Five signed events and relay deployed; consumer only writes receipts |
| 3. Work | ~10–15% | ~10% | No queue consumer, AI loop or reply path |

## Production path today

```text
WhatsApp
  ↕
VM: chat-assist-bridge.service (active, linked, state open)
  → outbound WSS /link → BridgeLink relay
  → GET /link/v1/status and read-only operations through the relay
  → signed POST /events (messages.upsert subscribed)

VM: whatsapp-baileys.service (installed, disabled, inactive; rollback only)
  → POST /bridge/v2/archive (legacy path, not used)

chat-assist-event-queue
  ├─ /events → queue → receipt Durable Object
  └─ /bridge/v2/archive → whatsapp-ai-worker (legacy shadow)
```

The new bridge is the only socket. `messages.upsert` is subscribed, but delivery remains best
effort and the `notify` filter can skip or coalesce events, so no incoming event is guaranteed
to arrive; none has been observed since linking.

## What exists

### Phase 1 — bridge

- One Baileys 7.2.1 socket, Node 22, systemd unit, reconnect and auth persistence.
- Encrypted SQLite for credentials, keys, subscriptions, recent messages and mutation
  receipts.
- 34-event catalog checked against the pinned Baileys map; per-event subscriptions and
  operator allowlist.
- Signed webhook batches: HMAC-SHA-256, 120 KiB cap, eight in flight, ten-second attempt,
  best effort, no local outbox.
- 149 typed operations with idempotency and session checks.
- QR/phone-code pairing and relink.
- Bounded media download through the bridge.
- Outbound WSS relay with a read-only allowlist, hello-token admission, four pending calls,
  a 20-second call timeout, a 300 KiB response cap and 1–30-second reconnect backoff.
- `sharp` installed on the VM; the three image operations are available.

Verified on 2026-12-13:

```text
npm --prefix bridge run typecheck   pass
npm --prefix bridge test            13/13 pass
```

Live on the VM: `chat-assist-bridge.service` is enabled, active, linked and `open`;
`link.connected: true`; RSS ~75 MiB, with no restarts. On 2026-12-13 the phone-code pairing succeeded on the
first attempt, one self-chat (loopback) text send returned `200`, and the relay executed
`account.privacy` with `200`. This is loopback evidence, not a remote-recipient send.
`groups.list` without a slice returns `502 response_too_large` for this account; the operation
now accepts `limit`/`offset`. After the relay update, the bridge reconnected on its own and the
relay rejected missing and stale sessions (`428`/`409`). The old `whatsapp-baileys.service` is
disabled and inactive.

A real-account local test on 2026-12-12 covered incoming text, reply, edit, delete, reaction
add/remove, a bio change and signed callbacks. Two callbacks dropped during initial
connection and none during controlled tests. View-once download was not established.

### Phase 2 — queue

- Signed `/events` intake for five events: `messages.upsert` (`notify` only),
  `messages.update`, `messages.delete`, `messages.reaction` and `message-receipt.update`.
  Exact-byte HMAC, ±300 s clock window, header/body event-ID match and a 120 KiB streaming cap.
- Strict envelope: unknown top-level keys fail with `400`; a recursive key scan rejects media
  bytes, QR/pairing material, history dumps and credential material nested inside an accepted
  event. `creds.update`, history, media-update, calls and every other event name are rejected.
- Producer waits for queue acceptance before returning `202`.
- Event-agnostic consumer: parses with the same validator, records `{id, digest, event, item
  count}` in the receipt Durable Object, and retries conflicts, malformed bytes or failed
  writes up to the broker limit before the dead-letter queue.
- Receipt table stores the event name and a redelivery counter, deduplicates by envelope ID and
  retains the latest 1,000 rows. The schema change was applied additively to the live table;
  the previous release's RPC shape still works for rollback.
- Read-only relay (`/link`) to the bridge with hello-token admission before socket allocation
  and a caller session bound to every operation; plus an authenticated receipt lookup.
- Structured, content-free JSON log lines for accepted, rejected, delivered, duplicate,
  conflict, failed and retry-exhausted outcomes. Workers Logs is enabled with
  `invocation_logs = false` on the free plan (0.5 GB/day hard stop).

Verified on 2026-12-13:

```text
npm --prefix worker/queue-test run typecheck   pass
npm --prefix worker/queue-test test            43/43 pass
./scripts/check.sh                             bridge 13/13, queue 43/43
```

Live proof on 2026-12-13 against `https://chat-assist-event-queue.sanpro.workers.dev`, with
signed synthetic events:

```text
POST /events messages.upsert          202; receipt event=messages.upsert items=2
POST /events messages.update          202; receipt event=messages.update items=1
POST /events messages.delete (keys)   202; receipt event=messages.delete items=2
POST /events messages.delete (all)    202; receipt event=messages.delete items=1
POST /events messages.reaction        202; receipt event=messages.reaction items=1
POST /events message-receipt.update   202; receipt event=message-receipt.update items=1
exact duplicate envelope              202; same receipt, deliveries 1 -> 2, still one row
invalid shape / unknown event         400 / 400
nested history-sync notification      400
bad signature / stale timestamp       401 / 401
header-body mismatch                  400
oversized body                        413
previous-release receipt              200; event=messages.upsert items=1 deliveries=1
GET /link/v1/status                   200, state open, link.connected true
anonymous relay call                  401
non-allowlisted operation             403
operation without session             428
operation with stale session          409
operation with current session        200 (account.privacy)
```

The prior hosted fault smoke (2026-12-13) covered auth, duplicate, transient
`429/500/503/504/507`, persistent `400/507`, and interruption after a durable receipt but
before acknowledgment. This release keeps that ack/retry/DLQ path; the new suite re-covers it
locally and the live run proves the generalized intake and receipt schema against the deployed
Queue and Durable Object.

### Phase 3 — work

- Not present in this checkout. `worker/wrangler.toml` points at `src/index.ts`, but
  `worker/src/` is absent.
- The previous AI engine is in git history and still deployed as `whatsapp-ai-worker`
  (Gemini, Workers AI, agent tools, web search, D1 jobs, short memory). It uses the old
  pull-job flow (`/bridge/v2/jobs/*`) and does not consume the queue.
- The deployed Worker reports AI enabled, but its stored connection state is from
  2026-12-10 and its last daily counters show no ingested events and no AI usage. It is
  idle.
- The queue Worker exposes a read-only relay; there is still no Phase 3 consumer, AI loop,
  durable history or reply path. (The receipt consumer is Phase 2.)

## Live resources

| Resource | Name | State |
| --- | --- | --- |
| GCP VM | `whatsapp-baileys-vm`, `us-central1-a` | RUNNING; new bridge active and linked; old service disabled |
| Cloudflare Worker | `whatsapp-ai-worker` | Deployed; old AI engine; idle |
| Cloudflare Worker | `chat-assist-event-queue` | Deployed; `/events`, `/link`, `/receipts`, legacy archive, receipt consumer |
| Queue | `chat-assist-whatsapp-events` | 24 h retention, batch 5, 3 retries |
| Dead-letter | `chat-assist-whatsapp-events-dlq` | No consumer |
| D1 | `whatsapp-ai-db` | Schema present; chat archive disabled/purged |
| Durable Object | `chat-assist-event-queue_QueueReceipts` | Receipts only |
| Durable Object | `chat-assist-event-queue_BridgeLink` | Hibernating relay for one bridge socket |

Exact account IDs, queue IDs, paths and commands are in the git-ignored
`docs/local/ENVIRONMENT.md`.

## Blockers

1. **No live inbound event yet.** The bridge is linked and `messages.upsert` is subscribed,
   but no incoming message has produced a signed `/events` delivery; the receipt table still
   holds only synthetic test rows.
2. **No Phase 3 consumer.** The queue consumer writes receipts only. No AI, tools, context or
   reply.
3. **Read-only relay.** Replies and other mutations are not exposed. Phase 3 needs a reviewed
   mutation allowlist with idempotency and session checks.
4. **No app source.** Phase 3 cannot be built or deployed from this checkout.
5. **No durable context.** D1 has no chat archive; the bridge caches only 256 recent
   messages. Long-context answers are not possible yet.
6. **Lossy hop.** The bridge can drop events before the queue accepts them. Retries start
   after acceptance.

## Next steps

1. Observe one real incoming message and confirm the webhook counter and a new receipt row.
2. Add the Phase 3 consumer, the mutation allowlist and the reply path.
3. Add durable history/search and media retrieval before expecting useful long-context
   answers.
4. Re-run the queue smoke test with the queue as the only path, then remove the legacy
   shadow route and delete the old bridge's auth state.
