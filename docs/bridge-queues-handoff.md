# Cloudflare Queues handoff for WhatsApp events

This document describes the managed Queues option. The [Phase 2 event log plan](event-log-plan.md) covers the SQLite Durable Object prototype.

The bridge sends one timestamped, signed HTTP POST per subscribed Baileys event batch to its configured Worker HTTPS URL. It keeps at most eight requests in flight, with ten seconds per attempt and a 120 KiB UTF-8 envelope limit. There is no local delivery queue or replay. Events can be lost before Cloudflare accepts them, including during Worker outages, saturation, or oversized sync batches. Once Queues accepts an event, Cloudflare handles delivery to consumers.

## Worker producer

1. Implement the webhook endpoint at the configured URL. Read at most 120 KiB of raw bytes and verify the HMAC, freshness, envelope version and event ID per the [bridge contract](bridge.md#signed-webhook-delivery). Validate the event name and payload shape before handing it to the consumer. Keep signing secrets in Worker secrets.
2. Bind a Cloudflare Queue producer and await `env.WHATSAPP_EVENTS.send(...)` before returning 2xx. Use the verified raw body as bytes or check the size after encoding the queue message. The queue message limit is 128 KB, so account for any metadata added by the Worker. Avoid enqueueing the same data both parsed and raw. Do not send the signature secret, login credentials, or pairing challenges to the queue. Return an error on enqueue failure and record a redacted metric. The bridge counts the failure and discards the event. [Queues JavaScript API](https://developers.cloudflare.com/queues/configuration/javascript-apis/) · [Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
3. Expect `messages.upsert.data.messages` to contain multiple records and `messaging-history.set` to contain a complete Baileys batch. Read the optional `sessionId` to scope stored state. Return success for an already accepted event only if acceptance has been durably recorded.

## Worker consumer

Deduplicate by envelope ID and use WhatsApp message keys for effects that could be repeated under different envelope IDs. Apply idempotency durably with the effect or its own durable command. Queue delivery may duplicate or reorder messages. Acknowledge successful messages only after their effects are durable. Retry transient failures and route persistent failures to a dead-letter queue if configured. Keep retries bounded. Fetch media or apply agent workflows from Cloudflare. Discard or reconcile delayed work from earlier account sessions before executing any bridge action. [Delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) · [Retries and dead-letter queues](https://developers.cloudflare.com/queues/configuration/batching-retries/)

Poll bridge status for process-local `failed` and `dropped` counts, and monitor queue failures, lag and retention separately. For a missing chat range, the Worker may use `messages.history` with `messaging-history.set` subscribed. Request small pages because history hits the same webhook body limit. This is best effort and cannot reconstruct arbitrary missing events such as typing, calls, or past deletions.

## Free-tier rollout

Cloudflare currently lists 10,000 daily Queue operations and 24-hour retention on Workers Free. Each write, read, or delete counts per 64 KB block and retries consume additional operations. Keep the account on Workers Free for a zero-cost rollout. Budget for producer and consumer traffic, retries, and any dead-letter processing. Verify plan and limit behavior at rollout and surface quota exhaustion. [Cloudflare Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)

Before cutover, drain any needed events using the old bridge release. The new bridge removes its legacy SQLite outbox on startup.

## Local prototype

The isolated Worker in [`worker/queue-test`](../worker/queue-test/) accepts signed `messages.upsert` batches of type `notify` at `POST /events`. It enqueues the original bytes, returns `202` after the queue accepts them, then records the envelope ID, body digest and message count in a SQLite Durable Object. Queue redelivery of the same envelope is acknowledged after checking the durable receipt. The sink keeps the latest 1,000 receipts. A conflicting body for a retained ID retries up to the configured limit, then goes to the dead-letter queue. The prototype has no WhatsApp action credentials, AI calls or chat archive.

From `worker/queue-test`, run the checks and create a fresh local signing key:

```sh
npm ci
npm run typecheck
npm test
( umask 077; test -e .dev.vars || printf 'WEBHOOK_KEY=%s\n' "$(openssl rand -hex 32)" > .dev.vars )
wrangler dev --local --ip 127.0.0.1 --port 8790
```

Use synthetic signed batches first. Wrangler logs receipt, duplicate delivery and queue errors without printing payloads. This local test leaves the live bridge and Worker alone. Production still needs application consumers with session-scoped message deduplication and stable bridge idempotency keys, live ingress verification, and a decision on recovering events lost before queue acceptance.

The [fault harness and test report](queue-fault-test-results.md) cover transient errors, dead-letter delivery, and interruption after a receipt is written but before acknowledgment.

## Legacy AI bridge ingress

The separate [live Worker configuration](../worker/queue-test/wrangler.live.toml) accepts only `POST /bridge/v2/archive`. It verifies the legacy `X-Webhook-Timestamp` and `X-Webhook-Signature` against the exact request bytes, with a five-minute clock window and a 32 KiB body cap. Use the legacy `WEBHOOK_SECRET` binding. The service binding forwards the signed request to the existing application Worker and passes through its response.

After upstream success, eligible inbound `messages.upsert` events with `payload.upsertType = notify` enter the queue. The ingress waits for queue acceptance before returning that success. Each queued record contains a deterministic event identifier derived from the legacy bridge instance and event ID, along with the event timestamp. Queue records omit chat identifiers, sender names, and message content. The consumer writes only a receipt, with failed deliveries routed to the dead-letter queue after the configured retry limit.

The legacy bridge derives its configuration, archive, and AI job endpoints from the configured origin. Route only its archive endpoint through this Worker. Keep the original application Worker for configuration and AI jobs. The legacy route and the newer bridge's `POST /events` use distinct signature formats.

The [legacy VM patch](../worker/queue-test/deployment/legacy-archive-url.patch) adds the `AI_ARCHIVE_WEBHOOK_URL` override for the installed `4d0bf57` assistant source and puts a batch back into its in-memory buffer if the network request throws. The buffer can still be lost with the VM process. Keep the current bridge credentials, state, and egress guard during rollout. Back up `assistant.js` and the service environment, syntax-check the staged source, and verify the signed route from the VM before restarting. To roll back, restore both backed-up files and restart `whatsapp-baileys.service` once.

### Live rollout status

On 2026-12-12, `chat-assist-event-queue` was deployed with `chat-assist-whatsapp-events` and `chat-assist-whatsapp-events-dlq`. A signed synthetic batch sent twice from `whatsapp-baileys-vm` returned the existing application Worker's `200` response both times. The consumer wrote one durable receipt and acknowledged the duplicate. The original Worker reported its chat archive disabled, and the queue received event metadata only.

The bridge restart during cutover reported a WhatsApp close reason of `401` (`loggedOut`). The original source and service environment were restored from `/var/backups/chat-assist-queue-livowp`. Restarting with the original configuration produced the same `401`. The queue endpoint is available, and the VM has reverted to the original archive route. Relink the WhatsApp device before retrying the cutover and verifying one eligible inbound message. Preserve the previous state and egress ledger during relink.
