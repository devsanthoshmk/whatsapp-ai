# System handoff

## Build history

1. **Phase 1.** Provisioned a Google Cloud e2-micro in us-central1 with Debian, standard disk, external IPv6, and IAP SSH. Paired Baileys as a linked device. The VM maintains the WhatsApp Web connection, normalizes events, and forwards signed batches to a Cloudflare Worker. The owner confirmed a real self-chat reply. D1 originally stored messages, contacts, chats, calls, and group updates; the chat-content tables are now intentionally empty and `CHAT_ARCHIVE_DISABLED=true` keeps them that way.
2. **Phase 2.** Added the V2 bridge, per-chat policies, Workers AI, SQLite job tracking on the VM, and D1 job and quota tracking. Added media preprocessing and kernel egress accounting. The legacy ingest route remains available for capture-only mode.
3. **Conversation and reply handling.** Added strict trigger checks, native group mention resolution, quoted-message extraction, same-chat context, and bounded owner-only history backfill. Added WhatsApp formatting and an editable progress message with a fresh-reply fallback. Filtered protocol placeholders from archive context.
4. **Tools and model routing.** Added DuckDuckGo search with bounded fetches. Routed playful roasts to Gemma and kept Granite for normal and serious text. The roast path requests one short punchline and uses a fallback for empty, truncated, or unsuitable output. The default reply voice is playful; `@ai-s`, `--serious`, or a saved serious mode select the serious style, and summaries, media, tools, and task keywords no longer switch tone on their own.
5. **Replay and sandbox.** Built a synthetic bridge-to-Worker test with a fake WhatsApp socket. Added a local website and CLI with real live-chat selection. Isolated sandbox sessions by client and chat after a CLI verification turn appeared in the browser transcript.
6. **Live state and inspection.** Put a private read-only socket on the linked VM and wired the sandbox to fetch current chat state on each turn. Added per-turn inspection for exact model input, settings, available tools, arguments, results, and timing.

## Production request flow

- [VM entry point](../gce-baileys/src/index.js) owns the Baileys connection and event handlers. [AssistantBridge](../gce-baileys/src/assistant.js) handles triggers, policy cache, the recent message ring, job recovery, local media preparation, and WhatsApp delivery.
- [Worker entry point](../worker/src/index.ts) verifies signed requests. The V2 routes are `/bridge/v2/config`, `/bridge/v2/archive`, and `/bridge/v2/jobs/{prepare,run,status}`. [Worker assistant](../worker/src/assistant.ts) handles admission, quota, job state, and scheduled cleanup.
- Worker config is pulled by the VM. Use Worker-backed policies for supported allowlist and mode changes. Verify the bridge has refreshed its configuration before testing an inbound trigger.
- `!ai`, `@ai`, and `/@ai` trigger the regular path and default to the fun voice. `@ai-s` and `/@ai-s` request serious mode. Direct replies to a known bot message can trigger follow-ups. Inbound contacts and groups are subject to the active allowlist, sender checks, and trigger requirements. Group mentions resolve against group metadata before outbound tags are attached.
- [Assistant tools](../worker/src/assistant-tools.ts) assemble the live snapshot, quotes, and tool outputs. When `GEMINI_API_KEY` is set, [the agent runner](../worker/src/agent.ts) drives Gemini function calling with a minimal toolset: `get_chat` (the single chat-retrieval tool for messages, participants, and assistant-reply provenance) and `search_web` (DuckDuckGo snippets). `get_chat` reads the live bridge snapshot supplied in the signed job payload; it never reads a D1 chat archive. It pages with `before_ms`, searches with `query`, caps results, returns day names in `Asia/Kolkata` by default, marks assistant replies and AI prompts, and excludes deleted, system, and protocol rows. Follow-up turns use a temporary per-chat conversation row (`ai_conversations`, six-hour default TTL) and re-read the live snapshot when needed. Without the key, the older Workers AI path remains a degraded fallback because the D1 chat archive is intentionally disabled.
- [Assistant tools](../worker/src/assistant-tools.ts) also retain the legacy Workers AI tool declarations for the fallback path. Arbitrary result-page extraction remains unavailable.
- [History backfill](../gce-baileys/src/history-backfill.js) can ask the primary phone for older messages on owner summary requests. It requires an anchor, checks the returned sync type and chat, and keeps a bounded short-lived cache. Availability depends on what the linked phone returns.
- [Media preprocessing](../gce-baileys/src/media.js) supports bounded image resizing, audio transcoding, and text extraction from PDFs. Scanned PDFs require an existing text layer. Feature flags, attachment limits, and quota determine availability.

## Models

[Wrangler config](../worker/wrangler.toml) lists the checkout defaults. Verify deployed variables before reporting live behavior.

| Path | Configured default |
| --- | --- |
| Primary text, summaries, tool selection and synthesis (when `GEMINI_API_KEY` is set) | Gemini 3.5 Flash Lite |
| Fallback text and serious synthesis | Granite 4.0 H Micro |
| Playful roast and image understanding | Gemma 4 26B A4B IT |
| Audio transcription when enabled | Whisper Large V3 Turbo |

The Gemini adapter is [a small typed REST client](../worker/src/gemini.ts) rather than LangChain or a Node SDK, because the Worker must stay dependency-light and edge-compatible. It preserves Gemini 3 `thoughtSignature` values across function-call turns, which the API requires. Direct chat search and some history/status replies can run without inference. The sandbox inspector shows which path actually ran.

## Setup, rollout, and operations

1. Use [gcp-setup.sh](../scripts/gcp-setup.sh) for initial provisioning. Review the existing project and billing before running provisioning again.
2. Install both workspaces' dependencies with Node.js 22. Confirm Wrangler is using the intended account with `wrangler whoami`. In an account-wrapper setup, the shell Wrangler profile can differ from the npm-local binary.
3. Apply the [D1 migrations](../worker/migrations) in order for a new database. Use `npm run db:migrate:remote` from `worker` only for the intended remote database. Configure the Worker secrets and VM environment outside the repository. Confirm the Worker and VM use the same webhook signing secret and instance ID. For the Gemini agent, add `GEMINI_API_KEY` with `wrangler secret put GEMINI_API_KEY`; the optional `GEMINI_MODEL`, `GEMINI_MAX_STEPS`, `AGENT_MEMORY_TTL_MS`, and `ASSISTANT_TIMEZONE` variables are in [Wrangler config](../worker/wrangler.toml). Apply migration `0003_agent_memory.sql` before relying on follow-up memory and `0004_purge_chat_archive.sql` to clear stored chat content. Keep `CHAT_ARCHIVE_DISABLED=true` so D1 stays limited to AI state.
4. [deploy-vm.sh](../scripts/deploy-vm.sh) installs the bridge, systemd units, media utilities, and egress guard over IAP. Preserve active environment flags and linked-device auth during updates. Use [show-qr.sh](../scripts/show-qr.sh) for first pairing or when WhatsApp requires re-linking.
5. Check `systemctl is-active whatsapp-baileys` and `journalctl -u whatsapp-baileys` on the VM for connection state. Check the Worker `/health` endpoint and use [watch-live.sh](../scripts/watch-live.sh) when tracing delivery. A local sandbox exit 143 during a deliberate restart identifies the terminated process. Confirm the replacement responds on its loopback URL.
6. Run synthetic tests before testing with real WhatsApp context. Use the [sandbox instructions](../README.md#local-whatsapp-sandbox) for real data and keep the actual WhatsApp smoke test to authorized chats.

## Billing and data boundaries

- The free-tier design uses the existing IPv6 VM and avoids an external IPv4 address. The [egress guard](../gce-baileys/scripts/egress-guard.sh) uses a durable 16 MiB grant ledger with 700 MiB application and 32 MiB IAP SSH budgets per Pacific billing month. The media cutoff is 600 MiB. Exhausting the SSH reserve can block maintenance access until rollover.
- The [billing function](../gcp-billing-guardrail) reacts to budget events. Budget delivery can lag usage, so this is a reactive safeguard. Treat the free-tier target as an operating constraint rather than a billing guarantee.
- The [Worker configuration](../worker/wrangler.toml) defines application limits, including 30,000 estimated D1 writes, 10,000 webhook requests, and 8,500 AI neurons per day in the checkout. Sandbox AI calls use the same Cloudflare account quota. Sandbox IAP reads use the VM's SSH traffic reserve.
- Baileys uses an unofficial WhatsApp Web client. Linked-device availability and phone history can change independently of this service.

## Sandbox request flow

1. The [directory reader](../worker/sandbox/source.ts) reads only `chat_ai_settings`; D1 no longer stores chats or contacts. Locally supplied labels name the chats.
2. [Live state reader](../worker/sandbox/live.ts) runs a chat-scoped GET over IAP SSH to the private [VM Unix socket](../gce-baileys/src/sandbox-state.js). The bridge returns its recent ring plus bounded on-demand WhatsApp history when the endpoint supports it. The linked connection supplies current identity, aliases, and messages. A disconnected bridge blocks the turn. Live attachments and member verification are outside the sandbox.
3. [Runner](../worker/sandbox/runner.ts) seeds the local bridge ring from the live WhatsApp snapshot, uses production bridge and Worker handlers, and keeps only AI settings and conversation memory in in-memory SQLite. The fake socket captures replies and edits locally. Assistant replies are added to the local ring as `Assistant` messages, so follow-up turns and `get_chat` see them without a D1 chat archive.
4. [Server](../worker/sandbox/server.ts) binds to loopback and isolates state by session and chat. [Browser](../worker/sandbox/app.js) and [CLI](../worker/sandbox/cli.mjs) consume the same send endpoint. The CLI reuses a stable session per chat by default, so consecutive `send` commands exercise follow-up memory; set `WHATSAPP_SANDBOX_SESSION` to isolate a run. Quotes must reference a simulated message from the same session and chat.
5. [Inspector](../worker/sandbox/inspect.ts) captures model requests and observable provider response fields. The Worker tool observer records dispatched calls, including explicit routes that skip inference. The browser opens inspection on demand and the CLI returns it as JSON. Provider reasoning summaries appear only when supplied. Inspection data may contain private chat text.

## Last verified in this session

- Real WhatsApp self-chat returned an assistant reply during earlier rollout.
- Live sandbox read Charuleka state through IAP and returned a local reply. Separate tests verified browser/CLI chat isolation and rejection of foreign quotes.
- Live sandbox ran the Gemini 3.5 Flash Lite agent end to end: `get_chat` returned day names, assistant-reply provenance, and deleted-row filtering; the thought-signature replay fixed the second-turn `INVALID_ARGUMENT`; fun and `@ai-s` serious tones both produced local replies. Follow-up turns reused the temporary conversation row. No message was sent to real WhatsApp.
- `worker` type checks and 33 tests pass, including agent tests that feed a live snapshot directly (no D1 message rows) and verify deleted/protocol filtering, provenance, thought-signature replay, memory writes, and the disabled archive gate.
- Production `whatsapp-ai-db` was purged with `0004_purge_chat_archive.sql`: `messages`, `calls`, `group_events`, `events`, `chats`, and `contacts` are at 0 rows. A pre-purge SQL export was kept outside the repository. `ai_conversations` was created; `chat_ai_settings` and `ai_jobs` remain.
- The Worker was redeployed with `CHAT_ARCHIVE_DISABLED=true`, `AI_ENABLED=true`, `AI_MEDIA_ENABLED=true`, and the `GEMINI_API_KEY` secret. `/health` reports AI and media enabled. Production chat tables were re-checked at 0 rows after the deploy.
- The private VM endpoint was installed and the VM service restarted. Inspector changes were verified in the local sandbox. The private sandbox socket on the VM is still the ring-only build; the checkout adds on-demand history. Consult the deployed Worker and VM for their current revisions and active flags.
