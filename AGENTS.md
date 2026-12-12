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
5. Before any remote or access command: `docs/local/ENVIRONMENT.md` (git-ignored). If it is
   absent, stop and ask for the local environment notes.

Do not scan `git log`, deleted plans, `.rebuild-backup/`, unrelated phase docs, or the whole
codebase to infer architecture. If a fact is missing, read the owning doc or ask. Do not
create a second source of truth.

## Rules

- **Docs are part of every change.** Update the owning doc in the same change as the code. A
  behavior, contract, limit, deployment or status change without a doc update is incomplete.
  If no doc needs changing, say so explicitly in the final response.
- **TypeScript only** for application code, tests and Node scripts. Run strict type checks
  and the phase tests before handing back changes. `./scripts/check.sh` runs both packages.
- **GCP E2** is only the persistent WhatsApp connection and webhook/action gateway. Keep
  its code, memory, disk and egress bounded.
- **Cloudflare** owns retrieval, storage, search, processing, AI, tool calls and replies.
- **Zero cost** is a hard requirement. Verify current official pricing before infrastructure
  changes. Never enable a paid resource without explicit approval. Billing alerts are not a
  guarantee; flag anything that cannot guarantee zero cost.
- **No secrets or WhatsApp content** in Git, docs, logs or commit messages. Local access
  details live only in `docs/local/ENVIRONMENT.md`.
- **No second WhatsApp socket.** Replies must go through the same bridge.
- **Do not claim lossless delivery.** The bridge → Cloudflare hop is best effort. Retries
  begin after the queue accepts an event.
- **One source of truth per topic.** Link instead of duplicating. Update `docs/status.md`
  when deployment state changes and the owning phase doc when a contract changes.
- **Delete stale docs** instead of leaving them to confuse the next agent. A doc that is not
  in `docs/README.md` is not maintained.
- **Reference only when needed.** Open `docs/reference/bridge-operations.md` only when
  implementing or validating a bridge operation.

## Definition of done

A change is not done until all of these are true:

1. Strict type checks and the relevant tests pass.
2. The owning doc is updated in the same change.
3. `docs/status.md` is updated if built or live state changed.
4. `docs/README.md` is updated if a doc was added, removed or renamed.
5. The final response lists the docs touched, or says why none changed.

## Project shape

```text
bridge/       Phase 1 — Baileys gateway (deployed on the E2 VM)
worker/
  queue-test/ Phase 2 — queue ingress, consumer, receipt DO, fault tests
  migrations/ Phase 3 — D1 schema, not wired to a consumer yet
  wrangler.toml Phase 3 placeholder; worker/src is not in this checkout
docs/         Committed design, contracts and status
docs/local/   Git-ignored environment/access notes (not committed)
```
