# Queue agent rules (Phase 2)

These rules apply to `worker/queue-test/`. Read the [Queue contract](../../docs/queue.md)
before changing intake, delivery or handoff behavior.

- Keep Queue responsible for acceptance, retries, dead-letter and handoff. Work owns
  AI, tools and replies.
- When changing the consumer, acknowledge only after its durable effect and
  checkpoint exist. Follow the [consumer contract](../../docs/queue.md#consumer-contract)
  for envelope deduplication and retries.
- When changing the signature or event shape, check the
  [Bridge contract](../../docs/bridge.md#signed-webhook-delivery) and update it if
  the shared contract changes.
- When changing the legacy archive route, preserve its metadata-only rollback scope.
  See [Live routes](../../docs/queue.md#live-routes).

## Checks

For code changes, run from `worker/queue-test/` before handing back.

```sh
npm run typecheck
npm test
```
