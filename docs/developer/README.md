# Developer Guide

Two tracks: building **on** PilotSwarm, and contributing **to** it.

## Building on PilotSwarm

Start with [SDK apps](./building/sdk-apps.md) (services, harnesses, custom
workflows) or [Portal & CLI apps](./building/cli-apps.md) (plugin-driven portal
and headless CLI apps). Both paths share the same plugin model —
[Plugin architecture & layering](./building/plugins.md) is the deep reference.

- Agent authoring: [for SDK apps](./building/sdk-agents.md) · [for CLI apps](./building/cli-agents.md)
- [Facts & graph from the SDK](./building/facts-and-graph.md)
- [Durable workflows](./building/workflow-sessions.md) — durable workflow support: a session's Workflow Definitions (`kind: Workflow`) run scripts, waits, typed messages, agent and parallel steps without model turns; `workflow_definition`, Workflows on demand per session
- [Workflows and GitHub Copilot](./building/workflows-and-github-copilot.md) — how durable Workflows compare with GitHub Actions, GitHub Agentic Workflows and Copilot dynamic workflows, and when to use which
- [Writing a workspace provider](./building/workspace-providers.md) — give sessions git clones, shared folders and a folder per person
- [How to build a sandbox provider](../sandboxes/provider-guide.md) — the guide for your first provider: what you build, who calls it and when, five sequences, four designs, failures, and a checklist
- [Sandboxes on AKS: three complete examples](../sandboxes/aks-examples.md) — what a provider creates for a Linux pod, a Kata pod and a Windows pod, with a disk, checks and one provider for all three
- [Writing a ToolsSandbox provider](../sandboxes/provider-reference.md) — the reference: implement `ToolsSandboxProvider`, epochs, `intent: "reconcile"`, catalog negotiation, `folderSpecs`, the contract suite, and `SessionCatalog` methods
- [Builder agent templates](./building/builder-agents.md) — reusable Copilot agents that scaffold PilotSwarm apps
- [Examples](./building/examples.md) — runnable samples, including the DevOps Command Center

Building a **UI** rather than an app? That's the API section:
[Building a Custom UX](../api/building-a-custom-ux.md).

## Deploying

- [Deploying to AKS](./deploy/aks.md) — the full rollout workflow (+ [topology](./deploy/aks-topology.md))
- [Operating ToolsSandbox](../sandboxes/operator-guide.md) — enabling managed providers, env vars & config keys, admin scopes, quotas, migrations, error codes, and logging
- [Portal Entra app roles](./deploy/entra-app-roles.md) — auth setup for Entra deployments
- [Knowledge harvester](./deploy/harvester.md) — a `crawler: true` ingestion service
- [Observability](./deploy/observability.md) — OpenTelemetry/SigNoZ wiring

## Reference

- [Configuration](./reference/configuration.md) — every env var and option
- [Agent contracts](./reference/agent-contracts.md) — rules that stay true across code, docs, and tests

## Contributing to PilotSwarm

[Working on PilotSwarm](./contributing/working-on-pilotswarm.md) is the
landing page: repo map, workflows, checklists. Then:

- [Resumable local test validation](./contributing/resumable-test-validation.md)
- [Local test spec](./contributing/local-test-spec.md) · [Local integration test plan](./contributing/local-integration-test-plan.md)
- [Facts table test spec](./contributing/facts-table-tests.md)
- [Tests of the tools sandbox](../sandboxes/tests.md)
- Root [CONTRIBUTING.md](../../CONTRIBUTING.md) — PR conventions, test requirements
