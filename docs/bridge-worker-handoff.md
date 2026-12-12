# Worker handoff for bridge actions and login recovery

This change implements only the bridge side. The Worker owns the user-facing recovery URL, authentication, permissions, and event processing. The bridge binds to loopback and authenticates the Worker using `Authorization: Bearer <BRIDGE_TOKEN>`. Keep the token and any Cloudflare Access service credentials in Worker secrets. The browser must never receive those credentials or call the bridge directly.

## Actions

Every registered operation is available over the server-to-server API. Remove `BRIDGE_OPERATIONS` from deployment configuration. Apply the application's authorization per user, account, action and destination before the Worker sends an operation. Avoid exposing an unrestricted authenticated bridge proxy. The [bridge contract](bridge.md#worker-contract) and [action catalog](bridge-capabilities.md#operations) cover discovery, validation, and idempotency.

Use `GET /v1/status` to detect `operator_required` and obtain the current `sessionId`. Persist and compare session identity when storing account-specific state. Include `X-Bridge-Session-Id` on every action, using the literal `legacy` if the bridge reports a null ID for an older session. A 409 `session_changed` means queued work needs reconciliation. A 428 `session_required` means a session ID was omitted. Bind queued actions to the session captured when the work was created, including retries. Use a new idempotency key for a new action in the new session.

## Build the recovery link in the Worker

1. Expose an authenticated administrator page, for example `/admin/whatsapp/link`. Restrict who can open it and change state, apply CSRF protection, and rate-limit starts by user and bridge. A link sent to the operator should open this page and require the normal Worker login. Keep phone numbers, QR payloads, and codes out of the URL, storage, logs, analytics, and any shared cache.
2. Check bridge status. Offer relinking when it reports `operator_required`, including on a first install. Use a button or form to start pairing. An authenticated page view by itself should not start a pairing attempt.
3. Send `POST /v1/pairing` with JSON `{"method":"qr"}` or `{"method":"code","phone":"15551234567"}`. The phone is a country code followed by the national number, 5–15 digits with a nonzero first digit and no plus sign. HTTP 202 returns `{id,method,state,expiresAt}`. The bridge allows one attempt, throttles starts to one per 30 seconds, and times out after two minutes. A healthy connection, current attempt or cooldown returns 409 `pairing_unavailable`.
4. Associate the bridge attempt ID with the initiating administrator session on the Worker. Poll `GET /v1/pairing/:id` about every two seconds through the Worker and forward only that administrator's attempt. The response contains the same fields plus a transient `qr` or `code` while waiting. Render the QR locally on the page using the latest payload. For phone mode, show the generated eight-character code and tell the operator to enter it in WhatsApp under Linked Devices and Link with phone number. No SMS or PIN input is sent back to the bridge. Set `Cache-Control: no-store` on all recovery responses and pages. [Baileys QR pairing](https://baileys.wiki/authentication/qr-code) · [Baileys phone-code pairing](https://baileys.wiki/authentication/pairing-code)
5. Handle the attempt states `starting`, `waiting`, `connecting`, `linked`, `failed`, `expired` and `cancelled`. Hide challenges when the bridge stops returning them. A successful scan or code entry moves through `connecting` while the socket restarts. Show completion only after `linked` and a fresh status of `open`. On errors, expiration, or 404 `pairing_not_found` after a restart, refresh bridge status before offering another attempt. If WhatsApp confirmed the link before the attempt deadline, the socket can continue reconnecting after the UI attempt times out. Check bridge status before offering another link.
6. To cancel an unconfirmed attempt call `DELETE /v1/pairing/:id`. Success returns 204. A confirmed connection cannot be cancelled through this endpoint. Revoke access to the admin recovery route promptly if the operator's role changes.

The bridge retains its HTTP listener while WhatsApp is unavailable. It uses Baileys `connection.update` for QR refresh and connection state, `requestPairingCode` for phone pairing, and persists the confirmed linked credentials encrypted. Starting a recovery attempt replaces the previous auth and protocol cache and assigns a new session ID. Subscriptions survive. Only one WhatsApp socket is owned at a time. The latest attempt and challenges live in memory. If the bridge itself is down, a tunnel or infrastructure outage must be resolved before recovery can start.

### Action payload changes

- For `channels.react`, send `serverId` from the channel post's `server_id`.
- For `chats.mute`, send the absolute `muteEndTimestamp` in Unix milliseconds, or null to unmute.
- For `messages.pin`, send `duration` in seconds when pinning. Unpinning uses `pin: false`.
- For an HD image or video, send the normal parent first and use its key in `hdParent` on the second upload. Supported media options depend on `kind`. View-once media cannot be an HD, album, or poll attachment. HD video cannot use GIF playback.

See the [Phase 2 event log plan](event-log-plan.md) for webhook intake and consumer testing. The [Cloudflare Queues handoff](bridge-queues-handoff.md) describes the managed option.
