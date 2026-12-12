# Chat Assist setup

Chat Assist uses a Node.js Baileys bridge as a persistent WhatsApp gateway. The gateway maintains the linked-device session, forwards signed events and executes authenticated WhatsApp operations. Cloudflare owns application processing, storage and AI. See the [architecture](architecture.md), [bridge setup](bridge.md) and [Phase 2 event log plan](event-log-plan.md).

Run the bridge checks from the repository root:

```sh
npm --prefix bridge ci --omit=optional
npm --prefix bridge run typecheck
npm --prefix bridge test
```

The separate Baileys Worker demo has its own [API guide](../demo/baileys-worker/API.md). Install its dependencies from its package directory and run its `typecheck` script before changing the demo.

Copy the root `.env.example` to a private local file if you use a dotenv loader. The bridge reads process environment variables and supports dedicated files for its state key, bearer token and webhook signing key. Generate three independent keys as described in the bridge guide. Store secrets in a local directory accessible only to your user or service. Keep the keys, linked-device state and database files separate from Git. Set Worker secrets through the Cloudflare secret store for the environment that needs each one.

`GROQ_API_KEY` is a placeholder for a future Groq integration. Configure model-provider keys only in the application environment that actually uses them. Phase 2 needs a webhook signing key and disposable local storage. The test Worker does not need a bridge bearer token or an AI provider key.

## Starting the local bridge

After building the bridge, put `STATE_DIRECTORY`, `STATE_KEY_FILE` and `BRIDGE_TOKEN_FILE` in the Git-ignored `.env.bridge.local`. Use absolute paths for the state directory and credential files. From the repository root, run:

```sh
node --env-file=.env.bridge.local bridge/dist/src/main.js
```

The bridge binds to `127.0.0.1:8788` by default. An authenticated `GET /v1/status` reports `operator_required` until you link an account. To enable webhook delivery, add `WEBHOOK_URL` and `WEBHOOK_KEY_FILE` to the local environment file.

The main Worker directory currently contains configuration and migrations. Its configured `src/index.ts` entry point is absent, so the main Worker cannot run from this checkout. The separate demo has its own source and build instructions in the API guide linked above.

## Deployment credentials

Use `wrangler whoami` to check whether Wrangler is signed in to the Cloudflare account that owns the Worker. The application's `ADMIN_TOKEN` authenticates to its HTTP API. Wrangler uses a separate Cloudflare login or a scoped `CLOUDFLARE_API_TOKEN` for deployments and Durable Object migrations.

If you recovered a Google Cloud CLI profile, keep its directory private and set `CLOUDSDK_CONFIG` to that directory when running `gcloud`. Verify the selected identity and project with a read-only instance lookup before using the deployment commands.
