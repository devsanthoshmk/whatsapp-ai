# Implementation status

**Read when:** you need the current built/deployed state before choosing work.
**Source of truth:** this page. Phase contracts are in [`bridge.md`](bridge.md),
[`queue.md`](queue.md) and [`worker.md`](worker.md).

**Last verified:** 2026-12-14.

## Headline

The new bridge is **linked and `open`** on the VM and is now the only WhatsApp socket; the old
service is disabled. The queue Worker serves the signed `/events` ingress, a session-bound
read-only WebSocket relay and an internal Phase 3 handoff. The first Phase 3 slice
(`chat-assist-work`) is deployed in shadow mode: it creates durable D1 jobs, makes one pinned
Workers AI call, stores the reply and stops at `ready` because both reply gates are off. A
gated, tools-only `groups.create` route is built in the checkout but not deployed and not
wired to any caller. No live incoming WhatsApp event has been observed yet. The end-to-end
target is roughly **60% built**.

## Phase scorecard

| Phase | Built | Live | Main gap |
| --- | --- | --- | --- |
| 1. Bridge | ~95% | ~90% | Linked and serving; live incoming event not observed yet |
| 2. Queue | ~90% | ~80% | Five signed events, relay and handoff deployed; no real inbound event observed |
| 3. Work | ~40% | ~30% | Explicit gated `groups.create` tool built, not deployed; no model-driven tools, context or history; replies gated off |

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
  │            → WORK service binding → chat-assist-work → D1 + Workers AI → ready
  ├─ /link/v1/* → read-only relay
  ├─ named WorkRelayEntrypoint → private mutation route (service binding only, gate false)
  └─ /bridge/v2/archive → whatsapp-ai-worker (legacy shadow)

chat-assist-work (deployed; group tool checkout only)
  └─ POST /v1/tools/groups.create → named WorkRelayEntrypoint
       (GROUP_TOOL_ENABLED false; no caller binding)
```

The new bridge is the only socket. `messages.upsert` is subscribed, but delivery remains best
effort and the `notify` filter can skip or coalesce events, so no incoming event is guaranteed
to arrive; none has been observed since linking.

## What exists

On 2026-12-14, queue version `415048a6-e9d8-481c-bba4-bdd2de9d83bc` was verified
serving 100% of traffic. Its deployed code accepts empty optional message-key
identity fields and normalizes them to `null` at handoff (`7a9be0f`). At 07:52 UTC,
a signed synthetic `messages.update` with empty `participant` and `remoteJidAlt`
fields returned `202`; its durable receipt recorded one item and one delivery.
Phase 3 handoff and real WhatsApp inbound delivery were not verified by that check.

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
- Outbound WSS relay with a read-only allowlist plus two gated mutations, hello-token admission,
  four pending calls, a 20-second call timeout, a 300 KiB response cap and 1–30-second
  reconnect backoff.
- `sharp` installed on the VM; the three image operations are available.

Verified on 2026-12-14:

```text
npm --prefix bridge run typecheck   pass
npm --prefix bridge test            14/14 pass
```

The checkout adds one bridge behavior: a known mutation blocked only by
`RELAY_MUTATIONS_ENABLED` now returns `403 mutations_disabled` instead of
`operation_not_allowed`. It is tested but not deployed.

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
  count}` in the receipt Durable Object, then hands a normalized envelope to the `WORK` service
  binding and acknowledges only after Phase 3 durably created the job. A missing `WORK`
  binding keeps the receipt-only behavior for rollback.
- Handoff chunks are packed by five items and 60 KiB of encoded JSON per envelope, cap text at
  2,000 characters and carry the full message key; a delivery is bounded to eight chunks / 40
  items, and chunk IDs are deterministic so a retried delivery deduplicates.
- Receipt table stores the event name and a redelivery counter, deduplicates by envelope ID and
  retains the latest 1,000 rows. The schema change was applied additively to the live table;
  the previous release's RPC shape still works for rollback.
- Read-only public relay (`/link`) to the bridge with hello-token admission before socket
  allocation and a caller session bound to every operation; plus a private mutation entrypoint
  (`WorkRelayEntrypoint`) with a caller HMAC (`X-Work-Caller`) and a separate mutation gate.
  The public fetch routes only `/link` and returns `404` for `/work`; a service binding with
  `entrypoint = "WorkRelayEntrypoint"` is the only way in. Mutations stay off
  (`RELAY_MUTATIONS_ENABLED=false`); `messages.text` and `groups.create` are allowlisted in
  code but denied by the gate.
- Structured, content-free JSON log lines for accepted, rejected, delivered, duplicate,
  conflict, failed and retry-exhausted outcomes. Workers Logs is enabled with
  `invocation_logs = false` on the free plan (0.5 GB/day hard stop).

Verified on 2026-12-14:

```text
npm --prefix worker/queue-test run typecheck   pass
npm --prefix worker/queue-test test            69/69 pass
./scripts/check.sh                             bridge 14/14, worker 81/81, queue 69/69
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
POST /work/v1/* on the workers.dev URL  404 (mutation surface is the named entrypoint)
named WorkRelayEntrypoint               service-binding only; gate returns mutations_disabled
```

The prior hosted fault smoke (2026-12-13) covered auth, duplicate, transient
`429/500/503/504/507`, persistent `400/507`, and interruption after a durable receipt but
before acknowledgment. This release keeps that ack/retry/DLQ path; the new suite re-covers it
locally and the live run proves the generalized intake and receipt schema against the deployed
Queue and Durable Object.

### Phase 3 — work

- `worker/src` is a separately deployable Worker `chat-assist-work` with its own package,
  tests, `wrangler.work.toml` and esbuild bundle (`worker/dist/work.js`). It has
  `workers_dev = false` and no public route; the only ingress is the Phase 2 `WORK` service
  binding.
- Durable D1 admission in `work_envelopes` (marker `pending` → `complete`), `work_jobs` with a
  unique `(session_id, effect_key)` where the effect key hashes the session and the full
  WhatsApp message key, plus `work_daily_usage` and `work_meta`. Admission is resumable: a
  redelivery continues a partial batch instead of duplicating jobs.
- One bounded Workers AI call per job with `@cf/ibm-granite/granite-4.0-h-micro` pinned in
  code, a 10-second timeout, 256 output tokens and no tool loop. Prompt text is not stored;
  only character counts, token counts and estimated neurons.
- Job states: `admitted` → `running` → `ready` → `replied`, with `failed`, `rejected` and
  `reconcile` terminals. Two attempts per job, a 60-second claim lease and an hourly
  `recoverJobs` pass that never calls AI; it finalizes an exhausted `ready` lease instead of
  leaving it stranded. The same cron purges old jobs and markers in bounded batches and
  charges the deletes to the D1 estimate.
- Reply path is implemented but gated: `REPLY_ENABLED=false` is the deployed default, and the
  Phase 2 relay mutation gate is separately false. When enabled, the runner calls private
  `/work/v1/operations/messages.text` with `X-Bridge-Session-Id` and a stable
  `Idempotency-Key`, maps `503/429` to bounded retries, and stops on `409 session_changed`,
  `outcome_unknown` or `idempotency_conflict`.
- Group creation is implemented as one explicit tool, not an AI tool loop. Internal
  `POST /v1/tools/groups.create` validates subject (1–256), 1–32 unique participant user JIDs
  and an optional history mode, then calls the queue's private `groups.create` entrypoint with
  the caller's session and idempotency key. It requires a JSON content type, is gated by
  `GROUP_TOOL_ENABLED=false` (independent of `REPLY_ENABLED`), and still needs both
  `RELAY_MUTATIONS_ENABLED` gates. Each attempt reserves one row in `work_daily_usage` before
  the relay under a hard `MAX_GROUP_TOOLS_PER_DAY=50` cap, so a spent cap returns
  `429 daily_group_tool_cap`; no model is called. The route has no caller binding and is not
  deployed. A mocked end-to-end test drives the real work route, queue entrypoint and bridge
  `createLink` over a fake socket, with a mocked `groups.create`.
- Caps: 7,000 AI neurons/day, 30,000 estimated D1 writes/day, 200 jobs/day, 50 group-tool
  attempts/day. Caps fail closed
  (`429`-equivalent rejection or a `ready` job without a model call) and never overage.
- The old AI engine `whatsapp-ai-worker` is untouched and still deployed. `worker/wrangler.toml`
  now points `main` at `legacy/whatsapp-ai-worker.ts`, so a plain `wrangler deploy` from
  `worker/` refuses/fails safe instead of replacing the new app; `wrangler.work.toml` is the
  deploy config for `chat-assist-work`.

Verified on 2026-12-14:

```text
npm --prefix worker run typecheck   pass
npm --prefix worker test            81/81 pass
```

Live shadow proof on 2026-12-13 against the deployed `chat-assist-work` with both reply gates
off, one signed synthetic `messages.upsert` `notify` event sent through the real `/events`
route from the VM:

```text
POST /events                          202
work_envelopes                        one row, admission_state=complete, jobs_created=1
work_jobs                             one row, state=ready, attempts=1
model                                 @cf/ibm-granite/granite-4.0-h-micro
tokens / neurons                      75 in, 15 out, 1 used (25 reserved)
reply_state                           disabled; 63-character reply stored
reply_attempts / relay calls          0 / 0
second envelope, same message key     202; 0 jobs, skipped=1, still one job
daily usage                           +1 job, +1 AI call, +22 estimated D1 writes
Workers Logs events                   work_handoff state=ready, job_ready, reply_disabled,
                                      event_delivered; no content, IDs or JIDs
POST /work on the public URL          404; the RELAY binding names WorkRelayEntrypoint
```

The first live attempt exposed a real bug: the Workers AI binding returned an OpenAI-style
`choices` body while the runner only read `response`, so the job ended `failed` with
`ai_failed`. The runner now accepts both shapes, a regression test covers the chat body, and
the clean proof above was re-run after redeploying. The numbers shown are from the final run
against the hardened bundles (failed-chunk continuation, `PURGE_LIMIT = 2,000`,
`failed-job`/retention index); the duplicate envelope created no job and the earlier proof rows
remain in D1.

## Live resources

| Resource | Name | State |
| --- | --- | --- |
| GCP VM | `whatsapp-baileys-vm`, `us-central1-a` | RUNNING; new bridge active and linked; old service disabled |
| Cloudflare Worker | `whatsapp-ai-worker` | Deployed; old AI engine; idle; rollback |
| Cloudflare Worker | `chat-assist-event-queue` | Deployed; `/events`, `/link`, named work mutation entrypoint, `/receipts`, legacy archive, receipt + handoff consumer |
| Cloudflare Worker | `chat-assist-work` | Deployed (build before the group tool); no route, `workers_dev` off, `WORK` binding only; reply gates off. Checkout adds the tool cap and e2e test, not deployed |
| Queue | `chat-assist-whatsapp-events` | 24 h retention, batch 5, 3 retries |
| Dead-letter | `chat-assist-whatsapp-events-dlq` | No consumer |
| D1 | `whatsapp-ai-db` | Migrations `0001`–`0006` live; `0007` (`group_tools` counter) pending deployment; chat archive disabled/purged; `work_*` tables hold the synthetic proofs |
| Durable Object | `chat-assist-event-queue_QueueReceipts` | Receipts only |
| Durable Object | `chat-assist-event-queue_BridgeLink` | Hibernating relay for one bridge socket |
| Cron | `chat-assist-work` | Hourly bounded retention purge + stored-reply recovery |

Exact account IDs, queue IDs, paths and commands are in the git-ignored
`docs/local/ENVIRONMENT.md`.

## Blockers

1. **No live inbound event yet.** The bridge is linked and `messages.upsert` is subscribed,
   but no incoming message has produced a signed `/events` delivery; the receipt table still
   holds only synthetic test rows.
2. **Mutations are gated off.** `REPLY_ENABLED=false`, `GROUP_TOOL_ENABLED=false` and
   `RELAY_MUTATIONS_ENABLED=false` (queue and bridge), so a real event would produce a `ready`
   job with a stored reply and no WhatsApp send, and no group can be created. Turning any on
   is an explicit operator decision.
3. **No durable context.** D1 stores one job row per message and no chat history; the prompt is
   the single message text. Long-context answers and follow-ups are not possible yet.
4. **No model-driven tools or media.** The work slice has one explicit `groups.create` route
   with no caller and no AI integration; there is no tool loop, retrieval, web search or media
   handling.
5. **Lossy hop.** The bridge can drop events before the queue accepts them. Retries start
   after acceptance.

## Next steps

1. Observe one real incoming message and confirm receipt → handoff → `ready` with both gates
   off.
2. Review the mutation allowlist and idempotency path, then enable `RELAY_MUTATIONS_ENABLED`
   and `REPLY_ENABLED` for one allowlisted recipient before widening.
3. Before deploying the group tool, apply `0007_group_tool_usage.sql`, then deploy only with
   an approved internal caller and review its input bounds, session handling, idempotency
   replay and the `MAX_GROUP_TOOLS_PER_DAY` cap before enabling `GROUP_TOOL_ENABLED` and both
   mutation gates.
4. Add durable history/search and the second AI turn before expecting useful long-context
   answers.
5. Re-run the queue smoke test with the queue as the only path, then remove the legacy shadow
   route and delete the old bridge's auth state.
