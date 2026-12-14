# Worker agent rules (Phase 3)

Read the root `AGENTS.md` first. This directory is the Cloudflare application layer: durable
jobs, the AI call and replies through the bridge.

`queue-test/` is Phase 2 and has its own `queue-test/AGENTS.md`. Do not mix the two contracts.

## Current state

`src/` is the deployed `chat-assist-work` slice, configured by `wrangler.work.toml`. It is
internal-only: no route, `workers_dev = false`, reached through the Phase 2 `WORK` service
binding. It admits live text upserts into D1, makes one pinned Workers AI call, stores the
reply and stops at `ready` while either reply gate is off. One explicit, gated
`POST /v1/tools/groups.create` route exists for the bridge's `groups.create`; it reserves one
D1 usage row per attempt under a hard daily cap, has no caller binding, is not deployed, and is
not an AI tool loop. Context, history and media are not built.

`wrangler.toml` retains the old `whatsapp-ai-worker` engine name and a legacy entry point for
rollback. Do not deploy it from this checkout.

## Docs are part of done

Before you finish any change here:

- Handoff, job, AI or reply contract → update `docs/worker.md`.
- Queue intake, handoff sender or retry behavior → update `docs/queue.md` (coordinate with
  Phase 2).
- Built or live deployment state → update `docs/status.md`.
- Deployment or gate procedure → update `docs/deployment.md`.
- Doc added, removed or renamed → update `docs/README.md`.
- No doc needed? Say so explicitly in the final response.

## Rules

- Estimate Workers, D1, Workers AI and Queue usage against the root `AGENTS.md` ceilings
  before adding work. At 70%, stop and escalate; fail closed instead of overage.
- No second WhatsApp socket. Replies go through the queue relay and the same bridge.
- No AI, archive or search on the bridge.
- Effect idempotency by session + full WhatsApp message key, not only envelope ID.
- Keep the model pinned to the reviewed free model; one bounded call, no tool loop in this
  slice. Never put provider keys or bridge tokens in prompts.
- Keep both reply gates off by default. A reply needs the allowlist, `RELAY_CALLER_KEY`, the
  work Worker's `REPLY_ENABLED` and the queue's `RELAY_MUTATIONS_ENABLED` to agree.
- Keep `GROUP_TOOL_ENABLED` off by default. Group creation additionally needs the bridge's
  `RELAY_MUTATIONS_ENABLED`, a session and a stable idempotency key; never widen the tool to
  other group operations.
- No secrets or WhatsApp content in logs.
- Strict TypeScript and the relevant tests before handing back.
