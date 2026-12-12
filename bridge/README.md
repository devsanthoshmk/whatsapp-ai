# Bridge (Phase 1)

One Baileys socket on the GCP E2 VM. Contract and deployment are in
[`docs/bridge.md`](../docs/bridge.md); current deployment state is in
[`docs/status.md`](../docs/status.md).

```sh
npm ci
npm run typecheck
npm test
npm run build
npm start
```

Install only production dependencies on the VM (`npm ci --omit=dev`) after building; the
typecheck and test steps need the dev dependencies.

Local state, keys and ports are in the git-ignored `docs/local/ENVIRONMENT.md`. Do not open a
second WhatsApp socket or add AI, chat archive or search to this package.
