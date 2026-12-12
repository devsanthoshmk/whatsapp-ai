# Queue agent rules (Phase 2)

Read the root `AGENTS.md` first. This package is signed intake, Queue retries, dead-letter and
the receipt Durable Object. It must not run AI, tools or replies; those are Phase 3.

## Docs are part of done

Before you finish any change here:

- Intake, retry, DLQ or receipt contract → update `docs/queue.md`.
- Signature or event shape change → update `docs/bridge.md` and coordinate with Phase 1.
- Built or live deployment state → update `docs/status.md`.
- Doc added, removed or renamed → update `docs/README.md`.
- No doc needed? Say so explicitly in the final response.

## Rules

- Queue operations are the binding limit: about 3 per small delivery. Estimate retries,
  dead-letter and extra consumers against the root `AGENTS.md` ceiling and stop at 70%.
- Acknowledge only after the durable receipt/effect exists.
- Deduplicate envelopes by ID; Phase 3 deduplicates effects by message key.
- The bridge → queue hop is lossy. Never describe it as lossless.
- Do not log payloads or secrets.
- Keep the legacy archive route only as a rollback shadow; it is metadata-only.

## Checks

```sh
npm run typecheck
npm test
```
