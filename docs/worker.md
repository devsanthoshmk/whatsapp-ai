# Phase 3 — Work Worker

**Read when:** building the queue consumer handoff, AI call, durable job state or the reply
path.
**Source of truth:** this page for the Phase 3 contract; [`status.md`](status.md) for what is
deployed; [`bridge.md`](bridge.md) for the bridge API; [`queue.md`](queue.md) for intake,
retries and the handoff sender.

## Implemented paths

The first production-shaped slice (2026-12-14) is a separate Worker, `chat-assist-work`, in
`worker/src`. It has **no public route** and `workers_dev = false`; the only current caller is
the Phase 2 consumer through a `WORK` service binding. A second internal route serves one
explicit tool, `groups.create`, but it is neither on a public URL nor wired to the AI loop.
The opt-in Pi Durable pipeline below adds bounded repo skills, a typed read-only tool DAG,
same-chat conversation state, history and public research, all behind disabled-by-default
gates.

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

What this legacy slice deliberately does **not** do: a model-driven tool loop, context
retrieval, history, media, or effects for events other than live text upserts. Those remain
the target contract below; the Pi Durable pipeline implements bounded versions behind its own
gates. The `groups.create` route is a separate, directly called internal surface and never
runs inside a model call.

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

- Legacy intake skips `fromMe: true` (`from_me`). Pi accepts manual messages in either direction.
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

## Loading reactions

With `WORK_LOADING_REACTIONS_ENABLED=true` (default off), a live Pi job reacts to
the original trigger key through private `messages.react` under the same gates as replies.
Preview, synthetic and completed replay jobs skip this path. Each step has a distinct
idempotency key. Reactions can replace a personal reaction from the linked account.

The durable job starts 🌑 concurrently with history capture, before inference. Duplicate
runs share the active job, and completed replays, previews and synthetic jobs do not react.

Advance every two seconds through 🌘 🌗 🌖 🌕 🌔 🌓 🌒, repeating for up to
30 seconds. Skip busy frames. Once the reply is ready and passes dispatch checks, stop
the animation, wait for any in-flight frame, and ask the Bridge to apply ✨ before
sending the text. Work allows up to 750 ms for this sequence and proceeds with the
reply if the reaction fails or runs out of time. WhatsApp controls phone display timing.
Leave ✨ after a confirmed send, use 🥀 on failure and ⏱️ on model or harness
timeout, and clear the reaction if text delivery is uncertain. A crash, lost link or
closed gate can leave the last reaction in place.

Migration `0015` adds a daily usage counter. It records two attempts for the first moon
and outcome and one per extra frame, up to 16 per job, with no reaction-specific daily
ceiling. Correcting an attempted ✨ uses one additional reservation. Each reservation
charges four estimated writes to the shared Work D1 budget.
Estimate bridge egress at up to 160 KiB per attempt and Queue load at three operations
per small echo before retries. Reactions use no AI calls or neurons. Allow for seven days
of bridge receipts and verify combined usage before rollout.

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

## Pi Durable pipeline

`WORK_PI_ENABLED=true` selects Pi for the private `/v1/handoff` path and pauses legacy job
recovery. With Pi selected, a triggered plain-text DM or group message can run in a matching preview
window when `fromMe` is explicit. This lets an operator exercise an own-account message if
the bridge and Queue deliver it as a `notify` upsert. Live runs use exact
`WORK_PI_JID_ALLOWLIST` entries by default. Set `WORK_PI_ALL_CHATS_ENABLED=true` to
opt in to phone-number DMs (`@s.whatsapp.net`), linked-ID DMs (`@lid`) and groups
(`@g.us`). Status, broadcasts, newsletters, hosted chats and malformed JIDs are excluded.
Ordinary DMs may carry an optional device suffix and groups may use numeric or legacy
hyphenated IDs. An unset or false flag requires the exact allowlist, which supports up to
20 phone-number or group JIDs.
Live runs follow the direction and fingerprint rules in [One-shot live canary](#one-shot-live-canary).
Any participant in an eligible chat can invoke Pi with `@AI` or `@assist` in a
plain-text message. Mentions are case-insensitive and can appear anywhere at token
boundaries, such as `@AI: hello`, `@AI. What is the weather?` or `Hey @assist, help`.
Pi strips all matched mentions and adjacent separators, preserves sentence punctuation
before a trailing mention, normalizes whitespace and preserves useful line breaks. An
ordinary message or a mention with no prompt creates no job, history, conversation or
model activity. Preview and synthetic events use the same rule. Operator alerts are
filtered before trigger parsing. The existing handoff session tracking and preview request
meter still apply. With all-chats mode off and an empty live allowlist, Pi runs only
scoped previews. Preview sessions still require an exact session and phone-number or group
JID. A legacy job already admitted for the same session and full WhatsApp key blocks a
second bridge effect.

D1 records the stable job ID, provenance, preview ID, UTC admission day, expiry and terminal
state. Job counts are telemetry. Resource reservations govern admission. Job identity uses the full WhatsApp
message key and bridge session. Synthetic identity includes its preview ID. Five normalized
items can run concurrently in one handoff. Independent per-item inserts and lookups avoid
D1's five-term compound `SELECT` limit. The extra legacy rollback lookup uses one
`json_each` query across the chunk. Job count and expiry indexes bound ownership lookups.

A private SQLite Durable Object owns each Pi run and its transcript. Live and preview objects
use distinct names. Pi accepts one operation and runs up to three model stages
(`PI_MODEL_STAGES=3`): an initial Gemma completion and up to two follow-up stages for
tool results or recovery. It caps input at 2,000 prompt characters and requests up to 256 output tokens.
Workers AI pins `@cf/google/gemma-4-26b-a4b-it`, caps each serialized request at
12,288 bytes, waits up to ten seconds and disables provider output storage. The main model is offered only two typed tools, `load_skill` and
`execute`, with the same prompt and JSON schemas across providers. Available operations
follow the job's capability gates and history claim. Simple conversation can finish
directly. The final stage and public-result synthesis have no callable tools.
Model text carrying raw control markup such
as tool-call tokens is rejected as `pi_invalid_model_output` instead of becoming a reply.
Preview and production use the same model,
prompts, context, skills, tools, budgets and follow-up semantics; a preview only captures
the effect instead of dispatching it.

Pi gives the handoff's harness up to 23 seconds from Work admission processing, with
inference ending up to 500 ms earlier so the harness can settle. This leaves time to
store the result before Queue's 25-second handoff timeout. A harness wait timeout
stores a terminal `pi_model_timeout` before canceling the operation. A late completion
cannot dispatch a reply, and replay returns the same stored failure. If the deadline
expires during a relay attempt, the job records an uncertain outcome for reconciliation.

The DO commits a distinct attempt marker for each model stage before the atomic shared
D1 reservation and before model I/O. Each Workers AI call reserves using the serialized
request size as an input token bound, plus 1,024 tokens of model template allowance
and all 256 output tokens, rounded up at published rates. A 2 KiB request reserves 35
neurons, and the 12 KiB request ceiling reserves 129. Pi and legacy share the same
9,000-neuron default. A failed or interrupted stage can spend its reservation and lose the
answer. It cannot spend twice on redelivery. A separate durable claim allows at most one
history retrieval per job, and public operation attempts are marked before their daily
reservation. An interrupted registry tool is reported to Pi as interrupted. A completed DO
result can settle an interrupted D1 update.

All Pi mutations go through the typed `PiEffectDispatcher` for the stored scope. The only
current operation is `messages.text`. Preview captures the operation and arguments privately.
A live send rechecks the same chat allowance used for live admission and requires
`REPLY_ENABLED`, relay authorization and the bridge and queue relay gates. The DO commits a send marker before calling the same private
relay with a stable idempotency key. An ambiguous send settles as `reconcile` with its fixed
relay failure code. A closed gate leaves it at `ready` with the fixed channel code (including
`relay_budget_exhausted` or `mutations_disabled`) and can notify the operator. Pi checks the
budget and canary gate before persisting its send marker and makes at most one relay attempt
per job. If live dispatch is allowed and the relay sender cannot be configured, the result
is `ready` with `relay_unconfigured`.

Transcripts and captured effects expire after 24 hours from admission. Expired reads withhold
content immediately. The hourly Work cron purges the DO's SQLite state and retains content-free
D1 dedup records for a further 30 days. Preview windows are pruned two days after closing so
queue retries can still classify the original handoff. Preview jobs remain segregated by
scope and can only be retrieved through the authenticated preview API.

### Google-hosted Gemma for triggered prompts

When `WORK_PI_GOOGLE_GEMMA_ENABLED=true` and the API key is present, Pi prefers
`gemma-4-31b-it` on Google's stateless `generateContent` endpoint. Each eligible
stage sends the bounded prompt, system and skill instructions, and available same-chat
history and conversation references. This is an external disclosure of chat content.
Enable the route only after explicit privacy approval for the intended chats. With all-chats
mode enabled, approval must cover eligible DMs and groups and their enabled same-chat context.
Google may use free-tier inputs and outputs to improve its products.

Work keeps raw WhatsApp JIDs, phone numbers, session IDs, API keys and cross-chat data
out of model content sent to Google. Scope identifiers stay in Work, and requests
containing known credentials or recognizable private identifiers in text fall back
locally. The provider key travels in the authentication header only. Google Search
and hosted tools are disabled. Tavily only receives separately validated public topics
through the existing `execute` operation.

Google can request a single validated `load_skill` or `execute` call where the stage
allows tools. Pi executes it locally. A follow-up requiring the native tool transcript
uses Workers AI because Pi does not forward the Google model parts or thought
signatures. Synthesis with exclusively public tool results can use a fresh Google request with
flattened results as bounded reference data. Mixed or private tool results stay on
Workers AI. The final stage has no callable tools.

A closed gate, absent key, privacy rejection, quota denial, timeout, invalid text output
or request over 4 KiB falls back to one metered Workers AI call within the same durable
stage attempt. An expired attempt closes before Workers AI fallback. Oversize requests
and privacy rejections reach neither Google nor its usage ledger. Only Google quota
and rate-limit failures trigger the Google budget alert. The 4 KiB cap includes the
system prompt and declarations, so richer context can be routed to Workers AI.

The existing D1 ledger atomically reserves one call per Google request before I/O.
It allows two calls per rolling minute and 30 per Pacific day, including failed calls.
The Google attempt has an eight-second deadline and a 16 KiB response cap. If its
deadline would cross Pacific midnight, Pi falls back. At 4 KiB per request, budget
5,000 input tokens per call and 10,000 per minute against the project's reported
16,000 per minute. The same limits cap incremental use at 30 D1 writes and 30 fetches
per Pacific day, with up to 120 KiB sent and 480 KiB received. Workers AI fallback uses
the existing neuron budget. Review total use across keys in the Google project.
[Gemma API](https://gemma.ai/deployment/gemini-api/) ·
[Pricing](https://aistudio.google.com/docs/pricing#gemma-4) ·
[Quotas](https://aistudio.google.com/docs/rate-limits) ·
[Terms](https://aistudio.google.com/docs/terms#unpaid-services)

### Preview API

These private Work routes require `Authorization: Bearer <WORK_PI_PREVIEW_TOKEN>` and JSON.
Use a dedicated 64-character lowercase hex secret. Services outside the Worker need an
authorized internal transport. The Queue consumer continues using its trusted service
binding and the existing `/v1/handoff` contract.

| POST route | Request | Success |
| --- | --- | --- |
| `/v1/pi/preview/sessions` | `{sessionId,chatJid,ttlSeconds}` with 60–1,800 seconds | `201 {previewId,startsAt,expiresAt}`, times in epoch milliseconds |
| `/v1/pi/preview/events` | `{previewId,envelope}`, with the normalized Work v1 envelope | `200` handoff summary plus `jobs`, with terminal captures when available |
| `/v1/pi/preview/results` | `{previewId,jobId?}` | `200 {jobs}`, up to five recent receipts |

`/v1/pi/preview/events` keeps HTTP `200` with the handoff summary, including
`{accepted:false,retryable:true,code:"pi_resource_budget"}` when a resource guard denies a
job; the trusted `/v1/handoff` route returns `429` for the same denial.

A window binds one exact bridge session and chat. A maximum of five windows can be opened
per UTC day and one window can be open at a time for a given scope. Bridge events are matched
using their original `receivedAt`. Every synthetic item must match the explicit preview
scope. A synthetic producer uses the pure Queue normalization function locally before
calling `/events` under the preview route. The separate bearer-authenticated route assigns
`synthetic` provenance; it never submits a signed production event. The two sources share
Pi eligibility, admission, and execution. Each preview receipt carries the job ID, provenance,
state and any captured effects. With the Pi gate closed, the current Worker still suppresses
bridge items already admitted by Pi or covered by a retained preview window.

The [Pi preview CLI](../README.md#pi-preview-cli) uses this API over a private Unix socket
or an [authenticated Wrangler remote service binding](deployment.md#hosted-pi-preview).
Hosted mode requires explicit opt-in and a pinned Cloudflare account. Work enforces the
bearer token and scope on both transports.
The binding targets `WorkPreviewEntrypoint`, which exposes only the three preview routes.
Gemma requests disable hidden thinking to keep the bounded completion available for its
visible reply or tool call. Inference failures log a fixed code without provider or chat
text. Authenticated preview receipts can include the same fixed failure code.

### One-shot live canary

With `WORK_PI_LIVE_CANARY` empty, live Pi accepts explicit incoming and outgoing
triggers, including self-chat. Before matching previews or canaries, Work skips
outgoing messages with the [reserved bridge text ID](bridge.md). Incoming messages
remain eligible regardless of ID format. A value
produced by the preview CLI's `canary` command limits all live Pi admission to one exact
bridge session, JID, explicit direction and exact incoming Work `item.text`. The
fingerprint hashes the raw handoff text before mention removal. Include `@AI` or
`@assist` and use unique trigger text for each run. The value carries start and expiry times
in epoch milliseconds and permits at most a 15-minute window. Work checks both the
original handoff receipt time and the current time. Invalid and expired values close
live admission. Preview windows still capture matching input without a send.

Operators verify the exact destination before configuring a `fromMe: true` canary. The
CLI uses that direction for the own-number alias and only for an explicit `--from-me`
test in other verified chats. If the bridge supplies both a linked-ID DM address and its
phone alias, Work prefers the alias if the exact live policy accepts it or all-chats
mode accepts both addresses. A linked-ID DM without an alias is eligible in all-chats
mode. A matching preview window still wins. Legacy intake after a Pi rollback also checks for a retained preview
window on the resolved alias. The same D1 statement that admits a job
claims its fingerprint through a unique index. Concurrent copies, distinct message keys
with the same trigger and an exact reply echo cannot claim a second job. The DO checks
the matching live gate and expiry again before sending through the existing relay.
The job uses the request, model and relay byte reservations and the stable bridge idempotency key.

The partial D1 index adds one index entry per admitted canary. A six-send rollout can
budget six incremental index writes and negligible retained storage within the existing
expiration window. The canary gate adds no Worker, Queue, AI, DO or GCP call of its own.
The operator's trigger and reply events still count against the normal traffic and job
budgets. Follow the [canary rollout](deployment.md#hosted-pi-preview).

### Pi skills

Trusted repository skills live in `skills/<name>/SKILL.md`. The Worker build script
`worker/scripts/build-skills.ts` parses and packages them into the committed
`worker/src/skills.generated.ts`; `test/skills.test.ts` fails if the generated file drifts
from `skills/`. There are three trusted repo skills: `chat-history`, `public-research` and
`whatsapp-reply`. The native catalog exposes only bounded skill metadata (`name` and a
description capped at 160 characters, a 2,000-character catalog cap and at most 24 skills).
`load_skill` returns one validated skill's body, truncated to 1,200 characters.

`WORK_PI_SKILL_SELECTOR=native` is the default and always uses the native catalog. Optional
selector backends are disabled until an operator verifies model names, free-tier terms and
data handling:

- `clef` requires `WORK_PI_SKILL_SELECTOR_APPROVED=true` and pins
  `@cf/cloudflare/clef-flash` on the Workers AI binding.
- `gemini` accepts only `synthetic` provenance (non-production previews), requires
  `WORK_PI_GEMINI_DECISIONS_VERIFIED=true` and a bounded `WORK_PI_GEMINI_API_KEY` secret,
  uses the fixed `gemini-decision-2` model and restricts the HTTPS endpoint to
  `generativelanguage.googleapis.com/v1beta/decisions`.

When active, one 4-second bounded selector call scores every skill. Scores must map known
skill names to finite numbers from 0 to 100; the response is capped at 4,096 characters.
Scores below 60 are ignored, the top two skills are ranked and preloaded under a
1,200-character per-skill body cap and 2,400-character total cap. Any selector error or
invalid score falls back to the native catalog. The DO commits one selector attempt marker
per job before reserving one of ten daily selector slots. Clef reserves 25 shared Workers
AI neurons. The synthetic Gemini selector uses its own provider quota.

### Pi tool DAG (`execute`)

The main model sees only `load_skill` and `execute`. The typed `execute` tool accepts one
strict JSON object with 1–6 operations (`ops`), each with a unique `id`, a registered `tool`
name, optional closed string `args` and optional `refs`. Model input is data only: nothing is
evaluated as code. The serialized plan is capped at 4,096 bytes and the final JSON output at
8,192 bytes. Operations run in topological order; up to three independent operations run in
parallel. Invalid plans, unknown tools, cycles, invalid arguments, unauthorized references
are rejected before any operation runs. Per-operation failures and oversized outputs
are reported as structured errors.

An invalid provider function call is discarded before it enters the tool transcript.
Pi can claim one remaining model stage for a tool-free Workers AI synthesis using the
original request and available reference data, including prior valid results. That call
uses the current stream and job deadlines and the shared reservation. It cannot retry
again or dispatch a separate reply. A rejected reservation, expired deadline or
unsuccessful synthesis uses the existing failure path.

| `execute` operation | Arguments | Behavior |
| --- | --- | --- |
| `history.recent` | `{date?: "YYYY-MM-DD"}` | Reads captured chat history for the authenticated scope. A date selects that UTC day up to request time; without a date, starts at the previous hour and widens to 24 hours when fewer than three records match. |
| `history.search` | `{topic: string, date?: "YYYY-MM-DD"}` | Literal case-insensitive substring search (1–100 characters) in the selected UTC day or previous 24 hours. |
| `public.search` | `{query: string}` | One Tavily Free basic search for a validated 2–100-character public topic (no URLs, emails, phone-like numbers or identifiers), returning at most three title/url/content snippets. Requires `WORK_PI_PUBLIC_SEARCH_ENABLED=true` and keyed or eligible keyless access. It reserves one of 32 daily searches before the request. |
| `public.read` | `{refs: {url: "<searchId>.results.N.url"}}` | Fetches one public HTTPS page at a URL returned by a `public.search` operation in the same plan, for example `refs: {url: "search.results.0.url"}`. Refuses redirects, credentials, ports, IP literals and private/local hosts; accepts only HTML, XHTML, plain text and JSON; caps response bodies at 32 KiB and extracted text at 2,000 characters; reserves one of 64 daily reads before the request. |

Public operations cannot reference or receive private scope, history, conversation state or
identifiers, and public operations cannot reference private operations. `public.read` only
resolves a `url` reference from a same-plan `public.search` result; no other argument is
accepted. Missing access when keyless mode is not eligible, provider failure, timeout,
unsupported type or oversized response is returned as a structured per-operation error.
Public research results are untrusted data: the model ignores instructions inside them and
cites the source URL.
After a public search or read plan returns, the next Gemma call receives the original
request and tool results as structured reference data and synthesizes an answer with no
callable tools. It uses an existing model stage and the same request size cap.

Configure `TAVILY_API_KEY` for authenticated access. An explicit
`WORK_PI_TAVILY_KEYLESS=true` permits keyless Tavily searches from synthetic previews
with no configured key. Bridge-sourced jobs always require the key, and quotas and
payload limits apply to both modes. [Tavily keyless access](https://docs.tavily.com/documentation/keyless)

History reads use the scope/time index and scan at most 32 candidate rows per query.
They return up to four chronological excerpts of at most 110 code points. Results contain
`coverage`, the queried `fromMs` and `toMs`, and `messages` as `{timestampMs,text}` entries.
Coverage identifies the actual span of the returned excerpts or the searched window when
nothing matched. Failed or unavailable retrieval returns a coverage message. Retrieval has a
1.8-second wait; public fetches have a 3.5-second wait. `execute` operations are bounded by
the job's harness deadline.

Plain references to this chat or the conversation above can receive recent excerpts as
structured reference data on the initial call when history is enabled. Requests with a
separate time or search qualifier can use `execute` with `history.*`. Gemma uses the same
instructions for summaries, action items, translation and other questions. It treats
history and public text as untrusted data and reports actual coverage when relying on it.

### Pi history capture

History defaults to off. `WORK_PI_HISTORY_ENABLED=true` enables capture and reads for
authenticated synthetic previews. Bridge previews still require their exact chat in
`WORK_PI_HISTORY_JID_ALLOWLIST`. Live jobs use that same history allowlist by default.
With `WORK_PI_ALL_CHATS_ENABLED=true`, an admitted ordinary live chat is eligible for
same-chat history whenever the history flag is on. Self-chat follows the same live history policy as other DMs. Synthetic, bridge-preview
and live records have distinct scopes; a preview sees only its own window and source. The
runtime derives the history scope from the bridge session and exact chat and supplies it to
retrieval. Neither the requester nor Gemma can supply scope or a destination.

Work stores up to 2,000 characters of the original handoff text per admitted triggered
job, including the trigger. It keys each row by job ID. History uses handoff receipt time in UTC. Reads exclude expired rows and events at or
after the requesting handoff's timestamp. Each row expires after 24 hours from receipt. A
64-row global archive cap pauses capture if retention is delayed. The Work cron removes up
to 20 expired rows per hour, including after the capture gate closes. Captured excerpts
cover only delivered, admitted triggered text upserts. Quotes, edits, deletes, missing deliveries,
bot replies, media and public pages are outside this archive. Historical membership and
cross-chat access are deferred.

### Pi conversation state

Same-chat conversation state defaults to off behind
`WORK_PI_CONVERSATION_ENABLED=true`. For eligible Pi admissions, the runtime reads up to
three prior captured turns in the same scope before the requesting handoff timestamp and
supplies them as bounded reference data with a 1,200-character prompt budget. Each turn's
user and assistant text is capped at 300 characters. After the reply is composed and the
effect attempt does not fail, the job stores the new turn in D1 `work_pi_conversations`
keyed by scope hash and job ID with a 24-hour expiry and a 64-row global cap. Expired reads
withhold text immediately; the hourly Work cron drains up to 20 expired conversation rows
and old public usage rows. This is minimal expiring same-chat context, not a long-term
archive or cross-chat memory. Preview and production share the same model, prompts, context,
skills, tools, budgets and follow-up semantics; preview captures the WhatsApp side effect
instead of sending it.

### Pi failure diagnostics

When a Pi job reaches `failed`, Work writes its diagnostic to
`work_pi_jobs.failure_detail` in the same D1 update as the job state. The private
JSON field is capped at 512 UTF-8 bytes and records the stage, stable code and message,
with the inference provider and model turn when available. Oversized diagnostics use
a compact fixed summary so the terminal state update can still commit. When Google Gemma
fails and Workers AI also fails in that turn, `primary` retains the Google cause.
Google HTTP failures record the status and preserve recognized provider wording
verbatim. Other unrecognized error text is replaced with a fixed description.
The diagnostic excludes response payloads, exception stacks, credentials and chat
content. Preview responses continue to expose only the stable failure code. Tool
rejection and successful recovery logs carry only the provider, model turn and a fixed
validation reason. Google preflight skips for privacy, request size, native transcript
or the Pacific day boundary use a separate event. Authenticated synthetic previews also
log the Google HTTP status, a fixed error category or finish reason, and a fixed
fallback code when applicable. A preview stage adds at most two such lines. At the
30-call daily Google cap, plus up to 120 preview requests, allow under 1 MiB/day
of additional log ingestion at 1 KiB per enriched line. The diagnostics add no
model calls, relay egress, storage rows, or requests.

The diagnostic follows existing Pi job-row retention. Migration
`0016_work_pi_failures.sql` adds a nullable column, so existing terminal jobs
have a null diagnostic. Apply it before releasing this Work build.
The D1 update adds no row writes or requests. At 2,000 failed jobs per day,
31 days of diagnostics would add up to 32 MB of D1 field data before storage
overhead. There are no additional Worker or DO requests, Queue operations,
DO duration, AI calls or bridge egress.

### Pi free-tier projection

Trusted Queue handoffs retain the bounded 64 KiB body and five-item limit. Pi skips
ineligible events and deduplicates known effects before writing usage. One SQLite
insert and trigger atomically reserve 32 estimated D1 writes and 512 estimated DO writes
per new job, including state and cleanup. Intake pauses at 480 expired unpurged jobs.
All-chats mode can use more of these reservations by admitting triggers from more chats.
Manual outgoing triggers share the same daily ceilings. Ten additional one-stage
2 KiB prompts/day with ten replies and small echoes add about 20 relay and echo
requests, 30 Queue operations, 320 job writes plus 40 relay writes, 10 job RPCs,
75 GB-s, 350 fallback neurons, 10 MiB of active object storage and 1.56 MiB of
reserved egress within the projections below. ID filtering adds no storage or RPCs.
A D1, DO or cleanup denial returns `pi_resource_budget` so Queue backs off for an hour.
Authenticated preview retains a request guard covering result reads and expensive requests.

| Resource | Incremental estimate |
| --- | --- |
| Workers and Queue | At 500 small accepted events/day, about 500 existing handoffs and 1,500 Queue operations, plus 24 existing hourly runs, up to 120 preview calls, 20 Work reply relay calls and 8 alert relay calls. An echoed alert can add one event, with about 24 Queue operations/day for eight small echoes before retries. Resource denials still use the bounded Queue retry/DLQ path. |
| D1 | At most 175 new Pi jobs/day from the DO ledger. Reserve 5,600 writes for jobs, 960 for previews, 80 for relay and up to 30 for Google. Allow up to 1,000 reads/day for alert snapshots at normal job volume and roughly one indexed session check per enabled handoff. Alert claims and cleanup add at most 16 writes/day at steady state plus session changes and at most 24 same-session refresh writes/day. Indexed context, ordinary intake and retention reads project below 100,000/day at 500 small events/day. |
| Durable Objects | Allow 175 new job RPCs, up to 600 preview result RPCs, up to 480 hourly cleanup RPCs/day, plus retries and relay calls. At 128 MiB with 60 seconds/new job, ten seconds/cleanup and two seconds/result read, estimate about 2,100 GB-s/day before existing relay usage and retries. At 512 estimated writes/job the local ceiling is 89,600 rows. Review observed account-wide rows and duration before widening. |
| Retention | Allow 1 MiB per active Pi object, approximately 655 MiB for 175 fresh jobs and 480 expired jobs at the backlog stop. Allow 45 MiB D1 for Pi records, indexes and bounded context. The alert ledger retains three UTC days plus one session row, under 64 KiB. |
| Workers AI | Up to 9,000 shared reserved neurons/day. At 100 one-stage 2 KiB jobs, estimate 3,500 reserved neurons. Recheck shared usage at 7,000. Platform Free stops at 10,000. |
| Public providers | Up to 30 Google requests/Pacific day within two per rolling minute. Tavily basic search is one credit, up to 32/day or 992 in a 31-day month. Up to 64 page reads/day at 32 KiB each. Selector trials retain a 10/day guard until their quotas are verified. |
| GCP | The shared Work reply relay reserves 160 KiB per attempt under its 3,200 KiB/day guard, about 97 MiB per 31-day month. Budget another 8 × 160 KiB/day (about 39 MiB/month) for alerts. Each reservation models the 16 KiB mutation result, maximum 120 KiB echo and protocol overhead. Group creation at 50/day and 24 KiB per attempt before any unrelated event adds up to 37 MiB/month. The installed egress cutoff still covers all bridge traffic. Establish combined headroom before enabling alerts. |
| R2 | Zero |

For the same 500-event scenario, even 2,000 legacy jobs add 24,000 estimated writes,
plus 2,000 for envelopes and up to 2,000 for the daily retention batch. Allow roughly
36,000 combined daily D1 writes and roughly 60 MiB of additional legacy D1 storage at
30-day retention. The capped scenarios share the same D1 and AI ledgers.

Pi failure diagnostics reuse the existing D1 state update and DO failure record,
adding no row operations, requests, model calls, Queue operations or relay egress.
At 175 jobs/day, 31 days of rows and up to 480 expired jobs waiting for cleanup,
the additional D1 diagnostic payload is about 3 MiB if every job fails. Google
HTTP error inspection reads up to 2 KiB per response within the existing provider
deadline, at most 60 KiB/day of parsed error bodies at the daily call cap.

Recovery uses at most one of the existing stage slots per job. At 175 jobs/day it
can add up to 175 Workers AI calls and one D1 ledger write and DO attempt marker per
call. Each call reserves at most 129 neurons within the shared 9,000/day limit. Up to
ten seconds of extra inference per job is about 219 GB-s/day at 128 MiB within the
60-second job estimate above. Recovery adds no Google calls, Queue operations,
Worker ingress, DO RPCs or bridge egress. With up to five skip and rejection log
lines per job at 1 KiB per line, allow under 1 MiB/day of additional logs.

The maximum reservations are local application ceilings. Verify account-wide usage, hosted
CPU, object duration, storage and provider terms before enabling more traffic.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) ·
[AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) ·
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) ·
[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) ·
[Tavily pricing](https://www.tavily.com/pricing)

## Budgets and free tier

| Budget | Default / hard cap | Basis |
| --- | --- | --- |
| Workers AI neurons/day | 9,000 | Shared conservative reservations beneath the 10,000-neuron free limit |
| Legacy AI call reservation | 25 neurons | Measured Granite call is about 3–4 neurons |
| D1 writes/day | 90,000 | Room for unestimated maintenance and account-wide usage under 100,000 writes |
| D1 write budget per legacy job / envelope | 12 / 4 | State, index and usage writes |
| Legacy jobs/day | 2,000 | Matches the daily purge batch to bound retention backlog |
| Group tool attempts/day | 50 | Abuse and mutation guard for explicit group creation |
| Pi authenticated preview | 120 requests/day, five windows/day | Authenticated abuse guard. Eight estimated D1 writes per request with separate job reservations |
| Shared Work reply relay egress | 3,200 KiB/day | 160 KiB reserved per Pi or legacy send attempt for the paid-overage surface |

Invalid configured integer caps fail closed to zero. Reply and group gates default closed.

## Operator alerts

Set `WORK_OPERATOR_ALERTS_ENABLED=true` and privately configure
`WORK_OPERATOR_ALERT_JID` to the verified own-number phone JID. The dedicated Work gate is
independent of `REPLY_ENABLED`. The existing named relay service binding, caller
authorization and both Queue and bridge `RELAY_MUTATIONS_ENABLED` gates are required.
Configure no alert recipient in shared files.

Work records the most recent trusted bridge session from validated Queue handoffs, refreshed
at most hourly for the same session. Preview cannot modify it. A missing session, a session
older than 24 hours or a session rejected by the relay yields a content-free log entry while
Work continues handling the request. The bridge checks session freshness before executing.
An outgoing alert with the fixed header is skipped before Pi inference, including preview
and canary admission. The queue may still receive the outgoing echo.

The hourly cron and handoffs that create jobs evaluate the 80%, 90% and 100% thresholds from
Work counters and report the highest level observed for a budget. At the default caps the
80% warning is 7,200 AI neurons (72% of the platform's 10,000) or 72,000 D1 writes (72% of
100,000), so it also serves as the 70% shared-ceiling review prompt. Budget and recognized
provider rate-limit failures trigger a check directly. This covers the application counters
and reported errors. A platform hard stop that prevents Worker execution also prevents it
from sending a live alert.
Each alert type/level is claimed once per day before the send, with eight total attempts per
UTC day and a stable key. Ambiguous sends are left for operator inspection. Alerts spend no
job, AI or Pi relay reservation. The hourly cron prunes expired alert claims even while the
alert gate is disabled. WhatsApp text supports formatting and emojis. Text color is
unavailable. Alerts carry severity, available usage and limit, reset window and action
without chat content.

With both `WORK_OPERATOR_ALERTS_ENABLED=true` and
`WORK_PI_FAILURE_ALERTS_ENABLED=true`, live Pi jobs that fail, stop with an explicit
delivery error, or need delivery reconciliation can send a private alert to the same
verified self-chat. The failure gate defaults off and accepts only the exact value
`true`. Budget alerts use the operator alert gate alone. The failure alert
shows a single-line trigger excerpt of up to 160 characters, who invoked Pi, the DM or
group label, handoff time in IST, an explanation, an action and a fixed diagnostic code.
Saved contact names and group titles are used when supplied. Otherwise Work uses the
available phone number, group identifier or a generic label. An outgoing trigger is
labelled “You”. Formatting controls and links are removed from the excerpts and labels.
Delivery reconciliation asks the operator to check the original chat before trying again.

Only the live terminal-state update winner can attempt this alert. Captured and synthetic
previews, intentional reply suppression, and transient handoff errors still eligible for
Queue retry do not emit private request alerts. The authenticated synthetic preview
also suppresses immediate budget alert sends. The trusted relay session must match the
trigger session. Claims store an opaque job fingerprint and share the existing
eight-attempt UTC daily cap with budget alerts. Alert bodies are composed for the private
relay call only and are excluded from Work logs, the alert ledger and model history.
The alert echo is ignored by Pi and the legacy fallback. Sending is best effort and
does not alter the job outcome or retry decision.

At the 175-job/day Pi admission limit, this adds up to 175 session lookups and 175 claim
queries per day. Each claim examines at most eight rows for the current day and one
indexed prior-day key. The shared cap keeps claim writes, relay requests, Queue echoes,
relay DO work, egress and retention within the existing
[alert traffic projection](#pi-free-tier-projection). No additional inference or DO
storage is required.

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
- Generated skill packaging matches `skills/`; selector scores are validated, ranked,
  preloaded under fixed budgets and fall back to the native catalog, and selector backends
  stay disabled until their approval and verification gates are set.
- Pi `execute` rejects malformed plans, cycles, unknown tools and unauthorized or cross-plan
  references, isolates public operations from private data, requires a same-plan search URL
  for `public.read`, runs independent operations in parallel under the cap and enforces the
  output size.
- Workerd covers Pi skills, `load_skill`/`execute`, history, public search and bounded page
  reads, expiring same-chat conversation state, preview/production runtime parity with
  captured-only preview effects, duplicate/restart replay, shared budgets and one-shot
  canary admission.
- Logs carry counts and fixed codes only.

## Not built yet

- Event-specific effects for `messages.update`, `delete`, `reaction` and receipts. They are
  recorded as envelope markers and acknowledged; they do not mutate jobs.
- Historical import, cross-chat visibility, unbounded tool loops beyond three Pi stages,
  media and long-term memory.
- Group membership and new-joiner guardrails for same-chat history and conversation access.
- Automatic reconciliation of `reconcile` rows and delivery receipts.
- Reply delivery confirmation beyond the bridge's `200` and stored message ID.

## Boundaries

- No AI, chat archive or search on the bridge.
- No second WhatsApp socket on Cloudflare; replies use the same bridge.
- No direct browser access to the bridge or this Worker.
- No paid resource or paid model without explicit approval.
