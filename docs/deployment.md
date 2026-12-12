# Deployment inventory, access, and secrets

Last verified: 2026-12-11. The previous deployment pipeline is archived and scheduled for a
rebuild; this file is the deployment material that stays in the checkout. It contains identifiers
and access instructions only. It must never contain secret values, the billing account ID, or
WhatsApp content. For the new bridge, use the [deployment and API guide](bridge.md).

## Inventory recorded on 2026-12-11

| Component | Location |
| --- | --- |
| GCP project | `whatsapp-ai-bridge-261210` |
| VM | `whatsapp-baileys-vm`, zone `us-central1-a`, status `RUNNING` (checked 2026-12-11) |
| Machine shape | `e2-micro`, Debian 12, 10 GB `pd-standard`, Premium Tier IPv6-only external, no external IPv4 |
| VPC | network `whatsapp-ipv6-net`, subnet `whatsapp-ipv6-subnet` (`us-central1`, `IPV4_IPV6`, external IPv6, private Google access) |
| VM internal address | `10.10.0.2`, external IPv6 `2600:1900:4000:1933:0:0:0:0` |
| VM runtime | Node `v22.20.0`, `whatsapp-baileys.service`, `whatsapp-egress-guard.timer` both `active` |
| VM state | service files under `/opt/whatsapp-baileys`, env at `/etc/whatsapp-baileys/env`, state under `/var/lib/whatsapp-baileys`, egress ledger under `/var/lib/whatsapp-egress` |
| Worker | `whatsapp-ai-worker`, `https://whatsapp-ai-worker.sanpro.workers.dev` |
| D1 | `whatsapp-ai-db`, binding `DB`, id `9e5c1282-3c8f-4429-8e31-b4e9c402c8c3` (also in `worker/wrangler.toml`) |
| Billing kill-switch | Cloud Run function `billing-kill-switch`, `us-central1`, Gen2, `ACTIVE`; service account `billing-kill-switch-sa@whatsapp-ai-bridge-261210.iam.gserviceaccount.com` |
| Billing | linked and enabled (checked 2026-12-11); budget `Zero-Rupee-Hard-Kill-whatsapp-ai-bridge-261210` |

Resource use at last check: root disk 4.2 GB of 9.7 GB, RAM 478 MB of 969 MB, app egress chunk
`3.9 MB / 16 MB` with `1.5 MB / 8 MB` of the IAP SSH reserve used. Re-check before relying on it.

## SSH access

The VM has no external IPv4 and no public application port. All SSH goes through Cloud IAP using
OS Login.

```bash
~/.local/bin/gcloud compute ssh --tunnel-through-iap \
  --project whatsapp-ai-bridge-261210 \
  --zone us-central1-a \
  whatsapp-baileys-vm
```

Requirements and details:

- The local Google account must have `roles/iap.tunnelResourceAccessor` (IAP-Secured Tunnel User)
  and an OS Login role on the project: `roles/compute.osLogin`, or `roles/compute.osAdminLogin`
  for `sudo` commands.
- The VM metadata has `enable-oslogin=TRUE`. Access follows the Google identity, not a shared user.
- Firewall rule `whatsapp-ipv6-net-allow-iap-ssh` allows `tcp:22` only from `35.235.240.0/20`
  (Google IAP) to instances tagged `whatsapp-bridge`.
- The local key `~/.ssh/google_compute_engine` is registered through OS Login on first connection.
- `gcloud` lives at `~/.local/bin/gcloud` on this machine. Authenticate with `gcloud auth login` if
  the session has expired.
- Plain `ssh <ip>` is not the access path: the VM has no reachable IPv4 address.

Useful read-only checks after logging in:

```bash
systemctl is-active whatsapp-baileys whatsapp-egress-guard.timer
sudo journalctl -u whatsapp-baileys -n 60 --no-pager
sudo systemctl status whatsapp-egress-guard.service --no-pager
sudo nft list table inet whatsapp_egress
sudo cat /var/lib/whatsapp-egress/ledger.state
```

## Worker and Cloudflare access

From `worker/`:

```bash
wrangler whoami    # confirms the account/profile that owns whatsapp-ai-db
wrangler tail      # live invocations
```

The Cloudflare account ID and Wrangler OAuth token are local credentials, not repository content.
Use the same Wrangler executable and profile for every remote command. The OAuth file is normally
`~/.config/.wrangler/config/default.toml`; an account wrapper may use a different profile.

## Secrets and where they live

| Secret or credential | Stored where | Notes |
| --- | --- | --- |
| `WEBHOOK_SECRET` | Cloudflare Worker secret; VM `/etc/whatsapp-baileys/env`; local `.env.secrets` | Must match on Worker and VM. Rotate all three together. |
| `ADMIN_TOKEN` | Cloudflare Worker secret; local `.env.secrets` | Only needed by admin routes. |
| `GEMINI_API_KEY` | Cloudflare Worker secret only | Enables the Gemini agent. Not in the repo and not in local `.env.secrets`. Verify with `wrangler secret list`. |
| Cloudflare API/OAuth credentials | Local Wrangler config/profile | Never commit. |
| Google Cloud credentials | Local `gcloud` user credentials | No service-account key is stored in the repo. |
| GCP billing account ID | Not recorded | Needed only when re-provisioning billing; supply it at that time. |
| Baileys linked-device session | VM `/var/lib/whatsapp-baileys/auth` | Treat as a password. Never copy into the repo or backups. |
| Billing function env | Function environment: `GCP_PROJECT`, `MAX_ALLOWED_COST=0.01` | Set at function deploy time. |

The local `.env.secrets` is Git-ignored by the `.env.*` rule and is a scratch copy for loading
values into a shell. No script reads it automatically. Keep it that way; do not commit secrets,
QR codes, or captured WhatsApp content.

## Previous deployment state

These paths describe the previous release. For a Phase 1 bridge installation, preserve its configured SQLite state and keys using the [bridge guide](bridge.md). Preserve the VM egress ledger across releases. The new bridge has no local webhook retry queue. See the [Phase 2 plan](event-log-plan.md) for Cloudflare-side event storage.

- `/var/lib/whatsapp-baileys/auth` — linked-device credentials; losing it forces a new QR pairing.
- `/var/lib/whatsapp-baileys/assistant.sqlite` — bridge-side AI/job state.
- `/var/lib/whatsapp-baileys/queue.jsonl` — legacy unsent webhook retry queue.
- `/var/lib/whatsapp-egress` — monthly egress ledger and cutoff flags. Deleting it resets the
  accounting and can overspend the free egress allowance.
- `/etc/whatsapp-baileys/env` — runtime configuration and webhook secret.

## Where the old pipeline is archived

The implementation moved to the Git-ignored `.rebuild-backup/` on 2026-12-11:

| Path | Contents |
| --- | --- |
| `.rebuild-backup/scripts/` | `gcp-setup.sh`, `deploy-vm.sh`, `show-qr.sh`, `watch-live.sh` |
| `.rebuild-backup/gce-baileys/` | Bridge source, tests, package files, systemd units, `egress-guard.sh` |
| `.rebuild-backup/gcp-billing-guardrail/` | Kill-switch function source |
| `.rebuild-backup/worker/` | Worker source, tests, sandbox, package files |
| `.rebuild-backup/docs/` | Previous `runbook.md` and `system.md` |
| `.rebuild-backup/README.md`, `AGENTS.md`, `assets/` | Previous project docs and icon |
| `.rebuild-backup/.playwright-cli/` | Old local browser logs |

Do not run the archived scripts against the current checkout: they expect the old directory
layout, and `deploy-vm.sh` would copy a tree without `package.json` and delete `/opt/whatsapp-baileys/src`
on the live VM.

## Temporary Baileys Worker demo

`whatsapp-baileys-demo` is a separate Worker at
https://whatsapp-baileys-demo.sanpro.workers.dev. Its source is in
`demo/baileys-worker/`. It uses its own `ADMIN_TOKEN` secret, with a local copy in
the demo's ignored `.token.local` file. The demo's SQLite Durable Object stores any
linked-device credentials and keys. Delete the demo with `wrangler delete` from
its directory after testing and remove its linked device from WhatsApp if paired.

The demo stores synced contacts, chat names, message metadata, and plain text in
its SQLite Durable Object. See the [demo API](../demo/baileys-worker/API.md) for
authenticated endpoints and smoke-test instructions.
