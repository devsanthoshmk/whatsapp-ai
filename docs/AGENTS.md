# Docs agent rules

This directory is the committed source of truth. Stale docs are a bug, not a cleanup task.

## The doc-update rule

Every agent must update the owning doc in the **same change** as the code. Before finishing:

1. Behavior, contract or limit changed → update the phase doc:
   `bridge.md`, `queue.md` or `worker.md`.
2. Built or live state changed → update `status.md` only. Do not copy status into phase docs.
3. Doc added, removed or renamed → update `README.md` and its routing table.
4. Operation or event shape changed → update `reference/bridge-operations.md`.
5. No doc needed → say so explicitly in the final response.

A code change that alters behavior without a doc update is incomplete.

## Rules

- Use the [cost guardrails](deployment.md#cost-guardrails) when a design or contract
  adds traffic, storage, retries, logs, media or model calls. Record the added load,
  shared headroom and applicable safeguard.
- Link, do not duplicate. One source of truth per topic.
- Delete superseded docs instead of keeping history in `docs/`. Git history is enough.
- `status.md` is the only current-state page.
- No secrets, account IDs or WhatsApp content in committed docs. Local access belongs only in
  the git-ignored `local/ENVIRONMENT.md`.
- Keep each doc short and routed: `Read when` + `Source of truth` at the top.
