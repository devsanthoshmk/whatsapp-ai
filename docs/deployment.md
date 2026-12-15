# Deployment

**Read when:** deploying, verifying or rolling back any phase.
**Source of truth:** this page for the procedure; `docs/local/ENVIRONMENT.md` (git-ignored) for
the actual account, IDs, paths, ports and SSH command; [`status.md`](status.md) for the current
live state.

No secret values, billing account IDs or WhatsApp content belong in this file.

## Topology

| Phase | Runtime | Entry point |
| --- | --- | --- |
| 1. Bridge | GCP `e2-micro`, Debian, Node 22 | `bridge/dist/src/main.js` via systemd |
| 2. Queue | Cloudflare Workers + Queues + receipt DO | `worker/queue-test/` |
| 3. Work | Cloudflare Workers + D1 + Workers AI | `worker/src/` via `worker/wrangler.work.toml` |

The VM has IPv6-only external connectivity and no public application port. SSH goes through
IAP. The bridge HTTP listener binds to `127.0.0.1:8788`. The bridge reaches Cloudflare with
outbound HTTPS for `/events` and one outbound WSS to `/link`; there is no inbound Tunnel,
Access policy or public port. Keep the egress guard and its ledger across releases.

## Preconditions

- Read the local environment notes for the account, project, VM, queue, D1 and DO names.
- Verify the billing account has free-tier capacity for the shared VM-hours, standard disk
  and network SKU.
- Confirm IPv6 reaches WhatsApp and Cloudflare.
- Confirm the egress guard table, ledger, cutoff flags and reboot behavior.
- Never enable paid images, disks, load balancers, snapshots, public IPv4/NAT or paid log
  sinks without explicit approval.

## Phase 1 — bridge

Build the TypeScript off-VM, then install dependencies on the VM so the native `sharp`
binary matches x86_64 Debian:

```sh
cd bridge
npm ci
npm run build
```

`sharp` is required for `account.picture-update`, `channels.picture-update` and
`business.cover-update`; do not use `--omit=optional`. Copy `dist`, `package.json` and
`package-lock.json`, then run `npm ci --omit=dev` on the VM.

Stage under `/opt/chat-assist-bridge` with root-owned files. The systemd unit in
`bridge/systemd/chat-assist-bridge.service` expects Node at `/usr/local/bin/node` (not
`/usr/bin/node`), nftables at `/usr/sbin/nft`, the existing `whatsapp-egress-guard.service`,
and a system account named `chat-assist`. The unit sets
`STATE_DIRECTORY=%S/chat-assist-bridge`; the app does not fall back to a relative directory
under `/opt`.

1. Create the private state directory (for example `/var/lib/chat-assist-bridge`) owned by
   the bridge user.
2. Put dotenv-style configuration in `/etc/chat-assist-bridge/config` and the three key
   files next to it, root-owned mode `0600`.
3. Stage the unit, run `systemd-analyze verify`, then `systemctl daemon-reload`.
   Install the new unit **disabled** and keep the previous service active. The new unit has
   `Conflicts=whatsapp-baileys.service`, so starting it stops the old socket.
4. Install the egress guard drop-in and confirm the installed guard honors its variable.
5. Set `LINK_URL=wss://<worker>/link` in the config before first start, then
   `systemctl enable --now chat-assist-bridge`; check `GET /v1/status` and confirm
   `operator_required` or `open`. A later config change needs a restart.
6. Verify `link.connected: true` and the relay caller token: `GET /link/v1/status` returns
   the bridge status; one read-only operation with `X-Bridge-Session-Id` reaches the bridge;
   a missing header returns `428` and a stale session returns `409`. There is no Tunnel or
   Access policy.
7. Pair the bridge, then run one approved self-chat send and one signed callback. Measure RSS
   and egress before widening subscriptions.
8. Only after the send is proven, disable the previous service
   (`systemctl disable whatsapp-baileys`) so it cannot start on reboot. If pairing fails, run
   the full rollback in [Cutover and rollback](#cutover-and-rollback), not just
   `systemctl start whatsapp-baileys`: disable and stop the new unit first, then enable and
   start the old one, so a later reboot returns to the old bridge.

The bridge has no local outbox. Drain any needed legacy outbox data with the previous
release before upgrading; the new bridge removes the old table on startup.

## Phase 2 — queue Worker

Local checks:

```sh
cd worker/queue-test
npm ci
npm run typecheck
npm test
```

Prototype deployment uses `wrangler.toml`. The live script uses `wrangler.live.toml` and
requires the service binding to the application Worker (`chat-assist-work`), the queue,
`QueueReceipts` and `BridgeLink`. Deploy `chat-assist-work` first: a service binding to a
missing script fails the queue deployment.

1. Create the event queue and dead-letter queue.
2. Deploy the Worker with the producer, consumer, receipt DO and relay DO.
3. Set the Worker secret that matches the bridge's `WEBHOOK_KEY_FILE`: use `WEBHOOK_KEY`, or
   `WEBHOOK_SECRET` when only the legacy name is configured. If both are set, they must hold
   different values only when the legacy archive still needs its old key; `/events` and the
   relay always use `WEBHOOK_KEY` first. Never commit a secret.
4. Keep `RELAY_MUTATIONS_ENABLED = "false"` until a reply or group create is explicitly
   approved. The `WORK` binding and the gate are separate: the binding enables job creation,
   the gate enables the named mutation entrypoint. The live script must export
   `WorkRelayEntrypoint`; the work Worker's `RELAY` service binding must set
   `entrypoint = "WorkRelayEntrypoint"` (already in `wrangler.work.toml`). Without both, the
   work Worker cannot send a reply or create a group.
5. Verify a signed synthetic batch for each accepted event (`messages.upsert` with `notify`,
   `messages.update`, `messages.delete` in both forms, `messages.reaction` and
   `message-receipt.update`) returns `202` only after queue acceptance and that one receipt
   carries the matching event name and item count. An exact duplicate must return `202` and
   increment only the delivery counter.
6. Verify transient failures retry and persistent failures reach the DLQ. Bad shape and unknown
   events must return `400`, bad signatures and stale timestamps `401`, an oversized body
   `413`, and a header/body ID mismatch `400`; none of the rejects enqueue a message.
7. Keep the legacy `/bridge/v2/archive` route only as a rollback shadow; it is metadata-only
   and cannot drive AI.
8. Verify `GET /link/v1/status` and one read-only relay operation still work after the deploy.
9. Verify a live text handoff creates a Phase 3 job. With replies gated off, the job must stop
   at `ready` with a stored reply and no relay call.
10. With `GROUP_TOOL_ENABLED=false`, `POST /v1/tools/groups.create` through the `WORK` binding
    must return `403 tools_disabled` and make no relay call.
11. When the group tool is eventually approved, confirm `groupToolsPerDay` in `/health` and
    inspect `work_daily_usage.group_tools` after each approved call. The cap and the `429`
    path are covered by the worker tests; do not create throwaway groups on the live account
    just to exercise the rejection.

The receipt table migration is additive and runs on the live Durable Object at first use:
`event TEXT NOT NULL DEFAULT 'messages.upsert'` and `deliveries INTEGER NOT NULL DEFAULT 1`
are added while `seq`, `event_id`, `digest` and `message_count` are preserved. The previous
Worker can still insert and call `record(id, digest, count)`/`hasReceipt(id)` after a rollback.
Durable Object SQL evaluates cursors lazily, so every migration and write reads its cursor; a
discarded `.exec()` would silently skip the statement.

When updating the live script, preserve the existing Durable Object namespaces and verify the
bundle exports `default`, `QueueReceipts`, `BridgeLink` and `WorkRelayEntrypoint`. Retain the
configured secrets across the upload and verify their binding names afterward. For a direct
Cloudflare script upload, use `keep_bindings: ["secret_text"]`; losing `WEBHOOK_KEY` or
`WEBHOOK_SECRET` can make `/events` return `503`. Check the resulting version and traffic
allocation before recording the release as live.

Workers Logs is enabled for the live script (`[observability]` with `logs.invocation_logs =
false`, head sampling 1). The free plan hard-stops at 0.5 GB/day with no billing. The Worker
writes one allowlisted JSON line per outcome and never logs event IDs, session IDs, JIDs,
message content, headers or tokens; rejected bodies are summarized only by a fixed code and
HTTP status.

The bridge now offers the hello token as a WebSocket subprotocol and the Worker verifies it
before allocating a relay slot. The old Worker does not echo the subprotocol and the old bridge
does not offer it, so the two versions cannot be mixed. A mixed pair loses the relay only;
WhatsApp and `/events` continue. Deploy the bridge and Worker together, or accept a brief relay
outage; roll both back together. The bridge retries a failed handshake with backoff.

## Phase 3 — work Worker

`chat-assist-work` is a private Worker. It has no route and `workers_dev = false`; the queue
consumer reaches it only through the `WORK` service binding. It uses the shared D1 database,
Workers AI and the hourly recovery cron. No AI provider secret is needed: the model is a
Workers AI binding from the free catalog.

Local checks:

```sh
cd worker
npm ci
npm run typecheck
npm test
```

Deploy:

1. Apply only the pending additive migration. Do **not** rerun
   `0004_purge_chat_archive.sql`; it is destructive and already applied.

   ```sh
   npx wrangler d1 migrations apply whatsapp-ai-db --remote
   ```

   On the API path, list `d1_migrations`, then execute the unapplied
   `worker/migrations/0005_work_jobs.sql`, `0006_work_retention_index.sql` and
   `0007_group_tool_usage.sql` statements as a batch and insert their rows into
   `d1_migrations`. The first creates `work_envelopes`, `work_jobs`, `work_daily_usage` and
   `work_meta` plus their indexes; the second adds the retention index on
   `work_jobs(created_at)`; the third adds the `group_tools` counter to `work_daily_usage`
   with default `0`. All three are additive, and `0007` preserves existing counter values.
2. Set `WORK_TEST_JID_ALLOWLIST` to the intended chat JIDs for this deployment. The committed
   value is empty, which processes nothing. For the shadow proof, use one synthetic,
   non-dialable JID such as `000000000000000@s.whatsapp.net`; do not use a real contact.
3. Keep `REPLY_ENABLED = "false"` and `GROUP_TOOL_ENABLED = "false"` until a reply or group
   create is approved. Leave `MAX_GROUP_TOOLS_PER_DAY` at `50` (or lower) when the tool is
   enabled; every attempt, including a failure or replay, costs one D1 usage write. Deploy:

   ```sh
   npx wrangler deploy -c wrangler.work.toml
   ```

4. Only when a reply is approved, set the relay caller secret to the **same 64-hex value** as
   the queue Worker's webhook secret (`WEBHOOK_KEY` or `WEBHOOK_SECRET`):

   ```sh
   npx wrangler secret put RELAY_CALLER_KEY --name chat-assist-work
   ```

   The work Worker derives both the public caller token and the purpose-separated
   `v1.work` token from this value; it never holds the bridge bearer token. A missing or
   malformed value leaves the job at `ready` / `gate_closed`.
5. Redeploy the queue Worker with the `WORK` binding and `RELAY_MUTATIONS_ENABLED = "false"`.
   Keep `keep_bindings = ["secret_text"]` so the webhook secret survives the upload; otherwise
   `/events` returns `503`. The script must export the `WorkRelayEntrypoint` class alongside
   the two Durable Object classes. Named entrypoints are selected by the binding's
   `entrypoint = "WorkRelayEntrypoint"`; no `exports.WorkRelayEntrypoint` config section is
   required (the `exports` map is only for Durable Object and Workflow lifecycle entries).
6. Verify the health route through the binding or a queue event:
   `{ok: true, replyEnabled: false, groupToolEnabled: false, groupToolsPerDay: 50,
   model: "@cf/ibm-granite/granite-4.0-h-micro", allowlistSize: 1}`. The route is not publicly
   reachable.
7. Send one signed synthetic `messages.upsert` with `type: "notify"` and the allowlisted test
   JID. Expect `202`; the Phase 3 marker is `complete`, exactly one job reaches `ready` with a
   stored reply, and its `reply_state` is `disabled`. A duplicate delivery creates no second
   job. Check that the bridge received zero new outbound calls and that logs contain no text,
   JIDs or session IDs.
8. Check the daily counters: one job, one AI call, ≤25 reserved neurons, one envelope and at
   most 12 budgeted D1 writes per job plus 4 per envelope (the two-delivery shadow proof
   measured +22). If any counter is unexpected, stop and re-estimate before widening traffic.

Turning on a real reply requires **all** of the following: an approved chat in
`WORK_TEST_JID_ALLOWLIST` (the variable is still test-named), `RELAY_CALLER_KEY` set to the
queue's webhook secret, `REPLY_ENABLED = "true"` on `chat-assist-work`, and
`RELAY_MUTATIONS_ENABLED = "true"` on `chat-assist-event-queue`. Both gates are independent;
either one off keeps the reply local and the job at `ready`.

Group creation is a separate decision. It requires `GROUP_TOOL_ENABLED = "true"` on
`chat-assist-work`, `RELAY_MUTATIONS_ENABLED = "true"` on both the queue Worker and the bridge,
`RELAY_CALLER_KEY` on the work Worker, an internal caller for `POST /v1/tools/groups.create`,
and a current `X-Bridge-Session-Id` plus a fresh idempotency key per intended create. Do not
enable `GROUP_TOOL_ENABLED` while the tool has no caller or while replies are still being
validated; the two paths share only the relay credentials and gates.

## Rollback

- Bridge: `systemctl disable --now chat-assist-bridge`, remove `LINK_URL` so it cannot open
  the relay, remove the egress guard drop-in, reload systemd, then
  `systemctl enable --now whatsapp-baileys`. Preserve both state directories and the ledger.
  Roll the Worker back with the bridge: the subprotocol check and the bridge's hello offer are
  a matched pair. If a distinct `WEBHOOK_KEY` was added, the legacy archive route keeps using
  `WEBHOOK_SECRET`, so old signing keeps working.
- Queue: before rolling back, stop producers/subscriptions for `messages.update`,
  `messages.delete`, `messages.reaction` and `message-receipt.update`, keep the current
  consumer attached until the queue drains, then redeploy the previous Worker. Detaching the
  consumer first strands unprocessed messages until retention expires. The previous consumer
  understands only `messages.upsert`, so any already-queued new event that reaches it
  dead-letters instead of being recorded. Deploy the Worker and its Durable Object class
  together: the old Worker → new DO direction is supported, the new consumer → old DO
  direction is not. The receipt schema stays compatible in both directions. If the relay must
  be withdrawn too, route the bridge back to the previous archive URL; the legacy route
  expects the v2 timestamp/signature format, not `/events` headers, so do not point the new
  bridge's `WEBHOOK_URL` at it.
- App Worker: redeploy the previous version and restore the D1 backup if a destructive
  migration ran. To disable Phase 3 only, first redeploy the queue Worker **without** the
  `WORK` binding (the consumer returns to receipt-only behavior) and keep it attached until
  the queue drains; then delete or roll back `chat-assist-work`. `0005_work_jobs.sql` and
  `0007_group_tool_usage.sql` are additive, so the previous engine and the work tables can
  coexist; no D1 restore is needed.
  Do not point an old queue consumer at the new receipt RPC shape, and do not remove the
  binding while handoffs are still retrying.
- Never replay delayed commands into a later linked session.
- After a rollback, reboot once and confirm the intended unit, the guard and the cutoff marker
  all come back in the expected state.

## Cost guardrails

The binding ceilings and the 70% escalation rule are in
[`AGENTS.md`](../AGENTS.md#free-tier-ceilings). This section is the operational budget.

Verified 2026-12-13 against the official pages:

- Workers limits: <https://developers.cloudflare.com/workers/platform/limits/>
- Workers pricing: <https://developers.cloudflare.com/workers/platform/pricing/>
- Queues pricing: <https://developers.cloudflare.com/queues/platform/pricing/>
- D1 pricing: <https://developers.cloudflare.com/d1/platform/pricing/>
- Durable Objects pricing: <https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Workers AI pricing: <https://developers.cloudflare.com/workers-ai/platform/pricing/>
- R2 pricing: <https://developers.cloudflare.com/r2/pricing/>
- GCP Free Tier: <https://cloud.google.com/free/docs/free-cloud-features#compute>

Budget math:

- **Queue:** one small delivery is write + read + delete, so about 3 operations. 10,000/day
  allows roughly 3,333 deliveries before retries, dead-letter and other consumers. A second
  consumer or a retry adds operations.
- **Workers:** every event wake, relay RPC and health poll counts toward 100,000/day. A
  one-minute poll alone is 1,440/day.
- **Durable Objects:** an always-on 128 MB object is about 11,059 GB-s/day, 85% of the 13,000
  free duration. Use the WebSocket Hibernation API; never pin an idle object.
- **D1:** 100,000 writes/day is the first limit to hit under chat volume. The Phase 3 slice
  self-caps at 30,000 writes/day and budgets 12 writes per job; 200 jobs/day is about 2,400
  writes before envelope markers and retention. Batch writes; move history to R2 or a bounded
  cache if it grows.
- **Workers AI:** 10,000 neurons/day. The Phase 3 slice caps at 7,000, reserves 25 neurons
  per call and allows at most 200 jobs/day (≤5,000 reserved). A measured granite call at the
  slice's input/output caps is about 3–4 neurons. Check the model's neuron cost before
  enabling it or raising any cap.
- **GCP:** 1 GB/month egress. The installed guard enforces 700 MiB app plus 32 MiB SSH; that
  is the hard cutoff, not the 70% line. Until the billing unit is confirmed, treat 1 GB as the
  smaller decimal reading (668 MiB at 70%), so the app's working share is 636 MiB after the
  SSH allowance. No external IPv4, balanced disk or snapshots.
- **R2:** 10 GB-month; overage bills automatically, so it needs explicit approval even though
  it has a free allowance.

### New bridge `/events` and relay (2026-12-13)

Two scenarios, because the queue counts operations per 64 KiB block and the webhook body caps
at 120 KiB (two blocks):

| Resource | Small delivery (under 64 KiB), 500/day | Max-size delivery (120 KiB) |
| --- | --- | --- |
| Queue operations | ~1,500 (write + read + delete) = 15% | ~6 per delivery (2 blocks each way); 70% stop line ≈ 1,166/day |
| Workers requests | ~500 `/events` + relay calls, <1% | same count, larger bodies |
| GCP egress | ~1–2 MB/day, ~5% of 1 GB/month | 636 MiB app share ÷ 120 KiB ≈ 5,400 deliveries/month ≈ 180/day at the cap |
| Durable Object | 1 hibernating `BridgeLink`, <1k requests/day | no idle duration |
| Workers AI neurons | 0 | 0 |

The binding stop lines are the 636 MiB working app egress (≈180 max-size events/day, inside
the 700 MiB hard guard) and the queue ceiling (≈1,166 max-size or ≈2,333 small deliveries/day
at 70%). Real WhatsApp text events are far below 64 KiB, so the small-delivery column is the
working assumption; a media or history burst must be sized against the max-size column before
widening subscriptions.

A one-minute health poll adds 1,440 Worker requests/day. The table excludes retries: each
retry adds a queue read and possibly another write, so keep retry storms out of the working
budget. Receipt writes add about one DO request per accepted delivery. Five event types do not
multiply the per-event cost; each accepted event is still one intake request, one queue
delivery and one receipt write. Workers Logs counts uncompressed ingestion including enriched
attributes, not just the application line: a live queue event measured about 0.6 KB for a
200-byte payload. At roughly 1 KB per event and two lines per accepted delivery, 200,000
events/day is near 200 MB, about 40% of the shared 0.5 GB/day free allowance; the 70% working
stop is about 350,000 log events/day. Current synthetic volume is a few MB/day. Re-check the
account's observability usage before traffic approaches that stop line and lower
`head_sampling_rate` rather than accepting dropped logs. These are per-feature estimates; the
account-wide ceilings are shared with the Phase 3 Worker and any other scripts. Measure actual
payload sizes and reconnect/poll rates after the first live traffic, and re-run this estimate
before widening the subscription set. The egress guard and the 70% rule both apply: stop at
the lower one.

If a change cannot be shown to stay inside these numbers, stop and escalate before deploying.

### Phase 3 work slice (2026-12-13)

The work Worker is internal, so it adds no public fetch traffic. At the 200-job/day cap:

| Resource | Estimate | Free ceiling / self-cap |
| --- | --- | --- |
| Workers requests | ~200 handoffs + 24 cron + health checks | <1% of 100,000/day |
| Queue operations | unchanged (~3 per small delivery) | shared Phase 2 budget |
| D1 writes | ~5,200/day (12/job + 4/envelope + retention ≤2,000) | ~5% of 100,000; ~17% of the 30,000 self-cap |
| D1 reads | ~6,000/day | <1% of 5M |
| Workers AI | ≤5,000 reserved; ~700 measured | 50% of 10,000 free; 7,000 self-cap |
| Durable Objects | 0 new | — |
| R2 | 0 | — |
| D1 storage | ~6 MB at 200 jobs/day × 30 days | <1% of 5 GB |
| Logs | ~2–4 lines/event; ~2 MB/day at 500 events | <1% of 0.5 GB/day |
| GCP egress | unchanged by Phase 3 | existing bridge budget |

The slice's caps are themselves at or below the platform 70% lines: 7,000 neurons is 70% of
the 10,000 free neurons, 30,000 D1 writes is 30% of the 100,000 free writes, and 200 jobs/day
is a self-imposed volume cap. Hitting any cap stops the slice; re-estimate and escalate
before raising one.
