## **Chat Assist — Architecture Notes**

### **Google Cloud — WhatsApp Gateway**

- Free `e2-micro` VM, running 24/7.
- Region: `us-central1` (Iowa).
- 1 GB RAM, 20 GB standard persistent disk.
- IPv6-only external connectivity with kernel-enforced egress quotas. Verify the network tier and eligible limits before rollout.
- Debian minimal, Node 22, Baileys, Hono and SQLite. See the [bridge guide](bridge.md) and [pricing research](bridge-research.md).
- Maintain a persistent WhatsApp WebSocket connection.
- Manage event subscriptions and forward subscribed events through webhooks.
- Handle sending, editing, deleting, reactions and presence updates.
- Persist authentication state.
- Automatic reconnection and process recovery using systemd. Signed webhooks use a single delivery attempt.

### **Cloudflare — Application Layer**

- Workers for application logic and AI orchestration.
- D1 for message history, contacts and full-text searching.
- R2 for media storage when necessary.
- A planned SQLite Durable Object log for asynchronous event processing and replay. See the [Phase 2 event log plan](event-log-plan.md).
- AI inference through Gemini, Gemma or Workers AI.
- AI tool calling, skills, context retrieval and automation.
- Download and decrypt media directly from WhatsApp's CDN.
- Execute WhatsApp operations through authenticated Google Cloud APIs.
- Retain the existing on-demand WhatsApp connection as an optional alternative.

### **Data flow**

```
WhatsApp → Google Cloud → Webhook Worker → Durable Object event log
                                               ↓
                                      D1 / AI / Tools
                                               ↓
WhatsApp ← Google Cloud ← API ← Worker
```

Media retrieval:

```
WhatsApp CDN → Cloudflare Worker → AI / R2
```

### **Reliability and security**

Use signed webhooks, authenticated APIs, persistent event queues, message deduplication, encrypted session storage and automatic reconnection.

### **Things to verify**

IPv6 connectivity, actual bandwidth consumption, VM resource usage and Cloudflare execution limits.

**Core principle:** Google Cloud handles persistent connectivity and WhatsApp operations. Cloudflare handles intelligence, storage, searching and media processing. Keep both services independently deployable.
