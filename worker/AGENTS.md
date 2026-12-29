# Work agent rules (Phase 3)

These rules apply to Work source, tests, migrations and configuration in `worker/`.
For `queue-test/`, apply the [Queue rules](queue-test/AGENTS.md). Read the
[Work contract](../docs/worker.md) before changing Work behavior.

- Route WhatsApp sends through the Queue relay and existing bridge. Before changing
  admission or sends, check [effect identity](../docs/worker.md#admission-and-effect-identity)
  and the [reply contract](../docs/worker.md#reply-path).
- Before changing model or tool inputs,
  check the [Pi tool contract](../docs/worker.md#pi-tool-dag-execute) and the
  [Google Gemma privacy contract](../docs/worker.md#google-hosted-gemma-for-triggered-prompts).
- Before changing a gate or deploying Work, follow the
  [Work deployment procedure](../docs/deployment.md#phase-3--work-worker) and
  check [current status](../docs/status.md#phase-3--work). Use the Work deployment
  config. The legacy `wrangler.toml` entry point is reserved for rollback.

## Checks

For Phase 3 code changes, run from `worker/` before handing back.

```sh
npm run typecheck
npm test
```
