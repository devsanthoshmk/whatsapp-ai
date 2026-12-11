<img src="assets/icon.svg" width="64" height="64" alt="">

# whatsapp-ai

Personal WhatsApp assistant and conversation archive designed for 24/7 free-tier operation with **Baileys** on a Google Cloud Always Free `e2-micro` IPv6 VM and **Cloudflare Workers + D1** (Free Plan).

## Architecture

```
WhatsApp Web (wss://web.whatsapp.com over IPv6)
   │  persistent Noise/Signal WebSocket
   ▼
GCE e2-micro (Debian 12, us-central1, IPv6-only external, 10GB pd-standard)
   │  @whiskeysockets/baileys + systemd + kernel nftables egress guard (700 MiB app + 32 MiB IAP SSH)
   │  HMAC-SHA256 signed JSON batches (with on-disk retry queue)
   ▼
Cloudflare Worker (whatsapp-ai-worker, Free Plan)
   │  signature + replay check + daily free-tier write guard
   ▼
Cloudflare D1 (whatsapp-ai-db, SQLite)
   └─ assistant_config, chat_ai_settings, ai_jobs, ai_conversations,
      connection_state, daily_usage — no WhatsApp chat content
```

Use the [deployment and testing runbook](docs/runbook.md) for hosting locations, setup, updates, and verification. See the [system handoff](docs/system.md) for build history, production routing, deployment, and verification. Repository guidance is in [AGENTS.md](AGENTS.md).

## Capture and assistant modes

- **Live chat context:** The bridge keeps a bounded recent-message ring and can ask the phone for older history. The Worker receives that snapshot in the signed job payload; D1 is not a chat archive.
- **V2 assistant:** Kernel-level `nftables` egress guardrail (fail-closed 16 MiB grant ledger), `poppler-utils` + `ffmpeg` media preprocessing, Gemini or Workers AI inference, and allowlisted DM/group trigger rules (`AI_ENABLED=false`, `AI_MEDIA_ENABLED=false` by default for staged rollout). Set `CHAT_ARCHIVE_DISABLED=true` (the checkout default) so legacy archive batches are acknowledged without writing chat rows.

## ₹0 Billing Guardrails

1. **Google Cloud Always Free shape:** `e2-micro` in `us-central1`, `10GB pd-standard` boot disk, **no external IPv4** (`--no-address` + external IPv6 `/96` = $0), **Premium Tier** (1 GB/month free egress).
2. **Kernel-level `nftables` monthly egress guardrail (`gce-baileys/scripts/egress-guard.sh`):**
   - Runs at boot (`Before=whatsapp-baileys.service`) and every **2 minutes** via `systemd`, aligned to the Pacific billing month (`TZ=America/Los_Angeles`).
   - Enforces a fail-closed durable **16 MiB grant ledger** in `/var/lib/whatsapp-egress/` (`sync`ed before expanding kernel quota; charges unclosed chunks on unclean reboot while keeping app egress blocked until initialized).
   - **Budget split:** `700 MiB` general application egress (`500 MiB` warning flag, `600 MiB` `media-blocked-<YYYY-MM>` cutoff consumed by the Phase 2 bridge media guard, `700 MiB` `app-egress-blocked` + `nft` drop + service stop with automatic Pacific month rollover) plus an isolated `32 MiB/month` Cloud IAP SSH (`35.235.240.0/20` port 22) quota reserve. Hitting the `700 MiB` app budget does not block IAP SSH administration, though exhausting the `32 MiB` SSH reserve itself drops SSH until the next Pacific month.
3. **GCP Budget + Cloud Run Function kill-switch (`gcp-billing-guardrail/`):** Triggered via Pub/Sub on a ₹1 / $0.01 budget alert; detaches project billing (`billingAccountName: ""`) if actual spend exceeds `0.01`.
4. **Cloudflare Free Plan:** Hard-enforced daily caps (`100k` req/day, `5M` D1 reads / `100k` D1 writes/day, `10k` AI neurons/day) plus in-Worker `daily_usage` limits configured in [wrangler.toml](worker/wrangler.toml).

## Scripts

- [`scripts/gcp-setup.sh`](scripts/gcp-setup.sh) — Provisions GCP project, IPv6 VPC/subnet, Always Free `e2-micro` VM, and billing kill-switch function/budget.
- [`scripts/deploy-vm.sh`](scripts/deploy-vm.sh) — Installs `poppler-utils`/`ffmpeg`/`nftables` (over IPv6, if missing), Node 22 LTS, 1 GB swap, `gce-baileys`, `systemd` services, Phase 2 `AI_*` env flags, and the kernel `nftables` egress guard over Cloud IAP SSH.

## Synthetic WhatsApp replay

Run `cd worker && WHATSAPP_TEST_TRANSCRIPT=1 npx vitest run test/e2e-bridge.test.ts -t "isolated WhatsApp transcript"`.
The replay feeds synthetic messages and quotes into the production bridge and Worker handlers, runs real chat tools against an isolated in-memory database, and prints the model/tool trace and captured WhatsApp sends and edits. It uses no WhatsApp login or production D1 data.

By default, inference uses fixtures. To run the same replay with Workers AI, also set `WHATSAPP_TEST_REAL_AI=1`, `WHATSAPP_TEST_CF_ACCOUNT_ID`, and `WHATSAPP_TEST_CF_TOKEN` (a token with Workers AI access). This consumes Workers AI quota. Keep replay inputs synthetic.

## Local WhatsApp sandbox

Start from the repository root (Node.js 22+, with both workspaces' dependencies installed):

```bash
cd worker
wrangler whoami
export CLOUDFLARE_ACCOUNT_ID='<account containing whatsapp-ai-db>'
export WHATSAPP_GCP_PROJECT='<project running the linked WhatsApp bridge>'
export WHATSAPP_WRANGLER_AUTH_FILE='<OAuth config file used by this Wrangler profile>'
npm run sandbox
```

Wrangler's OAuth file is usually `~/.config/.wrangler/config/default.toml`.
If you use the Wrangler account wrapper, point to the selected profile's
`.wrangler/config/default.toml`. Run `wrangler login` if signed out. The server
loads the OAuth token at startup, so restart it after a token refresh.
Alternatively, set `WHATSAPP_D1_READ_TOKEN` and `WHATSAPP_WORKERS_AI_TOKEN`, or
use `CLOUDFLARE_API_TOKEN` with both permissions. Keep these values in the server
environment. The browser and CLI only call the loopback server.

Open http://127.0.0.1:8788 and select a live chat. You can
also use the CLI from a second terminal. Each browser page starts a fresh
session. CLI sends reuse a stable per-chat session so follow-ups work; set
`WHATSAPP_SANDBOX_SESSION` to isolate a run:

```bash
cd worker
npm run sandbox:cli -- chats 'Charuleka'
npm run sandbox:cli -- send 'Charuleka' '@ai-s Summarize this chat.'
WHATSAPP_SANDBOX_SESSION='<session ID from send>' npm run sandbox:cli -- reply 'Charuleka' '<message ID from the output>' '@ai explain that'
```

To exercise the Gemini agent locally, export `GEMINI_API_KEY` in the sandbox
server environment. Without it, the sandbox uses the Workers AI fallback.

The sandbox uses the current checkout's bridge, Worker, model routing, and tools.
Each simulated turn reads current chat state from the connected WhatsApp bridge
via IAP SSH. The bridge returns its recent ring and, when supported, bounded
on-demand WhatsApp history; the sandbox never reads chat rows from D1. The VM
must run the bridge with its private sandbox state socket, and the local account
must have the same SSH and sudo access used for VM maintenance. The sandbox
rejects turns if live state is unavailable. It simulates the account owner and
locally enables the selected chat. Replies, edits, and reactions have no route
to WhatsApp. Jobs, AI settings, and temporary conversation memory stay in memory.
Model inference uses the real provider and shares its quota. Gemini calls use
the configured Google AI Studio key. The production chat cooldown also applies
to simulated turns. Chats appear by their JID unless a local label is supplied.
Locally supplied `WHATSAPP_SANDBOX_CHAT_LABELS` names are display labels only;
the agent is instructed never to treat a chat title as a participant.
To supply a locally known name, set `WHATSAPP_SANDBOX_CHAT_LABELS` to a JSON
object mapping chat IDs to display names before starting the server. The
transcript shows only simulated turns. The live view includes messages the
linked bridge has received and still retains, plus any older history WhatsApp
returns on request. Live member verification and attachments are unavailable.
Restart the server to clear sessions.

Open **Inspect AI run** below a simulated input to view the exact model requests
and settings, dispatched tools and their results, model responses, and timings.
The CLI includes the same data in its `inspection` JSON field. Reasoning summaries
appear when the provider returns them. Inspection data can contain WhatsApp chat
text, so keep exported JSON private.
