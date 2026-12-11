# Hosting, deployment, and testing

See [System handoff](system.md) for feature history, model routing, and implementation paths. See [local sandbox setup](../README.md#local-whatsapp-sandbox) for credentials and commands.

## Hosting inventory

| Component | Location | Role |
| --- | --- | --- |
| WhatsApp | Linked device using Baileys | Source of the live events the bridge receives |
| Bridge | GCP project `whatsapp-ai-bridge-261210`, VM `whatsapp-baileys-vm`, zone `us-central1-a` | Maintains the WhatsApp connection and sends production replies |
| Bridge service | `whatsapp-baileys.service`, code under `/opt/whatsapp-baileys`, environment at `/etc/whatsapp-baileys/env`, state under `/var/lib/whatsapp-baileys` | systemd runtime, linked-device auth, and local job state |
| Worker | `whatsapp-ai-worker.sanpro.workers.dev` | Signed webhooks, chat policy, jobs, tools, and model routing |
| D1 | Cloudflare D1 `whatsapp-ai-db`, database binding `DB` | AI settings, job state, quota, and temporary conversation memory; no WhatsApp chat content |
| Inference | Cloudflare Workers AI, binding `AI` | Production model calls and shared account quota |
| Billing safeguard | GCP `billing-kill-switch` function in `us-central1` | Reacts to Pub/Sub budget notifications |
| Local harness | `127.0.0.1:8788`, code in [worker/sandbox](../worker/sandbox) | Website and CLI for local simulations |

The Worker hostname was confirmed from the VM configuration. Check deployed flags and service health before a rollout. The inventory omits secrets, billing account identifiers, and WhatsApp account identifiers.

```text
Production
WhatsApp ↔ Baileys on GCE ↔ signed Worker routes ↔ live chat snapshot
                                                   ├─ D1: AI state and memory
                                                   └─ Gemini / Workers AI

Sandbox
Browser or CLI → loopback server → in-process bridge and Worker → local replies
                     ├─ IAP SSH → private VM socket → live WhatsApp state
                     ├─ D1 read-only: AI settings only
                     └─ Gemini / Workers AI → real inference
```

## Deploy from scratch

1. Install Node.js 22, Google Cloud CLI, and both workspace dependencies with `npm ci` in [gce-baileys](../gce-baileys) and [worker](../worker). Authenticate Google Cloud and Wrangler to the intended accounts. With the Wrangler account wrapper, use the same Wrangler executable and profile for every remote command.
2. For new GCP infrastructure, run [gcp-setup.sh](../scripts/gcp-setup.sh) with `PROJECT_ID` and `BILLING_ACCOUNT_ID` set. It provisions the VM, network, and billing resources. For the existing VM, skip provisioning. Check project billing and the egress guard before using the bridge.
3. For a new Cloudflare account, run `wrangler d1 create whatsapp-ai-db` from `worker` and set the returned database ID in [wrangler.toml](../worker/wrangler.toml). The existing account already has a database ID configured.
4. From `worker`, inspect pending migrations with `wrangler d1 migrations list whatsapp-ai-db --remote`. Apply them with `wrangler d1 migrations apply whatsapp-ai-db --remote`. Set the webhook secret using `wrangler secret put WEBHOOK_SECRET`. Set `ADMIN_TOKEN` the same way if using admin routes. Set `GEMINI_API_KEY` with `wrangler secret put GEMINI_API_KEY` to enable the agent. Run `wrangler deploy` and use its Worker URL for the VM. The checked-in AI flags default to disabled and `CHAT_ARCHIVE_DISABLED` defaults to true. See the update example below when enabling AI.
5. From the repo root, run [deploy-vm.sh](../scripts/deploy-vm.sh) with `PROJECT_ID`, `WEBHOOK_URL` ending in `/webhook/whatsapp`, and the matching `WEBHOOK_SECRET` in the shell environment. Set `AI_ENABLED=true` for the assistant path and choose `AI_MEDIA_ENABLED` explicitly. Use the same bridge instance ID on the Worker and VM.
6. If pairing is required, run [show-qr.sh](../scripts/show-qr.sh) and scan with WhatsApp Linked Devices. The script restarts the service and requires local `qrencode`. Keep the QR private. Verify the connected state in the VM journal and check the Worker `/health` endpoint.

## Update the existing deployment

- **Worker:** Run tests, review pending D1 migrations and active flags, and deploy from `worker`. A text-enabled deployment can use `wrangler deploy --var AI_ENABLED:true`. Include the intended media, audio, and other variable overrides for the specific deployment. Check `/health`, then tail the Worker for an authorized smoke test. For the Gemini agent, apply `0003_agent_memory.sql` and set `GEMINI_API_KEY` with `wrangler secret put GEMINI_API_KEY`; without the secret the Worker keeps the Workers AI path. Apply `0004_purge_chat_archive.sql` and keep `CHAT_ARCHIVE_DISABLED=true`; `get_chat` then reads only the signed live snapshot. A Worker built with this flag acknowledges bridge archive batches without writing chat rows, so the D1 chat tables stay empty.
- **VM:** Run bridge tests, load the existing signing secret securely, and redeploy with [deploy-vm.sh](../scripts/deploy-vm.sh), preserving the active flags and instance ID. Keep the linked-device auth directory and SQLite journal. After the restart, confirm `systemctl is-active whatsapp-baileys` and check `journalctl -u whatsapp-baileys -n 60 --no-pager` over IAP. Confirm the egress guard timer is active.
- **Billing function:** Its deployment and subscription setup are in [gcp-setup.sh](../scripts/gcp-setup.sh). Use its function deployment block for targeted updates. Running the entire script also changes project billing and attempts budget provisioning.
- **Sandbox:** Restart the local process after code or credential changes. Sandbox-only changes require no Worker deployment. Changes to the private live-state endpoint require a VM bridge update. The local process keeps transcripts in memory, so restarting clears sessions.

## Test in this order

| Test | Command or action | Expected result |
| --- | --- | --- |
| VM bridge | `cd gce-baileys && npm test` | Trigger, media, history, reply, and egress tests pass |
| Worker | `cd worker && npm run typecheck && npm test` | Type checks, ingest, tools, and bridge integration pass |
| D1 chat-free check | `wrangler d1 execute whatsapp-ai-db --remote --command "SELECT COUNT(*) FROM messages"` | 0 rows; repeat for `calls`, `group_events`, `events`, `chats`, `contacts` |
| Synthetic replay | Follow [synthetic replay](../README.md#synthetic-whatsapp-replay) | Fake socket captures replies and edits. Fixture data and in-memory D1 make this repeatable |
| Live-context search | `node worker/sandbox/cli.mjs send Charuleka '@ai-s search this chat for plan'` | CLI reports a local reply and a `get_chat` event with arguments, paged results, day names, and timing |
| Gemini agent | Send `@ai summarise this chat for <name>` in the sandbox with `GEMINI_API_KEY` set | `toolsUsed` includes `get_chat`; the inspector shows Gemini 3.5 Flash Lite, the system prompt, tool declarations, and the final reply |
| Follow-up memory | Send a second `send` to the same chat after the cooldown | `get_chat` includes the earlier assistant reply with `role: "assistant"`; the reply continues the prior turn without a new session |
| Deleted-row filtering | Include a deleted or protocol row in the fixture, then call `get_chat` | Deleted, revoked, system, and protocol rows are absent from the tool result |
| Model input | Send `@ai-s What is 2 plus 2?` in the sandbox | Inspect the model ID, system instructions, user context, settings, and available tools. Check the returned reply and finish metadata |
| Quotes and chat isolation | Submit a local message, then use **Reply**. Repeat after switching chats or using a new session | Same-session quote reaches the prompt. A quote ID from another chat or session is rejected. The new transcript starts empty |
| Playful Tamil or Tanglish | Quote a harmless local message and request a roast with `@ai` | Check Gemma routing, context grounding, a short complete reply, and WhatsApp formatting |
| Default voice | Send `@ai summarise this chat` in auto mode | Reply uses the fun style; repeat with `@ai-s summarise this chat` and confirm the serious style |
| Production smoke test | When authorized, send a harmless `@ai-s` message from the phone in self-chat | Confirm the real WhatsApp reply and trace the corresponding Worker invocation |

A sandbox run reads the selected chat's live bridge state only. D1 supplies AI settings, not chat history, and the local job database holds only settings and temporary conversation memory. The picker comes from `chat_ai_settings` plus local labels, and the visible transcript contains simulated turns. If IAP or the linked connection is unavailable, the harness stops the turn. The sandbox uses the production cooldown and shares inference quota. Browser inspection and CLI JSON can contain private WhatsApp context. Record test outcomes without copying message bodies into the repository.
