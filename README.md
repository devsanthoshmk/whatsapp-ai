<img src="assets/icon.svg" width="64" height="64" alt="">

# whatsapp-ai

Zero-cost, 24/7 personal WhatsApp webhook bridge & conversation archive built with **Baileys** on a Google Cloud Always Free `e2-micro` IPv6 VM and **Cloudflare Workers + D1** (Free Plan).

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
   └─ events, messages, chats, contacts, calls, group_events, connection_state, daily_usage
```

## Phase Status

- **Phase 1:** Capture every Baileys event (incoming/outgoing messages, edits, deletions, receipts, reactions, incoming/missed/rejected calls, group updates, connection state) and store them in Cloudflare D1 via signed Worker webhooks.
- **Phase 2 (In Progress):** Kernel-level `nftables` egress guardrail (fail-closed 16 MiB grant ledger), `poppler-utils` + `ffmpeg` media preprocessing, Workers AI assistant bindings (10,000 free neurons/day), and allowlisted DM/group trigger rules (`AI_ENABLED=false`, `AI_MEDIA_ENABLED=false` by default for staged rollout).

## ₹0 Billing Guardrails

1. **Google Cloud Always Free shape:** `e2-micro` in `us-central1`, `10GB pd-standard` boot disk, **no external IPv4** (`--no-address` + external IPv6 `/96` = $0), **Premium Tier** (1 GB/month free egress).
2. **Kernel-level `nftables` monthly egress guardrail (`gce-baileys/scripts/egress-guard.sh`):**
   - Runs at boot (`Before=whatsapp-baileys.service`) and every **2 minutes** via `systemd`, aligned to the Pacific billing month (`TZ=America/Los_Angeles`).
   - Enforces a fail-closed durable **16 MiB grant ledger** in `/var/lib/whatsapp-egress/` (`sync`ed before expanding kernel quota; charges unclosed chunks on unclean reboot while keeping app egress blocked until initialized).
   - **Budget split:** `700 MiB` general application egress (`500 MiB` warning flag, `600 MiB` `media-blocked-<YYYY-MM>` cutoff consumed by the Phase 2 bridge media guard, `700 MiB` `app-egress-blocked` + `nft` drop + service stop with automatic Pacific month rollover) plus an isolated `32 MiB/month` Cloud IAP SSH (`35.235.240.0/20` port 22) quota reserve. Hitting the `700 MiB` app budget does not block IAP SSH administration, though exhausting the `32 MiB` SSH reserve itself drops SSH until the next Pacific month.
3. **GCP Budget + Cloud Run Function kill-switch (`gcp-billing-guardrail/`):** Triggered via Pub/Sub on a ₹1 / $0.01 budget alert; detaches project billing (`billingAccountName: ""`) if actual spend exceeds `0.01`.
4. **Cloudflare Free Plan:** Hard-enforced daily caps (`100k` req/day, `5M` D1 reads / `100k` D1 writes/day, `10k` AI neurons/day) plus in-Worker `daily_usage` guardrails at `80,000` writes/day.

## Scripts

- [`scripts/gcp-setup.sh`](scripts/gcp-setup.sh) — Provisions GCP project, IPv6 VPC/subnet, Always Free `e2-micro` VM, and billing kill-switch function/budget.
- [`scripts/deploy-vm.sh`](scripts/deploy-vm.sh) — Installs `poppler-utils`/`ffmpeg`/`nftables` (over IPv6, if missing), Node 22 LTS, 1 GB swap, `gce-baileys`, `systemd` services, Phase 2 `AI_*` env flags, and the kernel `nftables` egress guard over Cloud IAP SSH.
