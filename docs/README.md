# PilotSwarm Documentation

Five sections, in reading order. Pick your door.

- **New to multi-tenant agent security and sandboxes?** Start at [Brain and Hands: Autonomy Inside Guardrails](./sandboxes/brain-and-hands.md). All pages about sandboxes are in [one folder](./sandboxes/README.md).

## 1. [Quick Start](./quickstart/local.md)

Running in minutes.

- [Local Setup](./quickstart/local.md) — from source: install, PostgreSQL, first run
- [Release tarballs](./quickstart/packages.md) — public downloads, checksum verification and installation

## 2. [User Guide](./user-guide/README.md)

Driving sessions as an end user — scenario-based, from "say hello" to
multi-hour multi-agent workflows.

- [Browser portal guide](./user-guide/portal.md) — sessions, chat, inspector tabs, canvas, sharing, and admin console
- [Workflows](./user-guide/workflows.md) — hand a fixed procedure to the server and watch it as a graph: the portal walkthrough, the SDK, HTTP API, MCP server, and the agent tools
- [Working in folders and repos](./user-guide/workspaces.md) — session workspaces: repo clones, your own folder, the shared folder
- [Tool sandboxes: product spec](./sandboxes/product-spec.md) — who needs them, what each person gets, and where they can run: one machine, AKS, Kata, Windows
- [Tool sandboxes](./sandboxes/user-guide.md) — choose where an agent's commands run, and know what stays and what goes

## 3. [Architecture](./architecture/README.md)

How the system works. Start at the trust and layering maps, then descend.

- [Brain and Hands: Autonomy Inside Guardrails](./sandboxes/brain-and-hands.md) — multi-tenant trust domains, in-tool vs. sandbox guardrails, PilotSwarm vs. provider split, and reading guide
- [Layering — One Way In](./architecture/layering.md) — every user-facing surface rides the Web API; the map of the whole system
- [Architecture deep dive](./architecture/system.md) — durable runtime, CMS, client, worker
- [Orchestration design](./architecture/orchestration/design.md) (+ [the loop, oriented](./architecture/orchestration/loop.md))
- [System reference](./architecture/system-reference.md) — file map, lifecycle, schema, invariants
- [Tool sandboxes](./sandboxes/architecture.md) — how a session's tools run away from the worker: layers, one command from start to end, stop and release, failures ([implementation design](./sandboxes/internals.md))
- [Facts store design](./architecture/facts.md) · [Session creation policy](./architecture/session-creation-policy.md)
- [Internals](./architecture/internals/README.md) — CMS schema, session manager

## 4. [API Reference](./api/reference.md)

The Web API — the one integration surface — and every client over it.

- [Web API Reference](./api/reference.md) — every operation, auth, errors, WebSocket streaming (generated from the operations table)
- [Building a Custom UX](./api/building-a-custom-ux.md) — your own UI over the API: bootstrap, subscribe, replay, browser sign-in
- [Choosing a Client](./api/clients.md) — raw HTTP vs `ApiClient` vs SDK clients vs MCP: which to use when

## 5. [Developer Guide](./developer/README.md)

Building **on** PilotSwarm, deploying it, and contributing **to** it.

**Building apps**
- [SDK apps](./developer/building/sdk-apps.md) (+ [agents](./developer/building/sdk-agents.md), [facts & graph](./developer/building/facts-and-graph.md))
- [CLI/portal apps](./developer/building/cli-apps.md) (+ [agents](./developer/building/cli-agents.md))
- [Plugin architecture & layering](./developer/building/plugins.md) · [Builder agent templates](./developer/building/builder-agents.md)
- [Writing a workspace provider](./developer/building/workspace-providers.md) · [How to build a sandbox provider](./sandboxes/provider-guide.md) (guide) · [Sandboxes on AKS: three examples](./sandboxes/aks-examples.md) · [Writing a ToolsSandbox provider](./sandboxes/provider-reference.md) (reference)
- [Examples](./developer/building/examples.md) — runnable samples incl. the DevOps Command Center

**Deploying**
- [Deploying to AKS](./developer/deploy/aks.md) (+ [topology](./developer/deploy/aks-topology.md))
- [Operating ToolsSandbox](./sandboxes/operator-guide.md) — enabling providers, config & env vars, admin scopes, migrations, error codes, and logging
- [Portal Entra app roles](./developer/deploy/entra-app-roles.md) · [Knowledge harvester](./developer/deploy/harvester.md) · [Observability](./developer/deploy/observability.md)

**Reference**
- [Configuration](./developer/reference/configuration.md) — env vars, storage, worker/client options
- [Agent contracts](./developer/reference/agent-contracts.md) — prompt/tool/runtime rules that stay true across code, docs, tests

**Contributing to PilotSwarm**
- [Working on PilotSwarm](./developer/contributing/working-on-pilotswarm.md) — repo map, workflows, checklists
- [High-severity dependency plan](./developer/contributing/high-dependency-remediation.md) — advisory inventory and upgrade batches
- [Local test spec](./developer/contributing/local-test-spec.md) · [integration test plan](./developer/contributing/local-integration-test-plan.md) · [facts table tests](./developer/contributing/facts-table-tests.md) · [tools sandbox tests](./sandboxes/tests.md)

---

**Design records** (not onboarding material): [proposals](./proposals/) — open designs ·
[proposals-impl](./proposals-impl/README.md) — implemented designs, kept as history ·
[bugreports](./bugreports/) · [_archive](./_archive/) — retired point-in-time docs.

- [ToolsSandbox cleanup Workflow and the Sandbox Manager](./proposals/tools-sandbox-cleanup-workflow.md) — design: one locked system Workflow run, owned by the Sandbox Manager system agent, replaces the cleanup timer in every Worker; admins can see, pause and stop it.
- [Session workspaces](./proposals/session-workspaces.md) — proposed: an agent works in a git checkout on a separate repo pod, as on a dev box, across worker moves, with repo-native agents and a test plan.
- [Session forking and merge-back](./proposals/session-forking.md) — approved: anyone who can watch a session forks it into their own copy with the same model context; sub-agents are optional; merge-back (P1) proposes results to the source owner.
- [Queued prompts behind timer items](./proposals/queued-prompts-timer-stall.md) — approved: queued user prompts never wait for a timer, one turn takes the whole backlog, schedules keep their time, and the session queue never drops work silently (issue \#192).
- [A dynamic-workflow kind for durable Workflows](./proposals/dynamic-workflow-kind.md) — proposal, not committed work: a possible future plan to run Copilot dynamic workflows (`.mjs`) as a second kind of durable Workflow, beside today's YAML state machines.
