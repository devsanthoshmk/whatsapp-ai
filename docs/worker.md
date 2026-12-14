# Phase 3 — Work Worker

**Read when:** building the queue consumer handoff, AI call, durable job state or the reply
path.
**Source of truth:** this page for the Phase 3 contract; [`status.md`](status.md) for what is
deployed; [`bridge.md`](bridge.md) for the bridge API; [`queue.md`](queue.md) for intake,
retries and the handoff sender.

## Implemented slice (2026-12-14)

The first production-shaped slice is a separate Worker, `chat-assist-work`, in `worker/src`.
It has **no public route** and `workers_dev = false`; the only current caller is the Phase 2
consumer through a `WORK` service binding. A second internal route serves one explicit tool,
`groups.create`, but it is neither on a public URL nor wired to the AI loop.

```text
Phase 2 consumer
  → durable receipt
  → WORK service binding POST /v1/handoff (normalized text envelope)
  → D1 admission: work_envelopes + work_jobs, unique per session + message key
  → one Workers AI call per job (pinned free model, no tool loop)
  → compose and store the reply
  → gated POST through the relay → bridge → WhatsApp
  → Phase 2 acks only when the handoff accepted and every owned job is stable
```

What this slice deliberately does **not** do: a model-driven tool loop, context retrieval,
history, media, or effects for events other than live text upserts. Those remain the target
contract below and are not built yet. The one tool route is a separate, directly called
internal surface and never runs inside a model call.

## Handoff contract

Phase 2 sends a normalized envelope; it is a strict subset of the signed queue envelope.

```json
{
  "version": 1,
  "envelopeId": "uuid",
  "event": "messages.upsert",
  "receivedAt": 1760000000000,
  "sessionId": "session-id",
  "itemCount": 2,
  "items": [
    {
      "key": {
        "id": "message-id", "remoteJid": "chat@s.whatsapp.net", "fromMe": false,
        "participant": null, "participantAlt": null, "remoteJidAlt": null
      },
      "kind": "text",
      "text": "bounded text",
      "timestamp": 1760000000
    }
  ]
}
```

| Rule | Value |
| --- | --- |
| Version | exactly `1` |
| Envelope ID | lowercase UUID grammar (v4-shaped; chunk IDs are derived deterministically by Phase 2) |
| Event | one of the five Phase 2 events; only `messages.upsert` carries items in this slice |
| Session | non-empty, at most 128 characters, or `null` |
| Items | at most **5** per envelope; `itemCount` at most 1,000 |
| Item text | at most **2,000** characters; `kind` is `text` or `unsupported` |
| Message key | `id` plus nullable `remoteJid`, `fromMe`, `participant`, `participantAlt`, `remoteJidAlt`; unknown keys rejected |
| Body | at most **64 KiB**, read with a streaming cap |

A large `messages.upsert` is split by Phase 2 into chunks of five items and at most 60 KiB of
encoded JSON per chunk. Chunk 0 keeps the original envelope ID; later chunk IDs are a
UUID-shaped SHA-256 of `<original-id>:chunk:<index>`, so a retry or redelivery produces the
same IDs and the Phase 3 marker deduplicates them. The `itemCount` on each chunk is the number
of items in that chunk, not the original batch size. A delivery is bounded to at most **8
chunks / 40 items**; a larger upsert is rejected as `too_many_items` before any chunk is sent,
so there is no partial admission or stranded sibling. The consumer retries that delivery and
the broker dead-letters it after the final attempt.

`POST /v1/handoff` returns JSON `{accepted, created, duplicates, skipped, states, code?,
retryable?}`. Phase 2 acknowledges the queue message only for HTTP 2xx with `accepted: true`.
A non-2xx, an unreadable body, `accepted: false` or a missing binding is a retryable handoff
(outside the tested local path, a missing binding falls back to receipt-only behavior). The
handoff is not a second queue: it is one bounded fetch under the same queue delivery.

## Admission and effect identity

D1 tables (additive migrations `0005_work_jobs.sql`, `0006_work_retention_index.sql` and
`0007_group_tool_usage.sql`):

| Table | Purpose |
| --- | --- |
| `work_envelopes` | One marker per envelope: event, item count, admission state, created/duplicate/skipped counts, reject code, timestamps |
| `work_jobs` | One row per effect: session, full message key, job state, AI/usage fields, reply text and reply idempotency key |
| `work_daily_usage` | Daily jobs, AI calls/neurons, replies, rejects, group-tool attempts and estimated D1 writes |
| `work_meta` | Small maintenance key/value row (last retention purge) |

- The envelope marker starts `pending` and becomes `complete` only after every item has been
  considered. A crash before or during admission is resumed by the next delivery; a completed
  marker suppresses a second admission.
- `work_jobs` has `UNIQUE (session_id, effect_key)`. `effect_key` is SHA-256 over the session
  and the **full** message key (`remoteJid`, `fromMe`, `id`, `participant` and LID aliases).
  A new envelope ID that re-emits the same WhatsApp message therefore makes no second job.
- A replay returns the stored envelope job states, `duplicates: 1` and never calls the model
  or relay again.
- If an old envelope is redelivered while some rows still exist from a partial admission, the
  remaining items are inserted and the marker is completed. Existing rows are not duplicated.
- Jobs and complete envelope markers older than **30 days** are purged in bounded batches
  (`PURGE_LIMIT = 2,000`) by the handoff path or the hourly cron; an abandoned `pending` marker
  is purged after one day. That is four times the documented 500-events/day operating point, so
  normal intake stays below cleanup; a sustained abnormal burst of chunked envelopes can leave a
  backlog for a later purge, and the shared daily D1 budget stops new admission before the
  backlog can grow without a write backstop. The actual cost is the number of rows deleted, not
  the limit. The delete count and the marker are charged to the daily D1-write estimate after
  the fact, so cleanup cannot be mistaken for free work.
- An existing effect is recognized before its job write budget is reserved, so a new envelope
  that re-emits a known message costs only the envelope marker.
- A chunk failure does not stop the remaining chunks; the delivery retries and every admitted
  chunk replays its stored outcome.

## Eligibility

Only a live text message in an ordinary DM or group can become work:

- `fromMe: true` is skipped (`from_me`).
- Non-text content, an empty text after trimming, status/broadcast/newsletter chats and any
  chat outside the allowlist are skipped (`non_text`, `unsupported_chat`,
  `chat_not_allowlisted`). Phase 2 still sends them as `unsupported` items so the envelope
  marker accounts for them.
- The allowlist is exact and fail-closed; an empty value processes nothing. Only
  `@s.whatsapp.net` and `@g.us` JIDs are accepted, at most 20 entries.
- `WORK_TEST_JID_ALLOWLIST` is the only allowlist. The committed value is empty; a deploy may
  set one synthetic, non-dialable JID for the live proof.
- A missing session is skipped as `session_missing`; it is not executed.
- The allowlist is checked again before a resumed job calls AI or the relay, so narrowing it
  in configuration stops later work.

## Job lifecycle

| State | Meaning |
| --- | --- |
| `admitted` | Durable; not yet claimed |
| `running` | Claimed with a run token and a 60-second lease |
| `ready` | Reply stored; the reply path is disabled/gate-closed, or a transient reply failure is waiting for a redelivery |
| `replied` | The relay returned a valid success body; message ID stored when present |
| `failed` | Model/prompt failure; retryable while attempts remain |
| `rejected` | Permanent policy/budget rejection (`daily_ai_cap`, allowlist, etc.) |
| `reconcile` | Ambiguous or conflict outcome (session changed, unknown outcome, idempotency conflict, auth/relay failure); never auto-resent |

- `MAX_JOB_ATTEMPTS = 2`; each claim increments `attempts` and sets a new run token.
- A live run token keeps ownership through the send. Only a claim older than `JOB_LEASE_MS`
  (60 seconds) can be reclaimed, and only while attempts remain.
- An hourly cron (`0 * * * *`) finishes stored replies whose runner disappeared and finalizes
  stale claims, including an expired `ready` lease with no attempts left. It never calls AI,
  because prompts are not stored. Running claims are left alone for two leases
  (`RECOVERY_STALE_MS`) before recovery touches them.
- A handoff is accepted only when every owned job is in a stable state. A still-running or
  retryable job returns `accepted: false`, so the queue redelivers instead of losing work.
  `ready` with a stored reply and no run token is stable when the reply path is disabled,
  gate-closed, or its bounded attempts are exhausted.

## AI call

- Model: `@cf/ibm-granite/granite-4.0-h-micro`, pinned in `ALLOWED_MODELS`. An unknown
  `AI_MODEL` falls back to this model; paid models cannot be selected by configuration.
- One bounded call per job and **no tool loop**. System prompt plus the bounded user text.
  Input is capped at 2,000 characters, output at 256 tokens, temperature 0.4, timeout 10
  seconds.
- Reply text is normalized (CRLF to LF, control characters removed, blank runs collapsed) and
  capped at **1,000** characters. An empty reply fails the job rather than storing nothing.
- Granite rates used for estimation: **1,542 neurons/million input tokens, 10,158
  neurons/million output tokens**. A conservative **25-neuron reservation** is charged before
  each call and recorded in `work_daily_usage`; measured token usage is stored on the job.
- No provider key is needed or stored; Workers AI uses the account binding. Prompts, replies,
  JIDs and message IDs never reach logs.

## Reply path

The Worker reaches the bridge only through the Phase 2 relay's **private** work route. It is a
named service-binding entrypoint, `WorkRelayEntrypoint`; the queue Worker's public fetch only
routes `/link` and returns `404` for `/work`, so a public URL cannot reach mutation admission
even with a copied token. The public `/link/v1/operations/*` route stays read-only.

```text
POST /work/v1/operations/messages.text        (Service binding RELAY)
  authorization: Bearer HMAC-SHA-256("v1.caller", RELAY_CALLER_KEY)
  x-work-caller: HMAC-SHA-256("v1.work", RELAY_CALLER_KEY)
  x-bridge-session-id: <session captured with the job>
  idempotency-key: wa-work-<job-id>           (stored on the job, reused on every attempt)
  {"jid": "<chat>", "text": "<reply>"}
```

The relay requires the work token, its own `RELAY_MUTATIONS_ENABLED` gate, a session header
and a valid idempotency key. It forwards the same `Idempotency-Key` through the `BridgeLink`
Durable Object to the bridge, which validates it again before `messages.text`.

| Reply result | Job outcome |
| --- | --- |
| `200` with a JSON body containing `result` (message ID or null) | `replied`; store the ID |
| `200` with a malformed body | `reconcile` / `outcome_unknown` — never assume sent |
| `503` / `429` | Up to 2 relay attempts in the run with the same key, then `ready` / `retryable`; a later redelivery may run again while job attempts remain |
| `403 mutations_disabled` | `ready` / `gate_closed` |
| `403` other | `reconcile` / `operation_not_allowed` |
| `401` | `reconcile` / `relay_unauthorized` |
| `409 session_changed`, `outcome_unknown`, `idempotency_conflict` | `reconcile`; do not resend |
| `409` other | `reconcile` / `relay_conflict` |
| `502` / `504` | `reconcile` / `outcome_unknown` |
| other status | `reconcile` / `relay_<status>` |

Gates and defaults:

- `REPLY_ENABLED = "false"` in `wrangler.work.toml`. While false, a job stores its reply and
  stops at `ready` / `disabled`; no relay request is made.
- `RELAY_MUTATIONS_ENABLED = "false"` in the queue Worker. While false, the named work
  entrypoint returns `403 mutations_disabled` and the public `/link` route denies mutations
  regardless.
- A missing or malformed `RELAY_CALLER_KEY` (must be the same 64-hex value as the queue
  Worker's webhook secret) makes the sender `null`; the job stops at `ready` /
  `gate_closed` with `relay_unconfigured`.
- A `409 session_changed` is a stop, not a retry. A relink invalidates old session commands.

## Group creation tool (`groups.create`)

One internal route, `POST /v1/tools/groups.create`, forwards to the queue's private mutation
entrypoint, which calls the bridge's existing `groups.create`. It is tools-only: no model call
and no job change. Each attempt reserves one row in `work_daily_usage` before the relay, so the
route has a hard daily cap. Because this Worker has no route and `workers_dev = false`, the
route is reachable only through an internal service binding; no binding calls it yet, and the
public `/link` relay never routes it.

```text
POST /v1/tools/groups.create                  (internal only)
  x-bridge-session-id: <session captured by the caller>
  idempotency-key: <16–128 safe characters, stable for one intended create>
  {
    "subject": "bounded group name",
    "participants": ["<user JID>", ...],
    "memberShareGroupHistoryMode": "admin_share" | "all_member_share"   (optional)
  }
```

Input is strict and bounded before the relay: subject 1–256 characters, 1–32 unique
participant user JIDs, optional history mode. Unknown keys, group/broadcast JIDs, duplicate
participants and bodies over 16 KiB are rejected. The bridge revalidates the subject,
participant grammar/count and history mode.

| Result | Tool response |
| --- | --- |
| Bridge `200` with a `@g.us` group ID | `200 {"ok":true,"groupJid":"<id>@g.us"}` |
| `200` without a valid group ID | `502 outcome_unknown`; never assume created |
| Queue or bridge mutation gate closed | `403 mutations_disabled` |
| Tool route gate closed | `403 tools_disabled` |
| Missing/oversized session | `428 session_required` / `400 invalid_input` |
| Missing/malformed idempotency key | `400 idempotency_key_required` |
| Invalid input | `400 invalid_input`; malformed JSON `400 invalid_json`; oversized body `413 body_too_large`; non-JSON `Content-Type` `415 json_required` |
| Daily tool cap spent | `429 daily_group_tool_cap`; the rejected attempt consumes no slot |
| Relay `503` / `429` | `503` with `retryable: true`; the caller retries with the same key |
| `409 session_changed`, `outcome_unknown`, `idempotency_conflict` | `409`; stop, do not create again |
| `502` / `504` upstream | `502 outcome_unknown` |
| Missing relay binding or malformed `RELAY_CALLER_KEY` | `503 relay_unconfigured` |
| Missing usage schema or D1 failure | `503 schema_missing`, `retryable: true`; no relay call |

Gates and guarantees:

- `GROUP_TOOL_ENABLED = "false"` in `wrangler.work.toml`. While false the route returns
  `403 tools_disabled` before any relay request. It is independent of `REPLY_ENABLED`.
- Even when enabled, group creation needs the queue's `RELAY_MUTATIONS_ENABLED = "true"` **and**
  the bridge's `RELAY_MUTATIONS_ENABLED = "true"`. The bridge also enforces the session and the
  idempotency receipt, so a retry with the same key replays a completed create instead of
  creating a second group.
- `MAX_GROUP_TOOLS_PER_DAY` defaults to the hard self-cap of **50** and can only be lowered.
  One attempt is reserved with a conditional D1 upsert before the relay; malformed input,
  a closed gate and an unconfigured relay are rejected first, but a relay attempt that fails
  or replays still consumes its slot. An invalid value or `0` fails closed with
  `429 daily_group_tool_cap`.
- The tool never picks participants or a subject itself; a caller supplies them explicitly.

## Budgets and free tier

Self-imposed caps are hard stops, checked before the spend:

| Budget | Cap | Basis |
| --- | --- | --- |
| AI neurons/day | **7,000** | 70% of the 10,000 free neurons/day |
| AI call reservation | **25 neurons** | Conservative; typical granite call is about 3–4 neurons |
| D1 writes/day | **30,000** | 30% of the 100,000 free writes/day |
| D1 write budget/job | **12** | Covers insert, claim, finish, usage and index writes; actual is about 8 |
| D1 write budget/envelope | **4** | Marker, completion and usage counter |
| Jobs/day | **200** | Keeps AI reservation at 5,000 neurons/day (50% of free) |
| Group tool attempts/day | **50** | Bounds internal Workers, queue, DO and bridge calls; one D1 usage write each |

An invalid or non-numeric cap fails closed to **0**, not to the default. A zero D1 cap stops
before the envelope marker; a zero AI cap admits the job and rejects it before the model.
At 70% of any platform ceiling, stop and re-estimate instead of raising a cap.

Worst-case daily estimate at the 200-job cap:

| Resource | Estimate | Share of free ceiling |
| --- | --- | --- |
| Workers requests | ~200–320 handoffs + 24 cron + health checks; +2 per group tool call (≤100/day) | <1% of 100,000 |
| Queue operations | unchanged Phase 2 path (~3 per small delivery) | with 500 events/day, ~15% of 10,000 |
| D1 writes | ~5,200 (budgeted 12/job + 4/envelope + retention ≤2,000); ≤50 group-tool usage writes | ~5% of 100,000; ~17% of the 30,000 cap |
| D1 reads | ~6,000 | <1% of 5M |
| Workers AI | ≤5,000 reserved, ~700 measured at typical size; group tool 0 | 50% reserved of 10,000; 70% stop respected |
| Durable Objects | 0 new (D1 + cron only) | — |
| R2 | 0 | — |
| D1 storage | ~6 MB at 200 jobs/day × 30 days | <1% of 5 GB |
| Logs | ~2–4 allowlisted lines per event; +1 per group tool call | <1% of 0.5 GB/day |
| GCP | unchanged bridge traffic; one `groups.create` per tool call | existing budget applies |

The group creation tool adds no queue operation and no model call. At its 50/day cap it adds
at most 100 internal Worker requests, one private relay request and one D1 usage write per
attempt, and at most one GCP bridge call per relay attempt. The route is also unreachable from
a public URL and needs the three independent gates; keep it off until an approved caller
exists.

The 10 ms CPU/request free limit is not threatened by this slice: the CPU work is JSON
validation and SQL statement construction; model and relay waits do not consume CPU.

## Logging

One structured JSON line per outcome, with an allowlist of scalar fields: `at`, `name`,
`items`, `bytes`, `code`, `status`, `attempt`, `state`, `created`, `skipped`, `jobs`,
`neurons`. No session IDs, JIDs, message IDs, group IDs, text, prompts, tokens or exception
text. `tool_groups_create` records only `state`, `code` and `status`. `invocation_logs = false`
keeps Workers Logs on the free plan (0.5 GB/day hard stop).

## Acceptance tests

Covered by `worker/test/*.test.ts` and the Phase 2 suite:

- A successful handoff creates one job, stores the reply and replies once.
- A transient relay `503` retries with the same idempotency key; a `409 session_changed`
  stops as `reconcile` and is not resent.
- A replayed envelope returns the stored result and makes no model or relay call.
- A duplicate envelope creates no second job; a new envelope with the same message key also
  creates no second job.
- Admission resumes after a crash before the first insert and after a partial batch.
- An existing effect is recognized before write-budget reservation; the second envelope costs
  only its marker.
- The hourly recovery finishes a stored reply and finalizes an exhausted `ready` lease.
- Retention purges old jobs, complete markers and abandoned pending markers, and charges the
  deletes to the daily estimate.
- Chunks are packed by encoded bytes as well as item count; a delivery over 40 items or 8
  chunks is rejected before any handoff.
- The public fetch does not route `/work`; mutation admission exists only on the named
  service-binding entrypoint.
- The group tool is off by default, rejects widened input before the relay, and returns only a
  validated `@g.us` group ID. A malformed success body is `outcome_unknown`, never a create.
- A mocked end-to-end test drives the real work route, the real queue work entrypoint and the
  real bridge `createLink` over a fake socket, with a mocked `groups.create`: success, all
  three gate denials, idempotency replay/conflict, malformed input and the daily cap.
- A group retry reuses the same idempotency key; a closed gate, stale session or conflicting
  key stops instead of creating a second group.
- Daily AI and D1 caps fail closed before overage; invalid caps fail closed to zero.
- Non-text, from-me, unsupported and non-allowlisted items never become jobs.
- Logs carry counts and fixed codes only.

## Not built yet

- Event-specific effects for `messages.update`, `delete`, `reaction` and receipts. They are
  recorded as envelope markers and acknowledged; they do not mutate jobs.
- Context retrieval, conversation memory, a model-driven tool loop, media and long-context
  history. The explicit `groups.create` tool is not wired into any of them.
- A real-chat allowlist workflow. The only allowlist variable is still the test allowlist,
  committed empty.
- Automatic reconciliation of `reconcile` rows and delivery receipts.
- Reply delivery confirmation beyond the bridge's `200` and stored message ID.

## Boundaries

- No AI, chat archive or search on the bridge.
- No second WhatsApp socket on Cloudflare; replies use the same bridge.
- No direct browser access to the bridge or this Worker.
- No paid resource or paid model without explicit approval.
