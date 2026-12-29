# Bridge agent rules (Phase 1)

Read the [Bridge contract](../docs/bridge.md) before changing gateway behavior.

- Keep the bridge bounded to the WhatsApp connection, event forwarding and gateway
  actions. Preserve one socket when changing connection or pairing code.
- Before changing an operation or event shape, consult and update the
  [operations catalog](../docs/reference/bridge-operations.md).
- For changes to webhook concurrency, media caps, retention or cache size, use the
  [cost guardrails](../docs/deployment.md#cost-guardrails) to estimate load and egress.

## Checks

For code changes, run from `bridge/` before handing back.

```sh
npm run typecheck
npm test
```
