# Worker (Phase 3)

This is the Cloudflare application layer: queue consumer, AI, tools, context and replies.

**Current state:** `wrangler.toml` points at `src/index.ts`, but `src/` is not present in this
checkout. Do not deploy from here until the Phase 3 source exists. Read
[`docs/worker.md`](../docs/worker.md) and [`docs/status.md`](../docs/status.md).

- `queue-test/` — Phase 2 code; see [`docs/queue.md`](../docs/queue.md).
- `migrations/` — Phase 3 D1 schema, not yet wired to a consumer.
- `wrangler.toml` — Phase 3 placeholder configuration.
