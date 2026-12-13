# Worker (Phase 3)

Cloudflare work layer: durable jobs, one pinned Workers AI call and the gated reply path.
Contract and limits are in [`docs/worker.md`](../docs/worker.md); deployment is in
[`docs/deployment.md`](../docs/deployment.md).

```sh
npm ci
npm run typecheck
npm test
```

- `src/` — `chat-assist-work`: internal handoff route, D1 admission and jobs, AI call, relay
  reply, hourly recovery.
- `migrations/` — additive D1 schema. `0005_work_jobs.sql` is the Phase 3 slice; `0004` is
  destructive and already applied, do not rerun it.
- `wrangler.work.toml` — deployment config for `chat-assist-work`. No route,
  `workers_dev = false`; the Phase 2 consumer reaches it through the `WORK` service binding.
- `wrangler.toml` — keeps the old `whatsapp-ai-worker` engine name with a legacy entry point
  for rollback. Do not deploy it from this checkout.
- `queue-test/` — Phase 2 code; see [`docs/queue.md`](../docs/queue.md).

Replies are off by default: `REPLY_ENABLED = "false"` here and
`RELAY_MUTATIONS_ENABLED = "false"` on the queue Worker are independent gates. The committed
`WORK_TEST_JID_ALLOWLIST` is empty, so no chat is processed until an operator sets one.
