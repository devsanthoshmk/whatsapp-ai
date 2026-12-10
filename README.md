<img src="assets/icon.svg" width="64" height="64" alt="">

# whatsapp-ai

Zero-cost, 24/7 personal WhatsApp webhook bridge & conversation archive built with **Baileys** on a Google Cloud Always Free `e2-micro` IPv6 VM and **Cloudflare Workers + D1** (Free Plan).

## Architecture

```
WhatsApp Web (wss://web.whatsapp.com over IPv6)
   │  persistent Noise/Signal WebSocket
   ▼
GCE e2-micro (Debian 12, us-central1, IPv6-only external, 10GB pd-standard)
   │  @whiskeysockets/baileys + systemd + 800 MiB/mo OS egress guard
   │  HMAC-SHA256 signed JSON batches (with on-disk retry queue)
   ▼
Cloudflare Worker (whatsapp-ai-worker, Free Plan)
   │  signature + replay check + daily free-tier write guard
   ▼
Cloudflare D1 (whatsapp-ai-db, SQLite)
   └─ events, messages, chats, contacts, calls, group_events, connection_state, daily_usage
```

## Phase Status

- **Phase 1 (Current):** Capture every Baileys event (incoming/outgoing messages, edits, deletions, receipts, reactions, incoming/missed/rejected calls, group updates, connection state) and store them in Cloudflare D1 via signed Worker webhooks.
- **Phase 2 (Next):** Enable `[ai]` Workers AI binding (10,000 free neurons/day) and group/DM trigger rules.

## ₹0 Billing Guardrails

1. **Google Cloud Always Free shape:** `e2-micro` in `us-central1`, `10GB pd-standard` boot disk, **no external IPv4** (`--no-address` + external IPv6 `/96` = $0), **Premium Tier** (1 GB/month free egress).
2. **OS-level monthly egress kill-switch (`gce-baileys/scripts/egress-guard.sh`):** Polled every 5 minutes via `systemd`; stops `whatsapp-baileys.service` at **800 MiB/month** (well before the 1 GiB free limit). Media blobs are never auto-downloaded on the VM.
3. **GCP Budget + Cloud Run Function kill-switch (`gcp-billing-guardrail/`):** Triggered via Pub/Sub on a ₹1 / $0.01 budget alert; detaches project billing (`billingAccountName: ""`) if actual spend exceeds `0.01`.
4. **Cloudflare Free Plan:** Hard-enforced daily caps (`100k` req/day, `5M` D1 reads / `100k` D1 writes/day, `10k` AI neurons/day) plus in-Worker `daily_usage` guardrails at `80,000` writes/day.

## Scripts

- [`scripts/gcp-setup.sh`](scripts/gcp-setup.sh) — Provisions GCP project, IPv6 VPC/subnet, Always Free `e2-micro` VM, and billing kill-switch function/budget.
- [`scripts/deploy-vm.sh`](scripts/deploy-vm.sh) — Installs Node 22 LTS (over IPv6), 1 GB swap, `gce-baileys`, `systemd` services, and the 800 MiB egress guard over Cloud IAP SSH.
