# Baileys Worker demo API

Base URL is https://whatsapp-baileys-demo.sanpro.workers.dev. Every route requires
`Authorization: Bearer <demo token>`. The local token is in the ignored
`.token.local` file. The Worker routes requests to one SQLite Durable Object.

| Method and path | Behavior |
| --- | --- |
| `POST /connect` | Starts or reuses a linked-device connection. |
| `POST /disconnect` | Ends the socket and retains credentials and the archive. |
| `GET /status` | Reports connection state, saved credential use, QR availability, and current-instance event counts. |
| `GET /qr` | Returns pairing data while available. Run `./pair.sh` to scan privately. |
| `GET /self` | Returns the linked account's WhatsApp ID and LID, when available. |
| `GET /search?q=&limit=&after=` | Searches locally synced contact and chat names or IDs. Groups fetched with `GET /groups` also appear in chats. |
| `GET /contacts?q=&limit=&after=` | Lists or searches contacts received from WhatsApp. |
| `GET /chats?q=&limit=&after=` | Lists or searches archived chats. |
| `GET /lookup?number=` | Checks whether an international phone number is registered using Baileys `onWhatsApp`. |
| `GET /groups?q=` | Fetches participating groups live and optionally filters by name or ID. |
| `GET /group?chat=` | Fetches the subject and participant count of a group ID. |
| `GET /messages?chat=&limit=&before=&beforeId=` | Returns archived messages for the WhatsApp chat ID, newest first. Includes plain text when available. Without `chat`, returns up to 100 recent plain-text events from memory. |
| `POST /history?chat=&limit=` | Requests older messages through Baileys using the oldest stored message as an anchor. Returns HTTP 202 and a request ID. |
| `GET /history?id=` | Reports whether the current object instance observed a history event correlated to that request ID. |
| `POST /self-test` | Sends a fixed test message to the linked account's own chat. |
| `POST /group-test` | Sends a labeled AI application test to Weekend Atti, quotes that message in a reply, and reacts to it. |
| `POST /group-admin-test` | Mentions the linked account in Weekend Atti, then tests and restores its description and group-info edit permission. |

Search cursors use the last returned `id`. Per-chat message cursors use the last
returned `timestamp` in Unix seconds and `id`. Limits default to 20 and cap at
100. URL-encode parameter values.

SQLite holds WhatsApp IDs, contact and chat names, message metadata, and plain
text received since the archive was added. Prior in-memory samples cannot fill
the archive. An on-demand request needs an anchor that the linked phone recognizes.
An HTTP 202 confirms submission. The result arrives asynchronously.

Run `bash smoke.sh` against the deployed demo. It reconnects using stored credentials
and sends a self-chat test message. It prints aggregate checks only.

## Local build checks

Use Node 22.18 or newer. From this directory run `npm ci`, `npm run typecheck`, and `wrangler deploy --dry-run --outdir dist`. Wrangler runs the TypeScript dependency preparation script and bundles the Worker without deploying it.
