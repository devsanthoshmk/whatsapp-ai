# Queue prototype (Phase 2)

Signed intake, retry/DLQ behavior, receipt Durable Object and fault tests. Contract and limits
are in [`docs/queue.md`](../../docs/queue.md).

```sh
npm ci
npm run typecheck
npm test
```

Use `wrangler.toml` for the local prototype and `wrangler.live.toml` for the deployed
consumer. The live config binds `WORK` to `chat-assist-work`; after the durable receipt the
consumer sends a normalized envelope and acks only when Phase 3 accepts it. Remove the
binding to return to receipt-only behavior. Do not add AI, tools or reply logic here; that
belongs to Phase 3 ([`docs/worker.md`](../../docs/worker.md)).
