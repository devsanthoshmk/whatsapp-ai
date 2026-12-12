# Documentation map

This directory is organized by the three phases, not by history. Read only what the task
needs. `docs/status.md` is the single source of truth for what is built and what is deployed.

## Read rules

1. Read `AGENTS.md` and this page.
2. Before editing a package, read its local `AGENTS.md`: `../bridge/AGENTS.md`,
   `../worker/AGENTS.md`, `../worker/queue-test/AGENTS.md` or `AGENTS.md` in this directory.
3. Read `docs/status.md` once.
4. Open **one** phase doc for the task:
   - Phase 1: [`bridge.md`](bridge.md)
   - Phase 2: [`queue.md`](queue.md)
   - Phase 3: [`worker.md`](worker.md)
5. Open `docs/reference/bridge-operations.md` only when implementing or validating a
   specific bridge operation. It is a catalog, not an introduction.
6. Before any remote or access command, read `docs/local/ENVIRONMENT.md`. It is git-ignored.

Do not read old plans, deleted docs, `.rebuild-backup/`, or git history to infer the current
design. If something is missing, update the owning doc or ask.

## Map

| Topic | Document | Read when | Owns |
| --- | --- | --- | --- |
| Current state | [`status.md`](status.md) | Always, first | Built/live state, blockers, next steps |
| Architecture | [`architecture.md`](architecture.md) | New to the project | Phase boundaries, invariants, data ownership |
| Phase 1 contract | [`bridge.md`](bridge.md) | Changing or deploying the bridge | Auth, events, operations, subscriptions, delivery, pairing |
| Phase 1 catalog | [`reference/bridge-operations.md`](reference/bridge-operations.md) | Implementing one operation | Operation names and Baileys mappings |
| Phase 2 contract | [`queue.md`](queue.md) | Changing intake, retries or consumers | Queue ingress, retry, DLQ, receipt DO, limits |
| Phase 3 contract | [`worker.md`](worker.md) | Building the consumer, AI or reply path | Bridge client, context, AI/tools, durability, reply |
| Deployment | [`deployment.md`](deployment.md) | Deploying or rolling back | VM, tunnel, queue Worker, app Worker, cost guardrails |
| Local environment | `local/ENVIRONMENT.md` (git-ignored) | Before remote/access commands | Accounts, IDs, paths, ports, commands |
| Doc maintenance | [`AGENTS.md`](AGENTS.md) | Editing docs | The doc-update rule |

## Document contract

Every design or contract doc under `docs/` starts with a short `Read when` and
`Source of truth` line. A doc that is not linked from this page is not maintained. When a
contract changes, update the owning phase doc in the same change. When deployment state
changes, update `status.md` only; do not copy status into the phase docs.

**Docs are part of done.** A change that alters behavior without updating its owning doc is
incomplete. If no doc needs changing, the final response must say why.

Historical plans, one-off test logs and superseded designs are deleted, not archived in
`docs/`. Use git history only when the user explicitly asks for it.
