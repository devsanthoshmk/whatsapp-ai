# Local bridge event testing

The receiver simulates the Worker webhook on IPv4 loopback. It makes no WhatsApp calls, persists no events, and logs only event names, counters, message directions and view-once payload availability. It verifies the raw webhook signature, rejects stale timestamps and accepts bodies up to 120 KiB. A successful response confirms receipt by this test process. Cloudflare Queues and replay handling are outside the harness.

1. From `bridge/`, run `npm run build`.
2. With the same `WEBHOOK_KEY_FILE` or `WEBHOOK_KEY` configured for the local bridge, run `node dist/test/live-receiver.js`. Set `BRIDGE_TEST_RECEIVER_PORT` to choose a different port.
3. On the same host, point the bridge's `WEBHOOK_URL` at `http://127.0.0.1:8789/events`. Subscribe to the events for the planned test using the [subscription endpoints](bridge.md#event-subscriptions). Record a baseline with `curl -fsS http://127.0.0.1:8789/counts`.
4. Compare counter deltas after each authorized test action. For message upserts, the receiver prints `notify` or `append` and the number of incoming and outgoing messages. It also counts view-once markers without content separately from messages containing a view-once wrapper. Check `GET /v1/status` on the bridge for `webhook.failed` and `webhook.dropped` deltas. Counts reset on receiver restart.
5. Stop the receiver after testing. Restore the previous webhook destination and subscriptions if you changed them for the test.

Use a separate approved browser account to drive inbound tests. Confirm the target chat and the allowed mutations before sending. For account-setting tests, record the initial value, verify the authorized change and verify restoration. The receiver does not need a public tunnel.


## Live observations

On December 12, 2026, a separate WhatsApp Web test account exchanged text with the locally paired bridge account. The test verified incoming text, a bridge reply, edit, delete for everyone, reaction add and removal, and an account bio change followed by exact restoration. Signed callbacks included message upserts, updates, reactions, receipts, contact updates, and connection updates. The receiver reported two dropped callbacks during initial connection and no additional drops during the controlled tests.

The test sender also delivered one synthetic view-once photo. The bridge saw an incoming upsert but found no new downloadable message in its protocol cache. A synthetic test can exercise decryption when a descriptor exists. This live run did not establish download access before or after opening the photo.
