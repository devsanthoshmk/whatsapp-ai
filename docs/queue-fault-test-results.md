# Queue fault test results

## Hosted Cloudflare smoke test

On 2026-12-12, the synthetic harness was deployed to a disposable Cloudflare Worker with its own event queue, dead-letter queue and SQLite Durable Objects. The account subscription check showed no Workers Paid subscription. The Worker required a temporary harness token and a separate webhook signing key. All submitted events were generated fixtures.

The first hosted run exposed a compatibility issue that local Wrangler had missed. The queue consumer rejected valid deliveries at its `instanceof ArrayBuffer` check, then retried them until dead-letter delivery. The consumer now validates the decoded envelope and accepts both an `ArrayBuffer` and a byte view. A regression test covers both, including a view into a larger buffer.

The fixed hosted deployment passed all nine scenarios:

| Check | Observed hosted result |
| --- | --- |
| Harness authorization and webhook signature | Unauthorized and tampered requests returned `401`. The fixture produced no receipt. |
| Success and exact duplicate | Both submissions returned `202` and were acknowledged. The event had one durable receipt. |
| Transient `429`, `500`, `503`, `504` and synthetic `507` | Each retried once, then acknowledged with a receipt on attempt two. |
| Persistent `400` and `507` | Each exhausted four delivery attempts. The dead-letter consumer observed each event once. Neither had a success receipt. |
| Interruption after writing a receipt | The first invocation wrote a durable receipt and threw before acknowledgment. Cloudflare redelivered the event and the consumer logged `queue_duplicate_delivery` before acknowledging attempt two. |

The statuses model downstream application failures. The test did not consume actual CPU, memory, or account quotas to exhaustion. It did not send WhatsApp messages, call AI providers, or change the existing Worker or VM.

After verification, both queue consumers were detached and the temporary Worker and queues were deleted. The Cloudflare API showed no remaining test queues or Durable Object namespaces.

## Local baseline

On 2026-12-12, Wrangler 4.173.1 served the queue prototype on IPv4 loopback with disposable signing material and dedicated persistence. The Worker received synthetic two-message `messages.upsert` batches. The test used the real HTTP handler, local Queue bindings, and the SQLite Durable Object consumer.

| Check | Observed result |
| --- | --- |
| Strict TypeScript and unit tests | Type checking and all five webhook tests passed, including a simulated enqueue failure returning `503` and decoding queue bodies as either an ArrayBuffer or a byte view. |
| Signed original and exact replay | Both requests returned `202`. The consumer recorded the original and acknowledged the replay as a duplicate. |
| Invalid webhook input | A tampered body and a stale timestamp returned `401`. A mismatched envelope ID and a history batch returned `400`. An over-limit UTF-8 body returned `413`. |
| Mixed batch with same-ID conflict | The valid original, exact duplicate, and conflicting body were consumed together. The first two were acknowledged. Only the conflict was redelivered, and Wrangler moved it to the dead-letter queue after four failed attempts. |
| Receipt integrity and restart | Read-only SQLite inspection found one receipt for two messages, with the original body digest. Restarting Wrangler with the same state and submitting the original again produced a duplicate acknowledgment. |

The restart check verifies persistence of completed receipts. The local Queue delivery and dead-letter behavior were exercised using Wrangler's simulated Cloudflare bindings.

## Local fault harness

The independent run sent signed fixtures with random envelope and message IDs and one to four messages per envelope. It started a separate Wrangler server and queried its authenticated observation endpoint. Read-only SQLite inspection confirmed seven unique receipts for seven completed events and zero successful receipts for the two dead-lettered events.

| Fault or condition | Observed result |
| --- | --- |
| Missing harness authorization | Submitting a webhook or reading an observation returned `401`. The event produced no receipt. |
| Signed event outside the synthetic fixture scope | The harness refused to enqueue it and returned `503`. The event produced no receipt. |
| Transient simulated HTTP `429`, `500`, `503`, `504`, and `507` | Each event first returned `202` at the webhook. The consumer retried once and acknowledged the second attempt, with one Durable Object receipt. |
| Persistent simulated HTTP `400` and `507` | Each event exhausted four total attempts. The dead-letter consumer recorded the event once and no success receipt was written. |
| Interruption after a durable receipt and before acknowledgment | The first attempt persisted the receipt and threw before acknowledging. Redelivery reused the receipt and acknowledged successfully. |
| Mixed successful and interrupted items in one batch | The already-acknowledged sibling was later redelivered. Each event still had exactly one durable receipt. Queue delivery can repeat even when a sibling has already completed, so durable effects must be idempotent. |
| Restart with the same local persistence | Observations and receipt state remained readable. Restart coverage checks completed records and does not establish persistence of undelivered local messages. |

The synthetic `507` exercises the consumer's response to an application-level resource error. The interruption exercises a thrown failure after a durable write. These tests do not measure Cloudflare CPU, memory, or quota exhaustion. The full harness passed again in a fresh local state directory after adding the queue body compatibility fix.

### Reproduce locally

From `worker/queue-test`, create a private temporary directory with separate random harness credentials. Run the following in a shell with Wrangler on the path:

```sh
npm ci
npm run typecheck
npm test
umask 077
test_dir=$(mktemp -d)
printf 'WEBHOOK_KEY=%s\nHARNESS_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$test_dir/fixture.env"
printf 'Test directory: %s\n' "$test_dir"
wrangler dev -c wrangler.harness.toml --local --ip 127.0.0.1 --port 8798 \
  --persist-to "$test_dir/data" --env-file "$test_dir/fixture.env"
```

In a second shell in the same package directory, set `test_dir` to the path printed above and run:

```sh
node --env-file="$test_dir/fixture.env" harness-run.ts http://127.0.0.1:8798
```
