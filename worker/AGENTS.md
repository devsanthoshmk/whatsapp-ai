# Worker agent rules (Phase 3)

Read the root `AGENTS.md` first. This directory is the Cloudflare application layer: queue
consumer, AI, tools, context, durable state and replies through the bridge.

`queue-test/` is Phase 2 and has its own `queue-test/AGENTS.md`. Do not mix the two contracts.

## Current state

`wrangler.toml` points at `src/index.ts`, but `src/` is not in this checkout. Do not deploy
from this tree or remove the placeholder until the Phase 3 source exists. See `docs/status.md`.

## Docs are part of done

Before you finish any change here:

- Consumer, agent, context or reply contract → update `docs/worker.md`.
- Queue intake or retry behavior → update `docs/queue.md` (coordinate with Phase 2).
- Built or live deployment state → update `docs/status.md`.
- Doc added, removed or renamed → update `docs/README.md`.
- No doc needed? Say so explicitly in the final response.

## Rules

- Estimate Workers, Durable Object, D1, Workers AI and R2 usage against the root `AGENTS.md`
  ceilings before adding work. At 70%, stop and escalate; fail closed instead of overage.
- No second WhatsApp socket. Replies go through the bridge.
- No AI, archive or search on the bridge.
- Effect idempotency by session + WhatsApp message key, not only envelope ID.
- No secrets or WhatsApp content in logs.
- Strict TypeScript and the relevant tests before handing back.
