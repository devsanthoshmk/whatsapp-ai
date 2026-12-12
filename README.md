# Chat Assist

A WhatsApp AI assistant built around a persistent Baileys bridge on a free-tier GCP `e2-micro`
VM and Cloudflare Workers for queueing, AI, tools and storage.

## Current state

Read [docs/status.md](docs/status.md). The short version: the bridge and queue plumbing are
built and tested; the Worker/Durable Object consumer that does the actual work is not in this
checkout.

## Three phases

| Phase | Owns | Code |
| --- | --- | --- |
| 1. Bridge | WhatsApp socket, events, operations, pairing | [`bridge/`](bridge/) |
| 2. Queue | Signed intake, retries, dead-letter, durable receipt | [`worker/queue-test/`](worker/queue-test/) |
| 3. Work | AI, tools, context, state, reply | [`worker/`](worker/) (not yet present) |

## Checks

```sh
./scripts/check.sh
```

## Documentation

Start with [docs/README.md](docs/README.md). It routes each task to exactly one phase doc and
explains what not to read.

Local machine, account, queue, D1 and VM access notes are in the git-ignored
`docs/local/ENVIRONMENT.md`. They are intentionally not committed.
