# Bridge agent rules (Phase 1)

Read the root `AGENTS.md` first. This package is the WhatsApp gateway only: one Baileys socket,
events, operations, pairing and bounded state. No AI, chat archive, search or application logic.

## Docs are part of done

Before you finish any change here:

- Contract, behavior, limit or error change → update `docs/bridge.md`.
- Operation or event shape change → update `docs/reference/bridge-operations.md`.
- Built or live deployment state change → update `docs/status.md`.
- Doc added, removed or renamed → update `docs/README.md`.
- No doc needed? Say so explicitly in the final response.

Do not duplicate contract text in `README.md`; link to the owning doc.

## Free-tier budget

The ceilings and the 70% escalation rule are in the root `AGENTS.md`. Before raising webhook
concurrency, media caps, retention or cache size, estimate requests, egress and disk. At 70%
of a ceiling, stop and escalate; never raise a cap to absorb load.

## Checks

```sh
npm run typecheck
npm test
```

Local state, keys, ports and VM access are in the git-ignored
`docs/local/ENVIRONMENT.md`. Never add a second WhatsApp socket or move AI into this package.
