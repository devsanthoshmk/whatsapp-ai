# Implementation status

**Read when:** you need the current built/deployed state before choosing work.
**Source of truth:** this page. Phase contracts are in [`bridge.md`](bridge.md),
[`queue.md`](queue.md) and [`worker.md`](worker.md).

**Last verified:** 2026-12-13.

## Headline

The bridge and queue plumbing are built and tested. The Worker/Durable Object consumer that
does the actual work — AI, tools, context retrieval and reply through the bridge — is not in
this checkout. The end-to-end target is roughly **half built**.

## Phase scorecard

| Phase | Built | Live | Main gap |
| --- | --- | --- | --- |
| 1. Bridge | ~90% | ~55% | New bridge not installed on the VM; WhatsApp relink pending |
| 2. Queue | ~60% | ~25% | New `/events` ingress not deployed; consumer only writes receipts |
| 3. Work | ~10–15% | ~10% | No queue consumer, no bridge client, no AI/reply path |

## Production path today

```text
WhatsApp
  ↕
VM: old whatsapp-baileys.service (still active)
  → POST /bridge/v2/archive
  → chat-assist-event-queue (deployed)
      ├─ forwards the archive request to whatsapp-ai-worker
      └─ enqueues metadata-only events → receipt Durable Object
```

The new bridge (`bridge/`) is not running on the VM. The queue is a shadow of the old archive
path, not the main event path. No production event currently flows through
queue → AI → bridge → WhatsApp.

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

Verified on 2026-12-13:

```text
npm --prefix bridge run typecheck   pass
npm --prefix bridge test            9/9 pass
```

A real-account local test on 2026-12-12 covered incoming text, reply, edit, delete, reaction
add/remove, a bio change and signed callbacks. Two callbacks dropped during initial
connection and none during controlled tests. View-once download was not established.

### Phase 2 — queue

- Signed `/events` intake for `messages.upsert` / `notify`, exact-byte HMAC, clock window,
  event-ID match and a 120 KiB streaming cap.
- Producer waits for queue acceptance before returning `202`.
- Consumer with three retries, dead-letter queue and a SQLite Durable Object receipt table.
- Hosted smoke passed nine scenarios: auth, duplicate, transient `429/500/503/504/507`,
  persistent `400/507`, and interruption after a durable receipt but before acknowledgment.
- Deployed: `chat-assist-event-queue`, `chat-assist-whatsapp-events`,
  `chat-assist-whatsapp-events-dlq`.

Verified on 2026-12-13:

```text
npm --prefix worker/queue-test run typecheck   pass
npm --prefix worker/queue-test test            9/9 pass
```

### Phase 3 — work

- Not present in this checkout. `worker/wrangler.toml` points at `src/index.ts`, but
  `worker/src/` is absent.
- The previous AI engine is in git history and still deployed as `whatsapp-ai-worker`
  (Gemini, Workers AI, agent tools, web search, D1 jobs, short memory). It uses the old
  pull-job flow (`/bridge/v2/jobs/*`) and does not consume the queue.
- The deployed Worker reports AI enabled, but its stored connection state is from
  2026-12-10 and its last daily counters show no ingested events and no AI usage. It is
  idle.

## Live resources

| Resource | Name | State |
| --- | --- | --- |
| GCP VM | `whatsapp-baileys-vm`, `us-central1-a` | RUNNING; old service active; new bridge path absent |
| Cloudflare Worker | `whatsapp-ai-worker` | Deployed; old AI engine; idle |
| Cloudflare Worker | `chat-assist-event-queue` | Deployed; legacy archive ingress + receipt consumer |
| Queue | `chat-assist-whatsapp-events` | 24 h retention, batch 5, 3 retries |
| Dead-letter | `chat-assist-whatsapp-events-dlq` | No consumer |
| D1 | `whatsapp-ai-db` | Schema present; chat archive disabled/purged |
| Durable Object | `chat-assist-event-queue_QueueReceipts` | Receipts only |

Exact account IDs, queue IDs, paths and commands are in the git-ignored
`docs/local/ENVIRONMENT.md`.

## Blockers

1. **WhatsApp link.** The 2026-12-12 cutover ended with `401 loggedOut`. Relink is pending;
   verify before relying on the old service.
2. **Bridge cutover.** The new bridge is not installed on the VM. The old service is still
   the production path.
3. **Queue ingress.** The deployed Worker accepts only `/bridge/v2/archive`; the new
   bridge's `/events` route is a local prototype.
4. **No consumer.** The queue consumer writes receipts only. No AI, tools, context or reply.
5. **No app source.** Phase 3 cannot be built or deployed from this checkout.
6. **No durable context.** D1 has no chat archive; the bridge caches only 256 recent
   messages. Long-context answers are not possible yet.
7. **Lossy hop.** The bridge can drop events before the queue accepts them. Retries start
   after acceptance.

## Next steps

1. Relink WhatsApp; keep the old service and egress ledger intact.
2. Install the new bridge on the VM behind the Tunnel and Access policy; verify status, one
   self-chat send and one signed callback.
3. Deploy the new `/events` ingress for full envelopes and the required event names.
4. Build the Phase 3 consumer, bridge client and reply path.
5. Add durable history/search and media retrieval before expecting useful long-context
   answers.
6. Re-run the queue smoke test with the queue as the only path, then remove the legacy
   shadow route.
