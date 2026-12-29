# Documentation map

This directory is organized by the three phases, not by history. Read only what the task
needs. `docs/status.md` is the single source of truth for what is built and what is deployed.

## Read rules

1. Apply the [root agent rules](../AGENTS.md) and the scoped rules for the paths you edit.
2. Open the phase contract for the task:
   - Phase 1: [`bridge.md`](bridge.md)
   - Phase 2: [`queue.md`](queue.md)
   - Phase 3: [`worker.md`](worker.md)
3. Read [status](status.md) when the task depends on what is built, deployed or pending.
4. For changes that add load, change infrastructure or enable a service, read the
   [cost guardrails](deployment.md#cost-guardrails).
5. Open `docs/reference/bridge-operations.md` only when implementing or validating a
   specific bridge operation. It is a catalog, not an introduction.
6. Before accessing deployed services, follow [Machine setup](#machine-setup).
7. Before delegating, read [Subagent profiles](subagents/README.md).

Do not read old plans, deleted docs, `.rebuild-backup/`, or git history to infer the current
design. If something is missing, update the owning doc or ask.

## Map

| Topic | Document | Read when | Owns |
| --- | --- | --- | --- |
| Current state | [`status.md`](status.md) | Work depends on built/live state | Built/live state, blockers, next steps |
| Architecture | [`architecture.md`](architecture.md) | Changing phase boundaries or data ownership | Phase boundaries, invariants, data ownership |
| Phase 1 contract | [`bridge.md`](bridge.md) | Changing or deploying the bridge | Auth, events, operations, subscriptions, delivery, pairing |
| Phase 1 catalog | [`reference/bridge-operations.md`](reference/bridge-operations.md) | Implementing one operation | Operation names and Baileys mappings |
| Phase 2 contract | [`queue.md`](queue.md) | Changing intake, retries or consumers | Queue ingress, retry, DLQ, receipt DO, limits |
| Phase 3 contract | [`worker.md`](worker.md) | Building the consumer, AI or reply path | Bridge client, context, AI/tools, durability, reply |
| Deployment | [`deployment.md`](deployment.md) | Deploying, rolling back, or changing load or infrastructure | VM, queue Worker, app Worker, cost guardrails |
| Local environment | [Machine setup](#machine-setup) | Before accessing deployed services | Per-machine access and tooling |
| Delegation | [Subagent profiles](subagents/README.md), [Sol](subagents/gpt-6.2-sol-low.md), [Helium](subagents/gemini-helium.md) | Before delegating | Routing and observed model fit |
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

## Machine setup

1. Use your existing Git credentials to check out `main`. Start with `AGENTS.md` and
   [`status.md`](status.md); no session export or particular agent tooling is required.
2. For local checks, use Node.js 22.18+ and npm. Run `npm ci` in `bridge/`, `worker/` and
   `worker/queue-test/`. See [Local checks](#local-checks).
3. For operations, create your own git-ignored `docs/local/ENVIRONMENT.md`. Record the
   workspace paths, runtime, local ports, access method, expected cloud accounts/projects,
   resource IDs and any machine-specific commands. Get those details through authorized
   account discovery or an approved private channel. Keep credential values in your
   credential store; Git access does not grant cloud access.
4. Use the cloud client available on your machine. Confirm the active account, target
   resources and permissions against your local notes before operating. Use
   [`deployment.md`](deployment.md) for the shared release and rollback procedure.

## Local checks

For a code change, use the commands in the affected package's `AGENTS.md`.
To run strict type checks and tests for all three packages, run `sh scripts/check.sh`
from the repository root.
