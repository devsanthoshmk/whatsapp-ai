# Architecture

**Read when:** you are new to the project or changing a phase boundary.
**Source of truth:** this page for the target design; [`status.md`](status.md) for what is
actually deployed.

## Target flow

```text
WhatsApp
  ↕
Phase 1 — E2 bridge (one Baileys socket)
  → signed subscribed events
  → Phase 2 — Cloudflare ingress Worker → Queue (retries, DLQ)
  → Phase 3 — Worker / Durable Object consumer
      → AI, tools, durable context, media
      → bridge API for more context
      → bridge API to send the reply
  → WhatsApp
```

## Phase boundaries

| Phase | Owns | Must not do |
| --- | --- | --- |
| 1. Bridge (GCP E2) | WhatsApp socket, linked-device auth, event filtering, signed delivery, typed operations, pairing, recent protocol cache, mutation receipts | AI, chat archive, search, tool calls, media processing beyond bounded download |
| 2. Queue (Cloudflare) | Signed intake, durable acceptance, retries, dead-letter, envelope deduplication, normalized handoff | WhatsApp actions, AI, long-term chat storage |
| 3. Work (Cloudflare) | Durable jobs, effect idempotency, AI call, reply composition and gated send | Opening a second WhatsApp socket, running AI on the bridge, bypassing the queue |

Keep each phase independently deployable. A phase may call the next phase's documented
contract; it must not import the other phase's internals.

## Invariants

- **One WhatsApp socket.** The bridge owns it. Replies use the same bridge.
- **Durability starts at queue acceptance.** The bridge → Cloudflare hop is best effort.
  Never describe the end-to-end path as lossless.
- **Acknowledge after effect.** A queue consumer acknowledges only after its durable effect
  and checkpoint exist. Redelivery is normal; effects must be idempotent.
- **Deduplicate effects by session + WhatsApp message key**, not only by envelope ID.
  WhatsApp can re-emit the same message under a new event ID.
- **No secrets on the wire to the browser.** The Worker holds the bridge relay and bridge
  operator credentials; the browser holds neither.
- **Free-tier ceilings are design constraints.** Estimate against the table in
  [`AGENTS.md`](../AGENTS.md#free-tier-ceilings). At 70% of a ceiling, stop and escalate.
  Fail closed instead of overage, and never auto-upgrade.
- **No paid resource without approval.** No paid Cloudflare plan, paid model, paid GCP
  resource, external IPv4, NAT, load balancer, snapshot or log sink.

## Data ownership

| Data | Owner | Notes |
| --- | --- | --- |
| Linked-device credentials, Signal keys | Bridge SQLite | AES-256-GCM, never copied to Cloudflare |
| Recent message cache | Bridge SQLite | Bounded (256 entries), for protocol lookup and short context, not an archive |
| Mutation receipts | Bridge SQLite | Seven-day retention, prevents duplicate sends |
| Subscribed events in flight | Cloudflare Queue | 24-hour retention on Workers Free |
| Queue receipts | Durable Object | Deduplication by envelope ID and body digest |
| Work jobs and daily caps | D1 | Additive `work_*` schema; effect idempotency by session + message key |
| AI settings, jobs, short memory | D1 | Phase 3 job schema exists; tools, context and memory are not built |
| Chat history, search | Not implemented | Phase 3 must add D1/R2 or on-demand bridge history |
| Media | Not implemented | Phase 3 must add R2 or direct CDN retrieval |

## Current vs target

The bridge and queue are live: the new bridge is the only WhatsApp socket, and the queue
Worker accepts five signed events, records receipts and hands live text upserts to Phase 3.
The first Phase 3 slice is deployed as `chat-assist-work` with AI enabled but both reply gates
off: it creates durable jobs, makes one pinned Workers AI call, stores the reply and stops at
`ready`. It has no tools, context retrieval, history or media yet. The old AI Worker remains
deployed as `whatsapp-ai-worker` for rollback. See [`status.md`](status.md) for the exact
state and blockers.
