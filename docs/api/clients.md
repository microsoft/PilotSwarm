# Choosing a Client

Every way of talking to a deployment rides the same Web API
(see [Layering](../architecture/layering.md)). Pick the layer that matches
your app's shape:

| You are building… | Use | Package / doc |
|---|---|---|
| A service or script that **drives sessions to completion** (send, wait for the answer, resume) | `PilotSwarmClient({ apiUrl })` + `PilotSwarmManagementClient({ apiUrl })` | [`pilotswarm-sdk`](../developer/building/sdk-apps.md) |
| Something that **reads/writes facts or the knowledge graph** | `createWebFactStore(api)` / `createWebGraphStore(api)` — the SDK's `FactStore`/`GraphStore` interfaces over HTTP | [Facts & Graph](../developer/building/facts-and-graph.md) |
| Your **own UI** (state-driven: session lists, live event streams) | `HttpApiTransport`, or raw `ApiClient` | [Building a Custom UX](./building-a-custom-ux.md), [`pilotswarm-sdk/api`](../../packages/sdk/api/README.md) |
| An **LLM/agent integration** (Claude Desktop, Cursor, custom MCP client) | the MCP server, `pilotswarm-mcp --api-url` | [`pilotswarm`](../../packages/app/mcp/README.md) |
| A **non-JS client** (curl, another language) | raw HTTP against `/api/v1` | [Web API Reference](./reference.md) |

## Rules of thumb

- **App-shaped work wants the SDK clients.** `sendAndWait`, resume semantics,
  turn completion, typed management calls — don't re-implement these over raw
  HTTP.
- **UI-shaped work wants the transport.** A UI tracks many sessions in its own
  store and reduces raw events; stateful session handles would fight it. The
  shipped portal both sit on `HttpApiTransport` for exactly this
  reason.
- **Never bypass the seam.** `{ store }` constructors and `--store` flags are
  internal (portal server, workers, tests). If you're holding a database URL
  in a user-facing process, you're on the wrong layer.
- **The operations table is the contract.** All of these clients are thin over
  `packages/sdk/api/src/protocol.js`; the reference doc is generated from
  it, and the portal server's routes are too.

## ToolsSandbox parity across clients and agent tools

Every surface exposes the same ToolsSandbox operations, parameter names, receipts,
and refusal codes from `packages/sdk/api/src/protocol.js` via `TOOLS_SANDBOX_OPERATION_SPECS`:

| Surface | Entry points |
|---|---|
| SDK & Web API | `PilotSwarmManagementClient` / `WebPilotSwarmManagementClient` (`listToolsSandboxProfiles`, `getToolsSandboxDefaults`, `setToolsSandboxDefault`, `createToolsSandbox`, `listToolsSandboxes`, `getToolsSandbox`, `detachToolsSandboxSession`, `deleteToolsSandbox`, `stopToolsSandboxCompute`, `restartToolsSandbox`, `retireToolsSandbox`, `listAdminContributions`, `invokeAdminOperation`) plus `toolsSandbox` on `createSession`, `createSessionForAgent`, and `createSessionForWorkflow`. |
| MCP (`pilotswarm-mcp`) | Lower snake_case tools matching each agent-exposed operation (`list_tools_sandbox_profiles`, `create_tools_sandbox`, etc.), `stop_tools_sandbox_compute` and `restart_tools_sandbox` for a person, `toolsSandbox` on `create_session` and `create_session_for_workflow`, pinned `toolsSandbox` on `get_session_detail` / `list_sessions`, plus dynamic snake_case tools for startup-registered host `AdminContribution` operations when the caller holds admin authority. |
| Built-in agent tools | An ordinary agent gets no tool that manages sandboxes. With a sandbox provider, a management agent (`agent-manager`, `generic-superagent`) whose human owner turned the flag `sessions.tools_sandbox` on receives the 8 owner-scoped snake_case tools (`list_tools_sandbox_profiles`, `get_tools_sandbox_defaults`, `set_tools_sandbox_default` for user scope, `create_tools_sandbox`, `list_tools_sandboxes`, `get_tools_sandbox`, `detach_tools_sandbox_session`, `delete_tools_sandbox`). Administrator operations (`retire_tools_sandbox`, deployment default, `list_admin_contributions`, `invoke_admin_operation`, and host `AdminContribution` tools) follow the `featureTools` precedent and reach a management agent only when an administrator owns it. Durable children inherit their parent's sandbox binding automatically. Manager `create_agent_session` accepts `toolsSandbox` for top-level sessions. |
| Headless CLI (`pilotswarm`) | `pilotswarm sandboxes <profiles\|defaults\|create\|list\|get\|detach\|delete\|stop\|restart\|retire>`, `pilotswarm sessions <create\|list\|get\|delete>`, and `pilotswarm admin <list\|invoke\|<contribution-id> <operation>>`. |

Authorization is always enforced in the service, never solely in a client.
Without a startup-registered host `AdminContribution`, no host-specific
administrative controls appear on any surface.

## Workers are the exception

`PilotSwarmWorker` always connects directly to the datastore (`{ store }`).
It is the trusted backend that executes turns — it is not a client of the
deployment, it is part of it.
