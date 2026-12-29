# Implementation status

**Read when:** you need the current built/deployed state before choosing work.
**Source of truth:** this page. Phase contracts are in [`bridge.md`](bridge.md),
[`queue.md`](queue.md) and [`worker.md`](worker.md).

**Last verified:** 2026-12-29 UTC for the Bridge, Queue and Work rollout.

## Success reaction before reply deployed

Work version `0b0b93e7-fbcb-4b8a-affc-8927f601cd81` serves 100% of traffic with
the same bindings as its predecessor. Work attempts ✨ before sending reply text.
Type checking and all 125 Work tests passed, including a relay order check.
WhatsApp phone display remains unverified. Restore Work
`13412d88-af43-4337-8566-5355779e5ad2` to roll back.

## Bridge operator alert rollout staged 2026-12-29 UTC

The Bridge recipient guard and optional sender metadata passed type checking and all
23 Bridge tests. The staged build passed a no-send guard probe on the VM. The live
Queue bundle was checked to confirm it ignores the optional fields. The egress
timer, nftables quotas, December ledger and cutoff flags passed preflight.

Activation is blocked on the Cloud Billing precondition. The project reports
`billingEnabled: true` while both the CLI and the Cloud Billing API report
`open: false` for its linked account. Account-level free-tier eligibility could
not be confirmed. The active Bridge service was not restarted. The staged build
is under `/opt/chat-assist-bridge/operator-alert-20261229.stage`. A verified
copy of the live artifact is at `/opt/chat-assist-bridge/dist.pre-operator-alert-20261229`
for rollback after a future activation. Live reconnect and guard verification
remain pending.

The held Bridge code, tests and contract are on
[`hold/bridge-operator-alerts-and-metadata`](https://github.com/devsanthoshmk/whatsapp-ai/tree/hold/bridge-operator-alerts-and-metadata).
Once the linked billing account is active and free-tier capacity is verified, bring
that branch up to date with `main`, run the Bridge checks, and follow the
[Bridge rollout and rollback procedure](deployment.md#phase-1--bridge).
Verify that the existing WhatsApp session reconnects, the live guard rejects a
mismatched recipient, and Queue receives the optional metadata before enabling
private failure alerts through the [Work rollout procedure](deployment.md#operator-alerts).

## Queue optional metadata forwarding deployed 2026-12-29 UTC

Queue version `0ad429b1-2689-409b-96a4-6605781c0ae7` serves 100% of traffic.
The version retains the Work and legacy service bindings, secret binding, both
Durable Object namespaces and enabled relay mutation gate. The existing consumer
still uses batch size five, zero batch wait, three retries and the same DLQ.
Both queues were empty after promotion. The authenticated relay reported the
same open Bridge session, a read-only relay operation returned 200, and the
public mutation path returned 404.

The current Bridge can omit the optional metadata. Queue tests cover forwarding
and stable chunk identity with and without it. A live enriched handoff remains
unverified until the Bridge build is activated. To roll back this Queue update,
restore `70c90aff-97ff-4ca1-b66e-32ba0fab8a75`.

## Google Gemma synthetic diagnostics deployed 2026-12-29 UTC

Work version `44b290a1-6f8b-4c51-b5db-00e998441222` served 100% of traffic in this rollout.
Binding comparison passed, including `WORK_PI_FAILURE_ALERTS_ENABLED=false`.
All existing credentials were retained. Google requests and routing are unchanged.

Two hosted synthetic greetings each reserved one Google attempt and captured a
Workers AI reply using 44 reserved neurons. The first logged `pi_model_timeout`
with no recorded Google HTTP response. Live tail did not capture the second
attempt's reason. Neither attempt established a schema rejection or a successful
Google primary response. Both replays returned their stored capture without more
inference. Relay, reaction, alert and public search counters stayed flat.

Work type checking and all 124 Work tests passed. Restore Work
`b1b44b21-c07b-4be7-92c8-962fe64a8830` to remove the diagnostic change.

## Work harness reliability deployed 2026-12-29 UTC

Work version `b1b44b21-c07b-4be7-92c8-962fe64a8830` served 100% of traffic before
the synthetic diagnostics release.
The live binding comparison matched the previous version except for the explicit
`WORK_PI_FAILURE_ALERTS_ENABLED=false` gate. The dedicated preview token was rotated
without changing the other secret bindings. Workers.dev, preview URLs and invocation
logs remain disabled. The hourly cron remains active. Migration `0016` and the
diagnostics column were verified in live D1.

A live authenticated synthetic greeting produced one captured reply. Google metered
one attempt and Workers AI completed the job using 44 reserved neurons. Replaying
the same message key returned the same capture without additional inference. Relay,
reaction, alert and public search counters did not increase. This proves the hosted
fallback path; a successful Google primary response with the new schema still needs
live verification.

To roll back Work, restore `ecdf7763-6496-4ffa-8144-d3efa94a1fec` and leave migration
`0016` installed. The prior version has its prior preview credential. Queue and Bridge
were outside this deployment.

## Pi failure diagnostics deployed 2026-12-29 UTC

Migration `0016_work_pi_failures.sql` is applied. The diagnostics release served 100% of traffic before the harness
reliability rollout above. The version metadata matched the prior binding
configuration, including secret bindings, variables and gates. The post-release
read found no new live Pi jobs, so live diagnostic capture is still unverified.
Earlier terminal failures have no diagnostic backfill. For rollback, restore Work
`f73291bc-5798-4f16-8ce5-446e917f7bbe` and leave the additive migration installed.
See [Pi failure diagnostics](worker.md#pi-failure-diagnostics).

## Loading reactions deployed 2026-12-29 UTC

Work version `13412d88-af43-4337-8566-5355779e5ad2` removed the 32-per-UTC-day
reaction ceiling. Usage accounting and the shared D1
budget remain active. The Bridge egress timer was active and its ledger showed
about 107 MiB of application traffic for the month at preflight. Work bindings
matched the prior version. All 124 Work tests passed, including 34 reaction
requests in one UTC day. Phone display after this rollout remains unverified.
Restore Work `44b290a1-6f8b-4c51-b5db-00e998441222` to roll back.

Queue now starts [early handoff](queue.md#early-handoff-for-ai-mentions) for possible
AI mentions after durable enqueue. The previous two live jobs reached Work after
4.1 and 5.5 seconds. Post-rollout phone timing remains unverified. To undo early
handoff alone restore Queue `dc154bcc-e1e1-41d1-95fa-e1dd26b7d5d2`.

The live consumer now has a verified zero batch wait. Work starts the first
moon at admission before history capture and job startup. To undo only the timing
change, restore Work `9dc1b21d-b3f6-47aa-a37d-570120c68190` and set the Queue
consumer batch timeout back to one second.

Bridge and Queue allow gated reactions. Work has `WORK_LOADING_REACTIONS_ENABLED=true`
at 100% with migration `0015` applied. The bridge reconnected to the same session,
the public reaction route returned 404 and the Queue backlog was empty. The prior
Worker bindings were preserved. A live phone trigger was not verified before rollout.
See [reaction behavior and limits](worker.md#loading-reactions).

For rollback restore Work `9479f925-2de5-4537-ab0d-815a3c1b6a74`, then Queue
`62f62325-3ee2-4885-b0de-114a6ccc6fa8`. If reverting the bridge, restore
`dist/src/link.pre-moon-20261229` as `dist/src/link.js` and restart. Leave
the additive migration installed.

## Manual outgoing triggers deployed 2026-12-29 UTC

The bridge now assigns reserved text IDs. Pi accepts manual outgoing triggers in
eligible chats, including self-chat. The staged bridge passed a simulated send on
the VM. The bridge reconnected to the same session and the Queue backlog was zero
before Work rolled out to 100%. Work bindings matched the previous version.
No real phone trigger was verified during this rollout. For rollback, restore Work
`ff34ff23-d0af-4a61-810e-b017febd1fcd` before restoring the bridge backup
`dist/src/operations.pre-manual-20261229` as `dist/src/operations.js` and restarting.

## Headline

Chat Assist is live for triggered `@AI` / `@assist` messages across all eligible ordinary
WhatsApp DMs and groups. The bridge is linked and `open`, the Queue relay and Work reply
gates are enabled, and `chat-assist-work` is serving the all-chats build with Google Gemma
primary routing, Workers AI fallback, history, conversation state, keyed Tavily public
search and operator alerts enabled. Group creation remains gated off.

**Checkout checks (2026-12-29):** `sh scripts/check.sh` passed all strict type checks and
223 tests (Bridge 23, Work 123, Queue 77); `git diff --check` passed and the Work deploy
bundle builds locally. Migrations `0001`–`0016` are applied; the all-chats and raw
model-markup changes add no migration.

## Live resource state

| Resource | Name | Current state |
| --- | --- | --- |
| GCP VM | `whatsapp-baileys-vm`, `us-central1-a` | RUNNING; `chat-assist-bridge.service` active, linked, state `open`; `link.connected: true`; `RELAY_MUTATIONS_ENABLED=true`. Old `whatsapp-baileys.service` disabled/inactive. |
| Cloudflare Worker | `whatsapp-ai-worker` | Deployed legacy engine; idle rollback only. |
| Cloudflare Worker | `chat-assist-event-queue` | Active version `0ad429b1-2689-409b-96a4-6605781c0ae7`; `RELAY_MUTATIONS_ENABLED=true`. Private named `WorkRelayEntrypoint`; public `/work` remains `404`. |
| Cloudflare Worker | `chat-assist-work` | Active version `44b290a1-6f8b-4c51-b5db-00e998441222`; no public routes, `workers_dev=false`, `preview_urls=false`. |
| Queue | `chat-assist-whatsapp-events` | 24 h retention, batch 5, zero batch wait, 3 retries; dead-letter `chat-assist-whatsapp-events-dlq` has no consumer. |
| D1 | `whatsapp-ai-db` | Migrations `0001`–`0016` applied. Work holds bounded Pi jobs, previews, history, conversation state, public usage, Google usage and alert ledgers. |
| Durable Objects | `QueueReceipts`, `BridgeLink`, `PiWorkJob` | Receipts only; hibernating single-bridge relay; SQLite per-job Pi state. |
| Cron | `chat-assist-work` | Hourly bounded retention purge and stored-reply recovery; no model calls. |

### Active Work bindings and gates

- Secrets present by name only: `RELAY_CALLER_KEY`, `TAVILY_API_KEY`,
  `WORK_OPERATOR_ALERT_JID`, `WORK_PI_GOOGLE_GEMMA_API_KEY`, `WORK_PI_PREVIEW_TOKEN`.
- `WORK_PI_ENABLED=true`, `WORK_PI_ALL_CHATS_ENABLED=true`, `WORK_PI_JID_ALLOWLIST=""`,
  `WORK_PI_LIVE_CANARY=""`, `WORK_PI_HISTORY_ENABLED=true`,
  `WORK_PI_HISTORY_JID_ALLOWLIST=""`, `WORK_PI_CONVERSATION_ENABLED=true`,
  `WORK_PI_PUBLIC_SEARCH_ENABLED=true`, `WORK_PI_GOOGLE_GEMMA_ENABLED=true`,
  `REPLY_ENABLED=true`.
- `GROUP_TOOL_ENABLED=false`, `WORK_OPERATOR_ALERTS_ENABLED=true`,
  `WORK_PI_FAILURE_ALERTS_ENABLED=false`,
  `WORK_PI_SKILL_SELECTOR=native`, `WORK_PI_SKILL_SELECTOR_APPROVED=false`,
  `WORK_PI_GEMINI_DECISIONS_VERIFIED=false`, `WORK_PI_TAVILY_KEYLESS=false`.
- Budget defaults: `MAX_AI_NEURONS_PER_DAY=9000`, `MAX_D1_WRITES_PER_DAY=90000`,
  `MAX_JOBS_PER_DAY=2000`, `MAX_GROUP_TOOLS_PER_DAY=50`.

## Production path

```text
WhatsApp
  ↕
VM: chat-assist-bridge.service (active, linked, open; sole socket)
  → signed POST /events (messages.upsert subscribed, notify only)
  → outbound WSS /link relay for read-only operations and gated mutations

chat-assist-event-queue
  ├─ /events → Queue → receipt DO → WORK binding → chat-assist-work → D1 + models
  ├─ /link and read-only relay operations
  ├─ named WorkRelayEntrypoint (service-binding only; mutations enabled)
  └─ /bridge/v2/archive → whatsapp-ai-worker (legacy rollback shadow)

chat-assist-work
  ├─ all admitted ordinary DM and group triggers → Pi durable job → reply via relay
  └─ POST /v1/tools/groups.create → GROUP_TOOL_ENABLED=false (no caller)
```

All-chats admission accepts ordinary `@s.whatsapp.net` DMs, ordinary `@lid` DMs (preferring
the trusted phone alias where supplied) and `@g.us` groups, while rejecting status,
broadcast, newsletter, hosted and malformed JIDs. Exact allowlists remain fail-closed when
all-chats is disabled. Replies, group creation, budget caps and preview/canary restrictions
remain independently gated. Delivery through WhatsApp remains best effort: the queue retries
only after acceptance.

## Verification on 2026-12-26 UTC

- **Hosted preview:** an authenticated synthetic preview in the verified test DM reached a
  `ready` job with captured reply `preview-google-ok-1226`. A replay of the same synthetic
  message key returned `created:0, duplicates:1` with the same receipt and no extra model
  call. Ordinary text and an empty `@AI` mention returned no job and no model call.
- **History, conversation and research:** in the same preview window, two turns captured
  history and conversation state and the follow-up returned the mocked code `cedar-1226`.
  A web-search turn reserved one keyed Tavily search (`work_pi_public_usage.searchs=1`,
  reads `0`, selectors `0`) and captured a cited Cloudflare Workers `100,000` requests/day
  answer with its source URL.
- **Google provider note:** during the 2026-12-26 previews, the Google Gemma endpoint
  returned `503 UNAVAILABLE` (high demand) or timed out. Each attempt reserved one Google
  ledger call and fell back within the same durable stage to Workers AI, which produced the
  captured reply. Google primary success was previously observed on the 2026-12-21 build;
  Google primary remains enabled with fallback verified.
- **One-shot live canary:** with an exact self-chat allowlist, a matching fingerprint and
  reply plus both relay gates open, one signed Queue `/events` canary job reached `replied`
  (`pi_relay_bytes` reserved 163,840) with no second model call on retry. Temporary canary
  values were then cleared.
- **All-chats production proof:** with `WORK_PI_ALL_CHATS_ENABLED=true`, empty allowlists
  and the production reply/relay gates enabled, one signed Queue `/events` incoming DM from
  the verified test identity was admitted and reached `replied`. The bridge accepted the
  outbound send. History and conversation capture both recorded the turn, and the same
  fallback/relay budgets applied. No `GROUP_TOOL_ENABLED` or group creation was exercised.
- **Ledger after verification (`work_daily_usage`, 2026-12-26 UTC):** 8 Workers AI calls,
  396 estimated neurons, 314 estimated D1 writes, 9 preview requests, 327,680 reserved Pi
  relay bytes, 3,584 estimated Pi DO rows, 0 group tools. `work_pi_google_usage` holds 3
  calls for the Pacific day; all three fell back because the provider was unavailable.
  Cloudflare account usage showed similar low single-digit percentages of free ceilings.
- **Residual observation:** the two live-path proofs used signed `/events` envelopes, so a
  fresh phone-originated WhatsApp inbound after the final all-chats enablement has not yet
  been observed in this run. The bridge, Queue, Work and relay path is deployed and ready
  for that message.

## Remaining gates and follow-ups

1. **One real phone message after rollout:** send a plain-text `@AI` or `@assist` message
   from any allowed phone to confirm live WhatsApp inbound in the newly widened mode.
2. **Group creation stays off:** `GROUP_TOOL_ENABLED=false` and no internal caller exists;
   enabling it requires a separate explicit decision and the checks in
   [deployment.md](deployment.md).
3. **Optional skill selectors stay off:** only the native catalog is active; `clef` and
   `gemini` remain disabled pending verification and approval.
4. **Google provider availability:** monitor for recovery; fallback keeps replies working
   within the Workers AI free-tier budget. Do not add paid capacity or overage.
5. **Legacy rollback assets retained:** `whatsapp-ai-worker`, the old bridge service and
   the legacy `/bridge/v2/archive` route remain installed but unused.
