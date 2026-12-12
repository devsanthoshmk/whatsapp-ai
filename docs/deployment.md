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
| 3. Work | Cloudflare Workers + D1/DO/R2 | `worker/` (source not present yet) |

The VM has IPv6-only external connectivity and no public application port. SSH goes through
IAP. The bridge HTTP listener binds to `127.0.0.1:8788`; Cloudflare Tunnel reaches it. Keep
the egress guard and its ledger across releases.

## Preconditions

- Read the local environment notes for the account, project, VM, queue, D1 and DO names.
- Verify the billing account has free-tier capacity for the shared VM-hours, standard disk
  and network SKU.
- Confirm IPv6 reaches WhatsApp and Cloudflare.
- Confirm the egress guard table, ledger, cutoff flags and reboot behavior.
- Never enable paid images, disks, load balancers, snapshots, public IPv4/NAT or paid log
  sinks without explicit approval.

## Phase 1 — bridge

Build off-VM on a compatible Linux environment to avoid spending the VM's egress budget:

```sh
cd bridge
npm ci --omit=dev --omit=optional
npm run build
```

Stage under `/opt/chat-assist-bridge` with root-owned files. The systemd unit in
`bridge/systemd/chat-assist-bridge.service` expects Node at `/usr/bin/node`, nftables at
`/usr/sbin/nft`, the existing `whatsapp-egress-guard.service`, and a system account named
`chat-assist`.

1. Create the private state directory (for example `/var/lib/chat-assist-bridge`) owned by
   the bridge user.
2. Put dotenv-style configuration in `/etc/chat-assist-bridge/config` and the three key
   files next to it, root-owned mode `0600`.
3. Stage the unit, run `systemd-analyze verify`, then `systemctl daemon-reload`.
4. Disable the previous service at cutover so it cannot start on reboot.
5. Install the egress guard drop-in and confirm the installed guard honors its variable.
6. Start the bridge, check `GET /v1/status`, and confirm `operator_required` or `open`.
7. Configure the named Cloudflare Tunnel to `http://127.0.0.1:8788`, protect the hostname
   with an Access Service Auth policy, and make the Worker send Access credentials plus the
   bridge bearer token.
8. Verify TLS, IPv6, Service Auth, loopback binding and bridge authentication before
   enabling write operations.
9. Run one approved self-chat send and one signed callback. Measure RSS and egress before
   widening subscriptions.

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

Prototype deployment uses `wrangler.toml`. The live shadow uses `wrangler.live.toml` and
requires the service binding to the application Worker plus the queue and receipt DO.

1. Create the event queue and dead-letter queue.
2. Deploy the Worker with the producer, consumer and `QueueReceipts` migration.
3. Set `WEBHOOK_SECRET` / `WEBHOOK_KEY` as Worker secrets; never commit them.
4. Verify a signed synthetic batch returns `202` only after queue acceptance and that a
   duplicate produces one receipt.
5. Verify transient failures retry and persistent failures reach the DLQ.
6. Keep the legacy `/bridge/v2/archive` route only as a rollback shadow; it is metadata-only
   and cannot drive AI.
7. Do not route the new bridge's `/events` to production until the full-envelope ingress and
   a real consumer exist.

## Phase 3 — application Worker

Blocked in this checkout: `worker/wrangler.toml` points at `src/index.ts`, but `worker/src/`
is absent. Do not deploy or “fix” the config by deleting the entry point.

When the source exists:

1. Apply D1 migrations in order; back up before `0004_purge_chat_archive.sql`.
2. Deploy with the queue consumer and the D1/DO/R2 bindings.
3. Set `BRIDGE_TOKEN`, Access service credentials and AI provider keys as Worker secrets.
4. Keep the operation allowlist and per-user/chat authorization in application code.
5. Verify one duplicate delivery produces one reply, and one `session_changed` stops work.

## Rollback

- Bridge: stop the new service and its ingress, remove the egress guard drop-in, reload
  systemd, restart the previous service. Preserve both state directories and the ledger.
- Queue: detach consumers, keep the queues for retention, and route the bridge back to the
  previous archive URL if needed.
- App Worker: redeploy the previous version and restore the D1 backup if a migration ran.
- Never replay delayed commands into a later linked session.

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
- **D1:** 100,000 writes/day is the first limit to hit under chat volume. Batch writes; move
  history to R2 or a bounded cache if it grows.
- **Workers AI:** 10,000 neurons/day. One large answer can consume a visible share; check the
  model's neuron cost before enabling it.
- **GCP:** 1 GB/month egress. The guard budget is 700 MiB app plus 32 MiB SSH; keep it. No
  external IPv4, balanced disk or snapshots.
- **R2:** 10 GB-month; overage bills automatically, so it needs explicit approval even though
  it has a free allowance.

If a change cannot be shown to stay inside these numbers, stop and escalate before deploying.
