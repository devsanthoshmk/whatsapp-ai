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

- Workers Free only; no paid plan.
- Queues Free: 10,000 operations/day and 24-hour retention. Retries cost operations.
- D1/DO: row reads/writes and SQLite storage are finite. Sample real batch sizes.
- GCP: free `e2-micro` capacity, standard disk, IPv6 egress ledger and hard cutoff. Verify
  current official pricing before any change.
- Alerts are not a guarantee. If a configuration cannot guarantee zero cost, stop and flag
  it.
