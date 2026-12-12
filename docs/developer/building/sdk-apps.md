# Building SDK Apps

Use the SDK path when you want to build your own application around PilotSwarm: a service, job runner, custom UI, integration test harness, or a specialized orchestrated workflow.

If you want a concrete layered-app reference while reading this guide, use [examples/devops-command-center](../../../examples/devops-command-center). It includes the same plugin files you would ship in a real app plus a programmatic SDK entrypoint.

If you want reusable Copilot custom agents that help scaffold this kind of app in another repository, see [Builder Agent Templates](./builder-agents.md).

The SDK gives you the durable runtime primitives. Your app provides:

- tools
- worker configuration
- agent and skill content
- session lifecycle
- whatever UI or API you want on top

Download and verify a published SDK tarball using the
[package installation guide](../../quickstart/packages.md), then install it:

```bash
npm install --save-exact ./dist-tarballs/pilotswarm-sdk-X.Y.Z.tgz
```

## The Basic Shape

Every SDK app has two halves:

- `PilotSwarmWorker` — owns LLM turns, tool execution, plugin loading, and orchestration activities
- `PilotSwarmClient` — creates sessions, sends messages, and waits for updates

The worker is a trusted backend component and always connects directly to the store. Client code talks to a deployment through its [Web API](../../api/reference.md) and needs only the portal URL — no database or storage credentials.

## Minimal Working App

The worker half runs in your backend and connects directly to the store:

```ts
import { PilotSwarmWorker, defineTool } from "pilotswarm-sdk";

const getWeather = defineTool("get_weather", {
  description: "Get weather for a city",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string" },
    },
    required: ["city"],
  },
  handler: async ({ city }) => {
    const res = await fetch(`https://wttr.in/${city}?format=j1`);
    return await res.json();
  },
});

const worker = new PilotSwarmWorker({
  store: process.env.DATABASE_URL!,
  githubToken: process.env.GITHUB_TOKEN!,
  pluginDirs: ["./plugin"],
});
worker.registerTools([getWeather]);
await worker.start();
```

A handler's second argument is the Copilot SDK's invocation plus PilotSwarm's `PilotSwarmToolInvocationContext`: `durableSessionId` (the calling session), `facts` (tool-private facts), `turnSignal` and `countTurnCall`. `turnSignal` is aborted when the calling turn ends, including a Stop and the loss of the turn's Copilot runtime. The worker does not wait for a handler after that. A turn whose runtime was lost is not committed, and its retry runs again from the last committed turn, so the model may ask for the same call again. A handler with external effects should check `turnSignal` before each effect and make the effects idempotent: an effect it completed before the loss is delivered at least once.

Live Workflow scripts also supply `workflowScriptInvocation`: an immutable
`{kind: "script", workflowSessionId, runId, nodeExecutionId, stateId}`.
The runtime binds it to one exact custom-tool callback. Tool arguments and
caller-supplied invocation fields cannot supply or replace it; it is absent
for ordinary agent calls, native tasks and test interceptions. Parallel scripts
that share a tool session retain separate invocation bindings. Do not parse
`toolCallId` or select the latest run to infer this identity.
For these calls, `turnSignal` combines script cancellation, the monitored
Copilot runtime's exit, and this call's settlement or executor close. It remains
cancellable after handler entry, without cancelling the script or sibling calls.
An injected client without a bound runtime monitor cannot signal process exit;
script cancellation, call settlement and executor close still apply. Check the
signal again immediately before an external effect, including after catalog queries.
Prepared Workflow custom-tool callbacks need a live one-use host binding even
when no script provenance was supplied. A callback arriving after release, a
replay, or an already-cancelled callback is refused before the custom handler
runs. Ordinary conversational tool calls are unchanged.
`nodeExecutionId` identifies the stored script node execution, not an individual
delivery attempt. A retry can reuse it; it is not an exactly-once guarantee.

This is provenance, not permission. Before an external write, check the exact
session/run/node against current catalog state, including live mode, stop
requests, pending script state, approved definition/package revision and owner.
Recheck after waiting for a lock and before dispatch. Missing provenance must
not authorize a Workflow-specific write. The additional field does not change
existing handlers or provide exactly-once external writes.

The client half connects to the deployment's Web API — all it needs is the portal URL:

```ts
import { PilotSwarmClient } from "pilotswarm-sdk";

const client = new PilotSwarmClient({
  apiUrl: "https://portal.example.com",
});
await client.start();

const session = await client.createSession({
  model: process.env.COPILOT_MODEL,
});

const result = await session.sendAndWait("What is the weather in Seattle?");
console.log(result);
```

If the deployment requires sign-in, pass a `getAccessToken` callback alongside `apiUrl`. In web mode tool wiring lives on the worker side — sessions use the tools your plugin's agents and worker defaults declare, and `createSessionForAgent(name)` binds a session to a specific agent.

For same-process local testing you can construct the client directly against the store (`new PilotSwarmClient({ store })`), but direct construction is internal/testing-only — client apps should use `apiUrl`.

## Management Client

For fleet-level operations — listing sessions, groups, stats — use `PilotSwarmManagementClient`, also over the Web API:

```ts
import { PilotSwarmManagementClient } from "pilotswarm-sdk";

const mgmt = new PilotSwarmManagementClient({
  apiUrl: "https://portal.example.com",
});
await mgmt.start();

const sessions = await mgmt.listSessions();
console.log(`${sessions.length} sessions`);
```

A handful of low-level methods (raw command channels, session dumps, some usage stats) are direct-mode only and throw `WEB_MODE_UNSUPPORTED` in web mode. See the [Web API reference](../../api/reference.md) for the full surface.

## Workflows

A Workflow runs a fixed procedure (scripts, waits, typed messages, approvals
and agent steps) on the workers, under the session that owns it. An app can
use one in two ways:

- **Through a session.** Ask a session for a Workflow in a prompt. Its agent
  writes, saves and starts the definition, and the session gets a message
  when the Workflow ends.
- **Directly.** The management client saves and starts definitions
  (`saveSessionWorkflowDefinition`, `startSessionWorkflowDefinition`), reads a
  Workflow (`readWorkflow`), and pauses, resumes, stops or cancels it
  (`updateWorkflow`).

```ts
// owner: a session from client.createSession() that has run one turn (a person's
// Start needs the default folders that a turn records); yaml: a Workflow Definition.
const saved = await mgmt.saveSessionWorkflowDefinition(owner.sessionId,
  { name: "one-minute", yaml, operationId: crypto.randomUUID() });
const { workflowId } = await mgmt.startSessionWorkflowDefinition(owner.sessionId,
  { definitionId: saved.definitionId, inputs: {}, operationId: crypto.randomUUID() });
const status = (await mgmt.readWorkflow(workflowId)).run?.status;
```

See [Workflows from the SDK](../../user-guide/workflows.md#21-the-sdk) for the
full example, the events and the HTTP routes, and
[Durable workflows](./workflow-sessions.md) for the complete reference.

## Facts & Graph

To read and write a deployment's memory — facts (key/value + search) and the
knowledge graph — from an SDK app, see [Facts & Graph](./facts-and-graph.md). It
covers the store layering (`FactStore` → `EnhancedFactStore`, `GraphStore`),
building a store over the Web API (`createWebFactStore` / `createWebGraphStore`),
capability detection, and the server-side access model.

## Recommended App Layout

```text
my-sdk-app/
├── package.json
├── .env
├── plugin/
│   ├── agents/
│   │   ├── default.agent.md
│   │   └── planner.agent.md
│   ├── skills/
│   │   └── domain-knowledge/
│   │       └── SKILL.md
│   └── .mcp.json
├── src/
│   ├── tools.ts
│   ├── worker.ts
│   └── app.ts
```

This keeps the split clean:

- plugin files hold prompts, skills, and MCP config
- worker code registers tool handlers
- app code creates and drives sessions

PilotSwarm's own framework prompt and management plugins are embedded in the installed `pilotswarm-sdk` package. Your app ships only its own `plugin/` directory and worker code.

The DevOps sample uses exactly this split:

- plugin files in [examples/devops-command-center/plugin](../../../examples/devops-command-center/plugin)
- worker-side tools in [examples/devops-command-center/tools.js](../../../examples/devops-command-center/tools.js)
- SDK app driver in [examples/devops-command-center/sdk-app.js](../../../examples/devops-command-center/sdk-app.js)
- helper launcher in [scripts/run-devops-sdk-sample.sh](../../../scripts/run-devops-sdk-sample.sh)

## Session Creation Model

The client sends only serializable configuration. The worker holds the actual tool handlers.

Typical `createSession()` fields:

- `toolNames` — names of tools registered on the worker
- `model` — default model for the session
- `systemMessage` — optional per-session overlay
- `workingDirectory` — where the worker should operate

In web mode (`{ apiUrl }`), `createSession()` takes only `model`, `reasoningEffort`, and `groupId` (an initial placement into one of *your* session groups — groups are private per-user organization, and a foreign/unknown group id is rejected with 403); worker-side fields such as `toolNames`, `systemMessage`, and `workingDirectory` are direct-mode only. To bind a session to a specific agent (and the tools it declares), use `createSessionForAgent(name, opts)`.

Your worker can also contribute defaults to every session through:

- `pluginDirs`
- `skillDirectories`
- `customAgents`
- `mcpServers` — inline configs apply to every session (legacy); plugin `.mcp.json` servers instead form a catalog that agents opt into via `mcpServers:` / `inheritDefaultMcpServers:` frontmatter
- `repositoryMcpEnabled` — defaults to `true`; set to `false` when sessions use caller-controlled repositories so the underlying runtime's native repository config discovery cannot add or replace MCP servers. Deployment and agent-package MCP grants, plus explicitly adopted repository instructions and skills, remain available.
- `systemMessage`

### Repository MCP trust policy

Repository files and MCP execution do not always share a trust boundary. A
host application may allow a session to attach a repository selected or
modified by a caller while separately governing which MCP endpoints may run,
which credentials they receive, and which agents may use them. In that model,
native repository configuration discovery would let a checkout change
executable MCP configuration without going through the application's catalog
or authorization policy.

Set the worker-level policy explicitly when that boundary applies:

```typescript
const worker = new PilotSwarmWorker({
  store: process.env.DATABASE_URL!,
  repositoryMcpEnabled: false,
  pluginDirs: ["./plugin"],
});
```

This setting disables only native repository configuration discovery. MCP
servers approved through worker configuration, deployment plugins, or agent
packages remain available, as do repository instructions and skills that the
workspace provider explicitly adopts. The default is `true` so existing
single-tenant and repository-trusting applications retain their current
behavior.

`default.agent.md` in your app plugin is layered underneath the embedded PilotSwarm framework base prompt. It extends the app-wide instructions for your sessions; it does not replace PilotSwarm's framework rules.

If the same plugin also powers the shipped UI packages, `plugin.json` may additionally define:

- `palette.title`, `palette.splash`, `palette.splashFile` for the CLI/portal, plus optional
  `palette.splashMobile` / `palette.splashMobileFile` — a narrow-viewport splash
  variant swapped in when the main art is wider than the pane
- `portal.branding.title`, `portal.branding.pageTitle`, `portal.branding.splash`,
  `portal.branding.splashFile`, optional `portal.branding.splashMobile` /
  `portal.branding.splashMobileFile` (narrow-viewport variant, e.g. phones),
  `portal.branding.logoFile`, and optional
  `portal.branding.faviconFile` for browser portal branding
- `portal.ui.loadingMessage` and `portal.ui.loadingCopy` for browser portal
  startup copy
- `portal.auth.*` for browser sign-in copy

Flat legacy keys such as `portal.title` and `portal.loadingMessage` are still
accepted for backwards compatibility, but nested `portal.branding` /
`portal.ui` / `portal.auth` is the preferred shape.

Portal branding falls back to `portal.*`, then the matching `portal.*` values, and
finally PilotSwarm defaults. Portal auth is provider-based; the built-in
optional provider is Entra ID, but the portal core no longer assumes Entra as
the only supported option.

## Plugin-Driven vs Inline Configuration

You can build apps in two styles.

### Recommended: plugin-driven

Put prompts and skills on disk:

- `agents/*.agent.md`
- `skills/*/SKILL.md`
- `.mcp.json`

Then point the worker at `pluginDirs`.

This keeps prompts versioned, reviewable, and easy to reuse across local and remote deployments.

### Programmatic / inline

You can also pass config directly:

```ts
const worker = new PilotSwarmWorker({
  store,
  githubToken,
  systemMessage: "You are a support agent.",
  customAgents: [
    {
      name: "triage",
      description: "Triage agent",
      prompt: "You triage issues quickly.",
      tools: ["get_weather"],
    },
  ],
  skillDirectories: ["./skills"],
  mcpServers: {
    search: {
      command: "node",
      args: ["./mcp/search.js"],
      tools: ["search_docs"],
    },
  },
});
```

This is useful for tests or generated configuration, but plugin files are usually easier to maintain.

## Local vs Remote

### Local

Run the worker and client on your machine. This is the fastest way to build and debug. For same-process testing the client may embed directly against the store, but treat that as internal/testing-only.

### Remote

Run workers in another process or cluster, and keep the client in your app or terminal.

For remote mode:

- the client connects with `{ apiUrl }` and needs only the portal URL — see the [Web API reference](../../api/reference.md)
- the worker environment still needs the tools and plugin files
- the client does not execute tools
- blob storage is recommended if you want reliable dehydration across nodes

## Layered-App Checklist

For apps you expect other LLMs or engineers to extend, keep these layers separate:

- plugin files for prompts, agents, skills, MCP config, session policy, and optional CLI branding
- worker code for tool handlers and any runtime-only defaults
- app code for session orchestration, API/UI behavior, and deployment wiring

That is the pattern used by the DevOps sample and the one we recommend pointing future LLMs at.

## What To Read Next

- [Building Agents For SDK Apps](./sdk-agents.md)
- [Workflows](../../user-guide/workflows.md) and [Durable workflows](./workflow-sessions.md)
- [Facts & Graph](./facts-and-graph.md)
- [Web API Reference](../../api/reference.md)
- [Configuration](../reference/configuration.md)
- [Plugin Architecture & Layering Guide](./plugins.md)
- [Examples](./examples.md)
- [Getting Started](../../quickstart/local.md)
