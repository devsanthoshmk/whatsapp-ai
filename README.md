# Chat Assist

A WhatsApp AI assistant built around a persistent Baileys bridge on a free-tier GCP `e2-micro`
VM and Cloudflare Workers for queueing, AI, tools and storage.

## Current state

Read [docs/status.md](docs/status.md) for deployed versions, verification results and open
blockers.

## Three phases

| Phase | Owns | Code |
| --- | --- | --- |
| 1. Bridge | WhatsApp socket, events, operations, pairing | [`bridge/`](bridge/) |
| 2. Queue | Signed intake, retries, dead-letter, durable receipt | [`worker/queue-test/`](worker/queue-test/) |
| 3. Work | AI, tools, context, state, reply | [`worker/`](worker/) |

## Checks

```sh
./scripts/check.sh
```

## Pi preview CLI

Use Node.js 22.18+ with the Worker dependencies installed. The CLI reads the Work preview
token from `WORK_PI_PREVIEW_TOKEN`, the private Unix socket path from `WORK_PI_PREVIEW_SOCKET`,
and chat aliases from the absolute path in `WORK_PI_PREVIEW_ALIASES`. Store your alias file under
`docs/local/`. Each alias pins one exact bridge session and chat. For a real preview, record
the current session ID and the chat JID you intend to arm. Refresh the alias if the bridge
session changes. The `kind` and group `participant` fields control the synthetic message key.

Example alias file for local use, with fictional identities:

```json
{
  "team": {"sessionId":"preview-local","chatJid":"120000000000@g.us","kind":"group","participant":"15550000001@s.whatsapp.net"},
  "self": {"sessionId":"preview-local","chatJid":"15550000001@s.whatsapp.net","kind":"self"},
  "dm": {"sessionId":"preview-local","chatJid":"15550000002@s.whatsapp.net","kind":"dm"}
}
```

Start local Work from the repository root. Use a fresh local token and copy the printed
`socketPath` into the next command. Stop the process when finished. Its D1 and Durable
Object state is temporary and the AI binding returns a fixed fixture response.

```sh
export WORK_PI_PREVIEW_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
export WORK_PI_PREVIEW_ALIASES="$PWD/docs/local/preview-aliases.json"
node worker/cli/preview-local.ts &
export WORK_PI_PREVIEW_SOCKET='<printed socketPath>'
```

`arm` opens a single chat window for incoming bridge events. With a TTY, omit the alias
to pick one from a numbered menu. The default window is 600 seconds. For automation,
pass the alias explicitly, take `previewId` from stdout, and send synthetic text on stdin.
Supply a stable message ID when you need an injection to deduplicate on retry. `results`
reads recent receipts and can select a single job by ID.

```sh
node worker/cli/preview.ts arm team 300
preview_id='paste-preview-id-here'
printf '%s\n' '@AI Summarize this synthetic group message' | node worker/cli/preview.ts inject team "$preview_id" fixture-1
node worker/cli/preview.ts results "$preview_id"
```

Each command writes one JSON value to stdout. The menu goes to stderr. Exit codes are
`0` for success (including an empty results list), `2` for input or configuration errors,
`3` for private transport or response errors, and `4` for rejected or incomplete previews,
including an injection with zero jobs or receipts in `failed` or `reconcile`. The
`jobs[].effects` values are proposed actions and can contain chat content. Keep result
output private. Preview effects make zero WhatsApp sends.

For hosted Work, follow the [private preview setup](docs/deployment.md#hosted-pi-preview).
The same commands use the remote service binding when `WORK_PI_PREVIEW_HOSTED=true`.
Each command makes one preview request with no automatic polling or retry. Local commands
consume zero cloud quota.

For a controlled live canary, `canary <alias> [ttlSeconds [--from-me]]` reads the exact trigger text
from stdin and emits a short-lived gate value. The command is local and the resulting
value applies to one live job when configured on Work. See the
[release procedure](docs/deployment.md#hosted-pi-preview).

## Documentation

Start with [docs/README.md](docs/README.md). It routes each task to exactly one phase doc and
explains what not to read.

Local machine, account, queue, D1 and VM access notes are in the git-ignored
`docs/local/ENVIRONMENT.md`. They are intentionally not committed.
