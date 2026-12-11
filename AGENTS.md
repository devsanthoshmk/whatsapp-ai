# Working in whatsapp-ai

- **Hosting, rollout, and test procedure.** Read [docs/runbook.md](docs/runbook.md) for the actual hosting inventory, deployment order, and test matrix.
- **Architecture and history.** Read [the system handoff](docs/system.md) before changing trigger routing, retention, models, infrastructure, or billing limits. Check the checkout and deployed state independently.
- **Sandbox and verification.** Read [the README](README.md#local-whatsapp-sandbox) for setup, CLI, and inspection. Use the synthetic replay for regression tests and the local sandbox for real chat context. Keep simulated input, output, presence, and edits local. Read production data through the existing read-only paths. Keep credentials and captured WhatsApp content out of commits, test fixtures, and logs.
- **Tests.** Run `npm test` in `gce-baileys` for bridge changes, and `npm run typecheck && npm test` in `worker` for Worker or sandbox changes. For integration changes, run both. Record live smoke tests and deployment status separately from local test results.
- **Delegation.** When requested, use Gemini high or xhigh for implementation and GPT-6.2-Sol low for verification. If Gemini is rate limited, use GPT-6.2-Sol low and preserve the active session.
