# Chat Assist — agent rules

Change only the requested phase and keep each phase independently deployable.

| Scope | Agent rules |
| --- | --- |
| Bridge | [bridge/AGENTS.md](bridge/AGENTS.md) |
| Queue | [worker/queue-test/AGENTS.md](worker/queue-test/AGENTS.md) |
| Work | [worker/AGENTS.md](worker/AGENTS.md) |
| Documentation | [docs/AGENTS.md](docs/AGENTS.md) |

Before editing, apply the rules for the affected paths. Queue is a separate phase
inside `worker/` and follows its own rules.

- Use TypeScript for application code, tests and Node scripts.
- Keep secrets and private WhatsApp content out of Git, docs, logs and commit messages.
- Update the owning doc when behavior, contracts or limits change. Record changes to
  built or deployed state in [status](docs/status.md). List the docs changed in the
  handoff, or say why no doc needed updating.
- Before adding load, changing infrastructure or enabling a service, use the
  [cost guardrails](docs/deployment.md#cost-guardrails) to verify shared headroom and
  protect the resources that can incur charges.
- Before accessing a deployed service, follow [Machine setup](docs/README.md#machine-setup).

Use the [docs map](docs/README.md) to find the current source for the task. Read the
[status page](docs/status.md) when work depends on what is built, deployed or pending.
Before delegating, read the [subagent profiles](docs/subagents/README.md).
