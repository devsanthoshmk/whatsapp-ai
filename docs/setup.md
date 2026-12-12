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
