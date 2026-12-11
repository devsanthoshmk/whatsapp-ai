# Project name - Chat Assist

Chat Assist is an AI helper which can be used to do various tasks like summarizing chats, answering questions in chat/group, do funny jokes roasts, and more.

## WhatsApp on Cloudflare Workers

- update/add documentation for the work that you are doing
- if you find any stale documentation, please update it.

## Rules

- **TypeScript:** Write application code, tests, and Node scripts in TypeScript. Run the package’s strict type check before handing back changes.

- **Google Cloud:** Use E2 solely as a persistent WhatsApp connection and webhook gateway. Allow only supporting functionality and optimizations necessary for gateway efficiency, security, and reliability.
- **Cloudflare:** Workers, Durable Objects, and other Cloudflare services are the primary execution layer. Handle WhatsApp retrieval, storage, searching, processing, AI, tool calls, and response delivery here.
- **Zero-cost Google Cloud:** Strictly enforce free-tier limits across compute, storage, networking, IP addresses, and other billable resources. Anticipate edge cases, enforce resource limits, and gracefully degrade rather than incur charges.
- **Cost verification:** Verify current official pricing before infrastructure changes. Never enable paid resources without explicit approval. Billing alerts alone are insufficient; flag any configuration that cannot guarantee zero cost.
