# Chat Assist — agent rules

Chat Assist has three phases. Change only the phase you were asked to change, and keep each
phase independently deployable.

1. **Bridge (GCP E2)** — one Baileys socket, WhatsApp events and actions. No AI, no chat
   history store, no application logic.
2. **Queue (Cloudflare)** — accepted events, retries, dead-letter, idempotent handoff.
3. **Work (Cloudflare Workers / Durable Objects)** — AI, tools, context, durable state,
   and the reply through the bridge.

## Read this first

Read in this order, then stop:

1. `docs/README.md` — documentation map and read rules.
2. `docs/status.md` — what is built, what is deployed, what is missing.
3. Only the phase doc for the task: `docs/bridge.md`, `docs/queue.md` or `docs/worker.md`.
4. Before editing a package, read its local `AGENTS.md`: `bridge/AGENTS.md`,
   `worker/AGENTS.md`, `worker/queue-test/AGENTS.md` or `docs/AGENTS.md`.
5. Before accessing a deployed service, read the [machine setup](docs/README.md#machine-setup)
   and `docs/local/ENVIRONMENT.md` (git-ignored). If the notes are missing, continue local
   work and resolve the missing access details before touching deployed services.

Do not scan `git log`, deleted plans, `.rebuild-backup/`, unrelated phase docs, or the whole
codebase to infer architecture. If a fact is missing, read the owning doc or ask. Do not
create a second source of truth.

## Rules

- **Docs are part of every change.** Update the owning doc in the same change as the code. A
  behavior, contract, limit, deployment or status change without a doc update is incomplete.
  If no doc needs changing, say so explicitly in the final response.
- **TypeScript only** for application code, tests and Node scripts. Run strict type checks
  and the phase tests before handing back changes. `sh scripts/check.sh` checks all three packages.
- **GCP E2** is only the persistent WhatsApp connection and webhook/action gateway. Keep
  its code, memory, disk and egress bounded.
- **Cloudflare** owns retrieval, storage, search, processing, AI, tool calls and replies.
- **Zero cost is a hard requirement.** Stay inside the free-tier ceilings below. Never enable
  a paid resource without explicit approval. Billing alerts are not a guarantee.
- **No secrets or WhatsApp content** in Git, docs, logs or commit messages. Local access
  details live only in `docs/local/ENVIRONMENT.md`.
- **Portable handoffs.** Keep provider setup, agent tooling and host-specific commands out
  of shared rules. Record verified outcomes and pending decisions in `docs/status.md` so a
  fresh checkout is enough to resume without previous chat sessions.
- **No second WhatsApp socket.** Replies must go through the same bridge.
- **Do not claim lossless delivery.** The bridge → Cloudflare hop is best effort. Retries
  begin after the queue accepts an event.
- **One source of truth per topic.** Link instead of duplicating. Update `docs/status.md`
  when deployment state changes and the owning phase doc when a contract changes.
- **Delete stale docs** instead of leaving them to confuse the next agent. A doc that is not
  in `docs/README.md` is not maintained.
- **Reference only when needed.** Open `docs/reference/bridge-operations.md` only when
  implementing or validating a bridge operation.

## Free-tier ceilings

These are the binding limits on the current free plans, verified 2026-12-13. They are shared
by everything on the account, so one phase can exhaust a ceiling for the others.

| Platform | Free ceiling | Notes |
| --- | --- | --- |
| Cloudflare Workers | 100,000 requests/day; 10 ms CPU/request; 128 MB memory; 50 subrequests; 6 outgoing connections | Account-wide, resets 00:00 UTC. Over the limit is Error 1027, not a bill |
| Cloudflare Queues | 10,000 operations/day; 24 h retention; 128 KB message | One operation per 64 KB written, read or deleted. A small delivery costs about 3 |
| D1 | 5M row reads/day; 100k row writes/day; 5 GB total; 500 MB per database | 50 queries per invocation. Over the daily limit queries fail |
| Durable Objects | 100,000 requests/day; 13,000 GB-s/day; 5 GB SQLite | WebSocket messages count as requests. An idle non-hibernating object burns duration |
| Workers AI | 10,000 neurons/day; 300 text requests/min | Free plan hard-stops. Paid-only models need approval |
| R2 | 10 GB-month; 1M Class A/month; 10M Class B/month | Overage bills automatically. Enabling R2 needs approval |
| GCP | 1 e2-micro, 744 h/month; 30 GB standard disk; 1 GB egress/month from North America | External IPv4, balanced disk, NAT, load balancer, snapshots and log sinks are paid |

Official pages and the per-phase budget math are in
[`docs/deployment.md`](docs/deployment.md#cost-guardrails). Re-read them before any change
that adds traffic, storage, retries, logs, media or model calls.

### Budget and escalation rule

1. **Estimate first.** Every change that adds load includes an estimate: Workers requests/day,
   Queue operations/day, D1 rows/day, DO requests and GB-s/day, AI neurons/day, egress and
   storage.
2. **Stop at 70%.** At 70% of any daily ceiling, or 70% of monthly egress or disk, stop.
   Re-read the official limit page, recompute the estimate, and do not proceed on your own.
3. **Escalate.** Raise it with the parent session or supervising subagent, and with the user
   when the trade-off changes scope, cost or reliability. Do not silently degrade behavior.
4. **Fail closed.** Prefer `429`/`503` or paused intake over overage. Never upgrade a plan,
   enable a paid model, add an external IPv4, NAT, load balancer, snapshot or log sink, or
   accept R2 overage without explicit approval.
5. **No proof, no change.** Alerts and billing kill-switches are backstops, not guarantees.
   If the change cannot be shown to stay inside the ceiling, stop.

## Definition of done

A change is not done until all of these are true:

1. Strict type checks and the relevant tests pass.
2. A change that adds load includes a free-tier estimate and stays under 70% of every ceiling.
3. The owning doc is updated in the same change.
4. `docs/status.md` is updated if built or live state changed.
5. `docs/README.md` is updated if a doc was added, removed or renamed.
6. The final response lists the docs touched, or says why none changed.

## Project shape

```text
bridge/       Phase 1 — Baileys gateway (deployed on the E2 VM)
worker/
  queue-test/ Phase 2 — queue ingress, consumer, receipt DO, fault tests
  migrations/ Phase 3 — D1 schema and migration history
  src/        Phase 3 — job admission, AI, tools and replies
docs/         Committed design, contracts and status
docs/local/   Git-ignored environment/access notes (not committed)
```
