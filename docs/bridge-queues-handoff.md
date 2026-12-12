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

Before cutover, drain any needed events using the old bridge release. The new bridge removes its legacy SQLite outbox on startup. Building and deploying the Worker bindings, producer and consumer is follow-up work.
