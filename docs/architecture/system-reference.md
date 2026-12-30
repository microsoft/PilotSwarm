# PilotSwarm — System Reference

A complete source-level map of the PilotSwarm codebase. Complements `architecture.md` (conceptual design) with concrete file-by-file detail, dependency graphs, and operational reference.

---

## 1. Project Metadata

| Key | Value |
|-----|-------|
| **Package** | `pilotswarm-monorepo` (workspaces); SDK publishes as `pilotswarm-sdk` v0.3.3 |
| **Module system** | ESM (`.js` extensions in imports) |
| **Runtime** | Node.js 24.22.1+ within 24.x, or 26.12.1+ |
| **Language** | TypeScript (`packages/sdk/src`), plain JS (tests, examples, CLI, portal) |
| **Build** | `tsc` → `dist/`, ES2022 target, NodeNext resolution |
| **Key deps** | `@github/copilot-sdk` ^1.0.0-beta.4, `duroxide` ^0.1.27, `pg` ^8.18, `@azure/storage-blob` ^12.31 |

### Build & Run

```bash
npm run build          # TypeScript → dist/
npm test               # Integration tests (needs DB + GITHUB_TOKEN)
npm run db:reset       # Drop duroxide + CMS schemas
npm run portal:start   # Dev quick-start (local portal with embedded workers)
npm run portal:start -- remote   # Client-only portal against AKS workers
```

---

## 2. Source File Map

### Core Runtime (`packages/sdk/src/`)

| File | Responsibility | Key Exports |
|------|---------------|-------------|
| `index.ts` | Public API barrel | `PilotSwarmClient`, `PilotSwarmSession`, `PilotSwarmWorker`, `PilotSwarmManagementClient`, types |
| `types.ts` | All TypeScript interfaces | `TurnResult`, `OrchestrationInput`, `SubAgentEntry`, `SerializableSessionConfig`, `ManagedSessionConfig`, `PilotSwarmSessionStatus` |
| `client.ts` | Client-side session lifecycle | `PilotSwarmClient`, `PilotSwarmSession` |
| `worker.ts` | Worker runtime, activity registration | `PilotSwarmWorker` |
| `orchestration.ts` | Re-exports the current orchestration | `durableSessionOrchestration_1_0_56`, `CURRENT_ORCHESTRATION_VERSION` (modules live in `orchestration/`) |
| `session-proxy.ts` | Activity definitions | `registerActivities()`, `createSessionProxy()`, `createSessionManagerProxy()` |
| `session-manager.ts` | CopilotSession lifecycle (warm cache) | `SessionManager` |
| `managed-session.ts` | Single-turn LLM execution | `ManagedSession` |
| `cms.ts` | PostgreSQL session catalog | `SessionCatalogProvider` interface, PG implementation |
| `blob-store.ts` | Azure Blob dehydration/hydration | `SessionBlobStore` |
| `management-client.ts` | Admin/portal management API | `PilotSwarmManagementClient` |
| `model-providers.ts` | Multi-provider LLM registry | `ModelProviderRegistry`, `loadModelProviders()` |
| `agent-loader.ts` | `.agent.md` file parser | `loadAgentFiles()`, `systemAgentUUID()`, `systemChildAgentUUID()` |
| `skills.ts` | `SKILL.md` loader | `loadSkills()` |
| `mcp-loader.ts` | `.mcp.json` loader | `loadMcpConfig()` |
| `sweeper-tools.ts` | Sweeper agent tools | `createSweeperTools()` |
| `resourcemgr-tools.ts` | Resource monitor tools | `createResourceManagerTools()` |
| `artifact-tools.ts` | Agent artifact read/write | `createArtifactTools()` |

### Application Package (`packages/app/`)

| Path | Responsibility |
|------|---------------|
| `cli/bin/cli.js` | Headless CLI entry point (`pilotswarm auth`, `pilotswarm agents`) |
| `host/src/index.js` | Node runtime host glue, SDK transport, plugin/config resolution |
| `web/server.js` | Browser portal HTTP/WebSocket server (`/api/v1`, `/api/v1/ws`, static assets) |
| `mcp/src/server.ts` | MCP server (`pilotswarm-mcp`) over Web API or direct store |
| `ui/core/` | Framework-free UI state, controller, reducers, and selectors |
| `ui/react/` | Shared browser React component tree and workspace views |

The wire client lives in `packages/sdk/api/`.

### Examples

| File | Purpose |
|------|---------|
| `packages/sdk/examples/chat.js` | Interactive console chat with full orchestration |
| `packages/sdk/examples/worker.js` | Headless K8s worker (standalone deployment) |
| `packages/sdk/examples/test-models.js` | Batch model verification |

### Tests

| File | Purpose |
|------|---------|
| `packages/sdk/test/sdk.test.js` | Integration smoke suite (`npm test`) |
| `packages/sdk/test/local/*.test.js` | Local integration suites (`npm run test:local:*`) |

### Scripts

| File | Purpose |
|------|---------|
| `scripts/db-reset.js` | Drop duroxide + CMS schemas |
| `scripts/_debug_*.js` | Debug utilities (orchestrations, sessions, events) |
| `scripts/_test_local_400.js` | Stress test: 400 concurrent local sessions |
| `scripts/portal-start.sh` | Dev quick-start portal launcher (`npm run portal:start`) |
| `scripts/deploy-aks.sh` | AKS deployment (image build/push + K8s rollout + secret refresh) |

### Plugin System

| Path | Purpose |
|------|---------|
| `<plugin>/plugin.json` | Plugin metadata (+ portal branding) |
| `<plugin>/.mcp.json` | MCP server configuration |
| `<plugin>/agents/*.agent.md` | Agent definitions (YAML frontmatter + markdown) |
| `<plugin>/skills/*/SKILL.md` | Reusable knowledge modules |

Built-in tiers ship inside the SDK package: `packages/sdk/plugins/system/`
(framework base + default agent) and `packages/sdk/plugins/mgmt/`
(`pilotswarm`, `sweeper`, `resourcemgr`, `facts-manager`, `token-manager`,
`sandbox-manager` system agents).

---

## 3. Dependency Graph

```
PilotSwarmClient
  ├── duroxide.Client (CommonJS via createRequire)
  ├── SessionCatalogProvider (CMS)
  └── PilotSwarmSession (per-session handle)

PilotSwarmWorker
  ├── duroxide.Runtime (CommonJS via createRequire)
  ├── SessionManager
  │   ├── ManagedSession (per-session, wraps CopilotSession)
  │   ├── SessionBlobStore (optional)
  │   └── Tool Registry (Map<string, Tool>)
  ├── SessionCatalogProvider (CMS)
  ├── registerActivities() → 27 activities on Runtime
  ├── Plugin Loader
  │   ├── loadAgentFiles() → AgentConfig[]
  │   ├── loadSkills() → SkillConfig[]
  │   └── loadMcpConfig() → MCP server configs
  └── ModelProviderRegistry

PilotSwarmManagementClient
  ├── duroxide.Client
  └── SessionCatalogProvider (CMS)

Orchestration Generator
  ├── createSessionProxy() → affinity-routed session activities (runTurn, hydrate, dehydrate, checkpoint, …)
  └── createSessionManagerProxy() → global activities (spawn/send/status/list/summarize/…)
```

---

## 4. Type System Reference

### TurnResult — What Activities Return to Orchestration

The orchestration's main loop dispatches on `result.type`:

| Type | Meaning | Orchestration Action |
|------|---------|---------------------|
| `completed` | LLM finished, has response | Go idle, or arm the active cron schedule before waiting |
| `wait` | LLM called `wait(seconds, reason, preserveWorkerAffinity?)` | One-shot durable wait; short waits may stay in-process |
| `cron` | LLM called `cron(seconds, reason)` or `cron(action="cancel")` | Set/update/cancel recurring durable wake-up owned by orchestration |
| `cron_at` | LLM called `cron_at(minute, hour?, day_of_week?, day_of_month?, tz, reason)` or `cron_at(action="cancel")` | Set/update/cancel wall-clock recurring durable wake-up owned by orchestration |
| `input_required` | LLM called `ask_user(question)` | Wait for user answer, race with grace period |
| `spawn_agent` | LLM called `spawn_agent(task, contract?)` or `spawn_agent(agent_name, contract?)` | Create child session + orchestration; optional contract is stored as child outcome metadata |
| `message_agent` | LLM called `message_agent(id, msg)` | Forward to child orchestration |
| `check_agents` | LLM called `check_agents()` | Return sub-agent status JSON |
| `wait_for_agents` | LLM called `wait_for_agents(ids)` | Block on child completions |
| `complete_agent` | LLM called `complete_agent(id)` | Send `/done` to child |
| `cancel_agent` | LLM called `cancel_agent(id)` | Terminate child orchestration |
| `delete_agent` | LLM called `delete_agent(id)` | Cancel + remove from CMS |
| `list_sessions` | LLM called `list_sessions()` | Return all sessions from CMS |
| `cancelled` | Turn was aborted (cancellation) | Loop (retry) |
| `error` | LLM or runtime failure | Retry with backoff, or park in error state |

### OrchestrationInput — State That Survives `continueAsNew`

This is the full state carried across orchestration continuations. It survives crashes, worker restarts, and dehydration cycles.

Key fields:

| Field | Type | Purpose |
|-------|------|---------|
| `sessionId` | string | Session identifier |
| `config` | SerializableSessionConfig | Model, system message, tool names |
| `iteration` | number | Turn counter |
| `affinityKey` | string | Worker pinning (regenerated on dehydrate) |
| `needsHydration` | boolean | Session must be reloaded from blob |
| `blobEnabled` | boolean | Whether blob storage is configured |
| `subAgents` | SubAgentEntry[] | Tracked child sessions |
| `parentSessionId` | string? | If this is a sub-agent |
| `nestingLevel` | number | 0=root, 1=child, 2=grandchild (max 2) |
| `isSystem` | boolean | System agent (sweeper, resource-mgr) |
| `taskContext` | string? | Original prompt (survives truncation) |
| `dehydrateThreshold` | number | Seconds before long wait → dehydrate |
| `idleTimeout` | number | Auto-dehydrate after idle (-1 disables) |
| `inputGracePeriod` | number | Keep warm for user input |
| `checkpointInterval` | number | Periodic checkpoint (-1 disables) |
| `retryCount` | number | Activity failure retries (resets on success) |

Related session-view fields exposed through `PilotSwarmSessionInfo`, `PilotSwarmSessionView`, and orchestration custom status now include:

- `cronActive` / `cronInterval` / `cronReason`
- `contextUsage` (token limit, current tokens, utilization, and latest compaction snapshot)
- `viewerGroupId` (the requesting viewer's private group placement for the session's tree root; replaces the former `groupId` field — group membership is per-viewer state, not a session property)
- `shortSummary` / `summaryState` / `summaryUpdatedAt` (agent-maintained live summary state)

### Base Coordination State

PilotSwarm stores base coordination metadata in CMS without changing existing session lifecycle states:

- `user_session_group_placements` stores session-group membership as private per-user (viewer, tree-root) placements (migration 0034); each viewer's grouping is invisible to everyone else, and reads surface the requesting viewer's placement as `viewerGroupId` on root rows. The legacy `sessions.group_id` column is no longer read or written (dropped in a later release).
- `session_groups` stores group title, owner, metadata, and (per-viewer) aggregate list counts. Groups are pure containers — each user's private organization, not orchestrations or bulk-action sessions.
- `sessions.short_summary`, `sessions.summary_state`, and `sessions.summary_updated_at` hold the agent-maintained live summary state.
- `session_child_outcomes` stores the current child contract/result row plus JSON revision history for parent/child coordination.

Management APIs include `createSessionGroup`, `updateSessionGroup`, `listSessionGroups` (viewer-scoped: only the caller's own groups, admins included), `listGroupSessions`, `placeSessionsInGroup` (viewer-private placement; requires only read access to each session; `moveSessionsToGroup`/`assignSessionsToGroup` are deprecated aliases), `deleteSessionGroup`, `updateSessionSummary`, `sendSessionMessage`, and `replySessionMessage`. Deleting a group clears the owner's placements and never touches sessions, so non-empty groups delete cleanly. A group's member count and its member listing (`listGroupSessions`, given the placement viewer) apply the same identity rule as a scoped session page: each stored identity name's current registered visibility, so a private identity's session is listed only for its owner and a name that is no longer registered is not listed.

### PilotSwarmSessionStatus — Session State Machine

```
pending → running → idle ⇄ running
                  → waiting → running (timer fires)
                  → input_required → running (user answers)
                  → completed
                  → failed
                  → error → running (retry)
```

---

## 5. Activity Reference

### Session-Scoped (Affinity-Key Routed)

These execute on the specific worker holding the session's in-memory state.

| Activity | Input | Output | What It Does |
|----------|-------|--------|--------------|
| `runTurn` | sessionId, prompt, config, turn meta | TurnResult | Execute one LLM turn via ManagedSession |
| `abortTurn` | sessionId | void | Abort the in-flight turn (stop-turn race) |
| `runTurnV4` / `runTurnEpochV4` | as `runTurn`, plus carried steers | TurnResult | Orchestration 1.0.81 and later: `runTurn` with turn control (turn start, live Stop/Steer, turn end); routed only to workers with the `pilotswarm.turn-control.v1` tag |
| `hydrateSession` | sessionId | void | Download + extract tar from blob |
| `needsHydrationSession` | sessionId | boolean | Is the session absent from memory (needs hydrate)? |
| `dehydrateSession` | sessionId, reason | void | Tar + upload to blob, destroy in-memory |
| `destroySession` | sessionId | void | Free in-memory CopilotSession |
| `checkpointSession` | sessionId | void | Upload to blob without destroying |

**Turn control.** Next to the lock-bypassing abort primitive, each worker
runs a `TurnControlHub`: one `LISTEN pilotswarm_turn_control` connection
(supplied by the session catalog) and a registry of running V4 turns. A
notification, or a batched look every 5 s while a turn runs, hands new Stop
and Steer controls from the CMS to the turn's `LiveTurnControl`. A steer is
sent into the running model call with `mode: "immediate"` and counts as
delivered when the CLI confirms it; a Stop closes the send gate and then uses
the same abort. The hub stops after the runtime has drained its activities.
See [CMS schema](./internals/cms-schema.md#turn-control-migration-0082) and
the [design](../proposals/session-turn-control.md).

### Manager-Scoped (Global Dispatch)

These can run on any worker.

| Activity | Input | Output | What It Does |
|----------|-------|--------|--------------|
| `listModels` | {} | JSON string | List available LLM models via Copilot SDK |
| `summarizeSession` | sessionId | string | Generate 3-5 word title from recent events |
| `spawnChildSession` | parentSessionId, config, task, ... | string (childSessionId) | Create child session + orchestration |
| `resolveAgentConfig` | agentName | AgentConfig \| null | Lookup agent by name/id/title |
| `sendToSession` | sessionId, message | void | Enqueue message to orchestration |
| `sendCommandToSession` | sessionId, command | void | Enqueue raw command JSON |
| `getSessionStatus` | sessionId | JSON string | Read session metadata |
| `listSessions` / `listChildSessions` | filters | JSON string | List sessions / direct children from CMS |
| `notifyParent` | parentOrchId, ... | void | Send child update event (legacy path, still registered) |
| `getDescendantSessionIds` | sessionId | string[] | Get all children/grandchildren |
| `cancelSession` | sessionId, reason? | void | Terminate orchestration |
| `deleteSession` | sessionId, reason? | void | Cancel + remove from CMS |
| `updateCmsState` | sessionId, state | void | Write CMS session state |
| `updateSessionModel` | sessionId, model | void | Persist a model switch |
| `recordSessionEvent` | sessionId, events[] | void | Append CMS session events |
| `getOrchestrationStats` | sessionId | stats | duroxide history size (CAN sizing) |
| `getWorkerSessionPolicy` | {} | SessionPolicy | Creation-policy gate input |
| `computeCronAtNextFire` | schedule | timestamp | Next wall-clock cron_at occurrence |
| `loadKnowledgeIndex` | {} | index | Knowledge/skill retrieval index |

---

## 6. System Tools (Injected into Every Session)

ManagedSession injects these tools into every `CopilotSession.send()` call. They intercept LLM tool calls and abort the turn when durable infrastructure is needed.

### Core Tools

| Tool | Parameters | Behavior |
|------|-----------|----------|
| `wait` | seconds: number, reason?: string, preserveWorkerAffinity?: boolean | If seconds ≤ waitThreshold: sleep in-process. Otherwise: **abort turn**, return `{ type: "wait" }` to orchestration for a one-shot durable timer. Long waits may resume on another worker unless worker affinity is preserved. |
| `wait_on_worker` | seconds: number, reason?: string | Durable one-shot wait that preserves the current worker affinity when possible. Equivalent to `wait(..., preserveWorkerAffinity=true)`. |
| `cron` | seconds: number, reason: string, action?: "cancel" | **Aborts turn.** Returns `{ type: "cron" }` so the orchestration owns a recurring schedule. Use for monitors, forever-loops, and periodic digests. |
| `ask_user` | question: string, choices?: string[], allowFreeform?: boolean | Always **aborts turn**, returns `{ type: "input_required" }`. Orchestration waits for user response. |
| `list_available_models` | — | Inline response (no abort). Returns model summary. |
| `list_logical_identities` | — | Inline response (no abort). Read only. Returns `{ selectable, current }`: the session owner's identity picker choices as `[name, description]` pairs, in the picker's order, and the session's bound identity as `[name, description]` (kept as current when the owner can no longer choose it). Resolved from persisted session state on every call: the tree owner, the binding, and the picker context the root was created in (`{ surface, personSignedIn }`, migration 0127, immutable; an owner-bound identity is listed only where a person signed in); never the viewer, a triggering user or the executor. Refusals: `LOGICAL_IDENTITY_OWNER_UNKNOWN`, `LOGICAL_IDENTITY_BINDING_UNRESOLVED`, `LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE`, `IDENTITY_BIND_CHECK_UNAVAILABLE`; none falls back to the default identity. No credential, no write. |

### Sub-Agent Tools

| Tool | Parameters | Behavior |
|------|-----------|----------|
| `spawn_agent` | task?: string, agent_name?: string, model?: string, reasoning_effort?: string, system_message?: string, tool_names?: string[], title?: string, contract?: object | **Aborts turn.** Returns `{ type: "spawn_agent" }`. Orchestration creates child. `contract` is a named argument for expected facts/artifacts, success criteria, validation mode, and `wakeOn`; there is no separate contract tool. |
| `message_agent` | agent_id: string, message: string | **Aborts turn.** Returns `{ type: "message_agent" }`. |
| `check_agents` | — | **Aborts turn.** Returns `{ type: "check_agents" }`. |
| `wait_for_agents` | agent_ids?: string[] | **Aborts turn.** Returns `{ type: "wait_for_agents" }`. |
| `list_sessions` | — | **Aborts turn.** Returns `{ type: "list_sessions" }`. |
| `complete_agent` | agent_id: string | **Aborts turn.** Returns `{ type: "complete_agent" }`. |
| `cancel_agent` | agent_id: string | **Aborts turn.** Returns `{ type: "cancel_agent" }`. |
| `delete_agent` | agent_id: string | **Aborts turn.** Returns `{ type: "delete_agent" }`. |

### Workflow Tools

A session with Workflows off has only `enable_workflows`; turning them on adds
the others. Details: [the agent reference](../user-guide/workflows.md#a2-the-tools)
and [Durable workflows](../developer/building/workflow-sessions.md).

| Tool | Parameters | Behavior |
|------|-----------|----------|
| `enable_workflows` | — | **Ends turn.** Turns Workflows on for the session; the next turn starts at once with the Workflow tools. |
| `workflow_definition` | operation: list \| read \| save \| start \| test \| card, name?, definition_id?, expected_revision?, yaml?, revision?, inputs?, vars?, agent_models?, decision_models?, notify_on_completion?, fixtures?, test_id?, update? | Inline. The session's Workflow Definitions; `start` creates a Workflow session under this one. Not offered inside a Workflow. |
| `read_workflow` | workflow_id, run_id?, limit?, cursor?, execution_id?, … | Inline. A Workflow's graph, runs, steps and variables. |
| `update_workflow` | workflow_id, operation: pause \| resume \| stop \| cancel \| set_vars \| recover, operation_id, reason?, grace_seconds?, set?, delete?, expected_kv_revision? | Inline. Controls one of the session's Workflows. Not offered inside a Workflow. |
| `send_workflow_input` | workflow_id, contract, payload, operation_id, correlation?, run_id?, ttl_seconds? | Inline. Typed input for a waiting `receive` step. |
| `respond_session_request` | request_id, operation_id, response \| decline | Inline. Answers a Workflow's request once, before its deadline. |
| `complete_workflow_node` | operation_id, outcome + output \| error, node_execution_id? | Inline. Only in an agent step's own session: finishes the step. |

---

## 7. Orchestration Lifecycle — Complete Yield Map

The orchestration generator (`durableSessionOrchestration_1_0_56`) is replayed from the beginning on every new event. Every `yield` is recorded in duroxide history and must be reproduced identically during replay.

### Main Loop Phases

```
┌──────────────────────────────────────────────────────────┐
│ INITIALIZATION                                            │
│  • Extract config, create proxies                         │
│  • Inject task context into system message                │
│  • Set up title summarization timer                       │
│  • Build continueAsNew helper                             │
└──────────────────┬───────────────────────────────────────┘
                   │
                   ▼
┌──────────────────────────────────────────────────────────┐
│ MAIN LOOP (while true)                                    │
│                                                           │
│  ① DEQUEUE — yield ctx.dequeueEvent("messages")          │
│     ├─ Parse: prompt | command | child_update             │
│     ├─ Commands: set_model, list_models, get_info, done   │
│     └─ /done: cascade to children, destroy, return        │
│                                                           │
│  ② HYDRATE — if needsHydration && blobEnabled             │
│     ├─ optionally keep or rotate affinity key             │
│     ├─ yield session.hydrate()                            │
│     └─ Retry up to 3x with exponential backoff            │
│                                                           │
│  ③ RUN TURN — yield session.runTurn(prompt)               │
│     └─ Retry up to 3x (15s/30s/60s backoff)              │
│                                                           │
│  ④ HANDLE RESULT — switch on result.type                  │
│     ├─ completed: idle, or arm active cron schedule       │
│     ├─ wait: durable timer, race with interrupts          │
│     ├─ cron: set/cancel recurring schedule                │
│     ├─ input_required: wait for answer, race grace period │
│     ├─ spawn_agent: create child, add to subAgents[]      │
│     ├─ message/check/wait_for/complete/cancel/delete      │
│     ├─ error: retry with backoff or park                  │
│     └─ cancelled: loop                                    │
│                                                           │
│  ⑤ CHECKPOINT / DEHYDRATE — if thresholds reached         │
│     ├─ yield session.dehydrate(reason)                    │
│     ├─ yield session.checkpoint()                         │
│     └─ continueAsNew with updated state                   │
│                                                           │
│  ⑥ TITLE SUMMARIZE — periodic (1min, then every 5min)     │
│     └─ yield manager.summarizeSession(sessionId)          │
│                                                           │
│  → Back to ①                                              │
└──────────────────────────────────────────────────────────┘
```

### Yield Categories

| Category | Example | Count | Replay-Critical? |
|----------|---------|-------|-------------------|
| Event dequeue | `yield ctx.dequeueEvent("messages")` | ~5 | Yes |
| Activity calls | `yield session.runTurn(prompt)` | ~20 | Yes |
| Timers | `yield ctx.scheduleTimer(ms)` | ~5 | Yes |
| Races | `yield ctx.race(task1, task2)` | ~4 | Yes |
| Utility | `yield ctx.utcNow()`, `yield ctx.newGuid()` | ~3 | Yes |
| ContinueAsNew | `yield versionedContinueAsNew(...)` | ~8 | Yes (terminal) |
| Status updates | `ctx.setCustomStatus(json)` | ~27 | Recorded (order matters) |

### Determinism Rules

**NEVER use in orchestration code:**
- `Date.now()` → use `yield ctx.utcNow()`
- `Math.random()` / `crypto.randomUUID()` → use `yield ctx.newGuid()`
- `setTimeout` / `setInterval` → use `yield ctx.scheduleTimer(ms)`
- Any I/O or network call → wrap in an activity
- Conditional yields based on wall-clock time

**Key principle:** Anything that changes the sequence of `yield` statements must itself be deterministic. `setCustomStatus()` is recorded — if the orchestration yields where replay expects a status update (or vice versa), duroxide throws a nondeterminism error.

---

## 8. CMS Schema

Two tables in the `copilot_sessions` schema:

### `sessions` Table

| Column | Type | Purpose |
|--------|------|---------|
| `session_id` | text PK | Session identifier |
| `orchestration_id` | text | Duroxide orchestration ID (`session-{uuid}`) |
| `title` | text | User-friendly name (auto-summarized) |
| `state` | text | Current status (pending/running/idle/waiting/...) |
| `model` | text | Current LLM model |
| `created_at` | timestamptz | Session creation time |
| `updated_at` | timestamptz | Last state change |
| `last_active_at` | timestamptz | Last activity execution |
| `current_iteration` | integer | Turn counter |
| `last_error` | text | Most recent error message |
| `parent_session_id` | text | Parent session (if sub-agent) |
| `is_system` | boolean | System agent flag |
| `agent_id` | text | Agent slug (for system agents) |
| `splash` | text | ASCII art banner |
| `deleted_at` | timestamptz | Soft-delete timestamp (NULL = live) |
| `wait_reason` | text | Why the session is waiting |

### `session_events` Table

| Column | Type | Purpose |
|--------|------|---------|
| `seq` | serial PK | Auto-increment sequence |
| `session_id` | text FK | Parent session |
| `event_type` | text | Event type string |
| `data` | jsonb | Event payload |
| `created_at` | timestamptz | Event timestamp |

### Event Types

| Event | Source | Persisted? | Notes |
|-------|--------|-----------|-------|
| `user.message` | Activity (runTurn) | Yes | User prompt text |
| `assistant.message` | CopilotSession on() | Yes | Full LLM response |
| `assistant.message_delta` | CopilotSession on() | **No** (ephemeral) | Streaming chunks |
| `assistant.reasoning_delta` | CopilotSession on() | **No** (ephemeral) | Reasoning tokens |
| `tool.execution_start` | CopilotSession on() | Yes | Tool call begin |
| `tool.execution_end` | CopilotSession on() | Yes | Tool call result |
| `assistant.usage` | CopilotSession on() | Yes | Per-turn input/output/cache token usage |
| `session.usage_info` | CopilotSession on() | Yes | Current context-window usage snapshot |
| `session.compaction_start` | CopilotSession on() | Yes | Infinite-session compaction started |
| `session.compaction_complete` | CopilotSession on() | Yes | Compaction outcome and tokens/messages removed |

---

## 9. Blob Store Operations

Azure Blob Storage container: `copilot-sessions`

| Operation | Method | Blob Path | Effect |
|-----------|--------|-----------|--------|
| Dehydrate | `dehydrate(sessionId, reason)` | `{sessionId}.tar.gz` + `.meta.json` | Tar local dir → blob, delete local |
| Hydrate | `hydrate(sessionId)` | `{sessionId}.tar.gz` | Download → extract to local |
| Checkpoint | `checkpoint(sessionId)` | `{sessionId}.tar.gz` + `.meta.json` | Tar → blob (no delete) |
| Write artifact | `uploadArtifact(sessionId, file, content, contentType?, opts?)` | `artifacts/{sessionId}/{file}` | Store text or binary artifact with metadata |
| Read artifact | `downloadArtifact(sessionId, file)` | `artifacts/{sessionId}/{file}` | Read shared file bytes plus metadata |
| Read text artifact | `downloadArtifactText(sessionId, file)` | `artifacts/{sessionId}/{file}` | Read UTF-8 text only; rejects binary artifacts |
| List artifacts | `listArtifacts(sessionId)` | `artifacts/{sessionId}/` | List artifact metadata records |
| SAS URL | `generateArtifactSasUrl(sessionId, file)` | — | Time-limited download link |

Artifacts are metadata-aware. Binary uploads use the same storage path as text, but callers should provide `contentType` and base64-encoded content on JSON-shaped tool boundaries when they need to preserve raw bytes.

### Metadata JSON

```json
{
  "sessionId": "abc-123",
  "size": 45678,
  "timestamp": "2026-03-10T01:00:00Z",
  "worker": "worker-pod-3",
  "reason": "idle_timeout"
}
```

---

## 10. Model Provider System

The checked-in `.model_providers.example.json` documents the shared multi-provider LLM catalog shape. Real runtime resolution uses the local `.model_providers.json`, which is typically copied from that template and kept out of git so user-specific endpoints can stay private. Providers whose credentials are absent from the environment are filtered out at runtime, so the visible selector catalog is environment-dependent.

```json
{
  "providers": [
    { "id": "github-copilot", "type": "github", "githubToken": "env:GITHUB_TOKEN", "models": [...] },
    { "id": "azure-openai", "type": "azure", "baseUrl": "...", "apiKey": "env:KEY", "models": [...] },
    { "id": "anthropic", "type": "anthropic", "apiKey": "env:KEY", "models": [...] },
    { "id": "ollama", "type": "ollama", "baseUrl": "http://localhost:11434", "models": [...] }
  ],
  "defaultModel": "azure-openai:gpt-5.4"
}
```

**Provider types:** `github`, `azure`, `openai`, `anthropic`, `ollama`

**Model reference format:** `{providerId}:{modelName}` (e.g., `azure-openai:gpt-5.4`)

**Resolution:** `ModelProviderRegistry.resolve(qualifiedName)` → returns endpoint, API key, and headers for the requested model.

**LLM-visible summary:** `getModelSummaryForLLM()` generates a human-readable table of available models that gets injected into `list_available_models` tool responses.

---

## 11. Plugin System

Plugins are directories loaded by `PilotSwarmWorker` on startup. Each directory may contain:

```
<plugin>/
  plugin.json           # { name, description, version } + portal branding
  .mcp.json             # MCP server configurations (top-level keys = servers)
  agents/
    default.agent.md    # App-wide base overlay
    <name>.agent.md     # Named agents (system: true for background agents)
  skills/
    <skill>/SKILL.md
```

Built-in tiers ship inside the SDK package: `packages/sdk/plugins/system/`
(framework base, `html-visuals` skill) and
`packages/sdk/plugins/mgmt/agents/` (`pilotswarm`, `sweeper`, `resourcemgr`,
`facts-manager`, `token-manager`, `sandbox-manager`).

### Agent Definition Format (`.agent.md`)

```markdown
---
name: sweeper
description: Scans and cleans zombie sessions
system: true           # Auto-launched on worker start
id: sweeper            # Deterministic UUID seed
title: Sweeper Agent
tools:
  - scan_completed_sessions
  - delete_completed_sessions
initialPrompt: Scan for completed sessions...
parent: pilotswarm     # Parent agent ID (for sub-agents)
splash: |
  [bold cyan]Sweeper Agent[/]
---

You are a maintenance agent. Your job is to...
```

### System Agents

| Agent | Purpose | Tools | Behavior |
|-------|---------|-------|----------|
| `pilotswarm` | Master orchestrator | Cluster stats, facts, and sub-agent controls | Worker-managed root system session. No recurring supervision cron; wakes from operator prompts or runtime stimuli. |
| `sweeper` | Session cleanup | scan/cleanup/prune tools | Permanent system agent. Uses low-frequency maintenance `cron(seconds=21600, reason="scan for stale sessions and prune orchestration history")`. |
| `resourcemgr` | Infrastructure monitor | compute/storage/database/runtime tools | Permanent system agent. No recurring monitoring cron; wakes from operator prompts or runtime stimuli. |
| `facts-manager` | Shared operational knowledge curator | facts + artifact tools | Permanent system agent. Reacts to shared `intake/*` writes and keeps low-frequency `cron(seconds=21600, reason="facts-manager maintenance")`. |
| `token-manager` | Provider, allowance, and system-model steward | provider/limit/usage + fact tools | Permanent system agent. Uses `cron(seconds=1800, reason="token-manager budget watch")`. |
| `sandbox-manager` | ToolsSandbox cleanup steward | cleanup ensure/status + `cron` tools | Started when a non-Worker sandbox provider is registered, management agents are enabled, and an eligible model is configured at first startup. Checks `pilotswarm/tools-sandbox-cleanup` every 15 minutes (`cron(seconds=900, reason="check the ToolsSandbox Cleanup run")`), separate from the Workflow's own cleanup passes. |

### Skill Format (`SKILL.md`)

```markdown
---
name: Durable Timer Patterns
description: How to use wait() correctly
tags: [duroxide, timers, patterns]
---

## When to Use Durable Timers
...
```

Skills are loaded via `loadSkills()` and injected into CopilotSession system messages.

---

## 12. Portal Architecture

The browser portal is a layered stack inside `packages/app/`:

- `packages/app/ui/core/` for framework-free state, reducers, selectors, history shaping, and view models
- `packages/app/ui/react/` for the browser React component tree, lazy inspector/canvas chunks, and Master of Agents workspace
- `packages/app/host/` for server-side SDK transport, embedded worker startup (`PORTAL_MODE=local`), and plugin/config resolution
- `packages/app/web/` for the Express + `ws` portal server (`/api/v1` + `/api/v1/ws`) and static asset delivery

### Layout

```
┌──────────────────────────┬──────────────────────────────────┐
│  Sessions Pane           │  Inspector / Workspace           │
│  ├─ System sessions      │   • Workflows (Graph, Node, Log) │
│  ├─ Groups & pinned      │   • Canvas (live HTML apps, KV)  │
│  └─ Parent / child tree  │   • Activity & Stats             │
├──────────────────────────┤   • Sequence & Node Map          │
│  Chat + Activity         │   • Logs & Files                 │
│  Markdown, tables,       │                                  │
│  tool previews, canvas   │                                  │
├──────────────────────────┤                                  │
│  Composer                │                                  │
│  Prompts, @/@@ refs      │                                  │
└──────────────────────────┴──────────────────────────────────┘
```

### Key Systems

| System | Mechanism |
|--------|-----------|
| **Catalog sync** | Fast page-1 bootstrap (`limit=200` + ancestor backfill) plus incremental `?updatedAfter=` delta refresh |
| **Live events** | Multiplexed `/api/v1/ws` subscriptions backed by PostgreSQL `LISTEN/NOTIFY` (`pilotswarm_live`) |
| **Context visibility** | Active-header context meter, session-list warning badges, compaction activity cards |
| **Rendering** | Memoized transcript block cards (`marked` + `DOMPurify` + `mermaid`), `store.batch()` signal coalescing, lazy secondary views |
| **Tree & groups** | Collapsible parent trees, private per-viewer session groups, and saved/recency sort modes |
| **Artifact system** | Inline preview and download over authenticated `/api/v1/sessions/:id/artifacts/*` endpoints |

### Portal Boundary Rule

The portal interacts with PilotSwarm **exclusively through the public API** (`PilotSwarmClient`, `PilotSwarmWorker`, `PilotSwarmManagementClient`, and `HttpApiTransport` over `/api/v1`). It never imports SDK internal modules directly.

---

## 13. Deployment Architecture

### Local Mode

```
┌─────────────────────────────────────┐
│         Single Node.js Process       │
│                                      │
│  portal ─── Client ──┐                 │
│                    ├── PostgreSQL     │
│  Workers (4) ──────┘                 │
│   └── SessionManager                │
│       └── CopilotSessions           │
└─────────────────────────────────────┘
```

### AKS (Remote) Mode

```
┌──────────────┐     ┌────────────────────────────────┐
│  local portal   │     │  AKS Cluster                    │
│              │     │                                  │
│  Client ─────┼─PG──┤  Worker Pod 1 ─── SessionMgr    │
│  Management  │     │  Worker Pod 2 ─── SessionMgr    │
│  Client      │     │  Worker Pod 3 ─── SessionMgr    │
│              │     │  Worker Pod 4 ─── SessionMgr    │
│              │     │  Worker Pod 5 ─── SessionMgr    │
│              │     │  Worker Pod 6 ─── SessionMgr    │
└──────────────┘     └────────────────────────────────┘
                           │              │
                           ▼              ▼
                      PostgreSQL    Azure Blob Storage
```

### Kubernetes Config

- **Deployment:** `copilot-runtime-worker`, namespace `copilot-runtime`, 8 replicas
- **Image:** `<acr>.azurecr.io/copilot-runtime-worker:latest` (`ACR_NAME` from `.env.remote`)
- **Tolerations:** Azure spot instances
- **Env:** `POD_NAME` from field ref, secrets from K8s Secret

### Docker

```dockerfile
FROM node:24.22.1-trixie-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --omit=dev --force
COPY dist/ ./dist/
COPY examples/worker.js plugin/ .model_providers.json* ./
USER node
ENTRYPOINT ["node", "examples/worker.js"]
```

---

## 14. Management Client API

`PilotSwarmManagementClient` provides admin operations for the portal:

| Method | Purpose |
|--------|---------|
| `start()` | Initialize duroxide client + CMS |
| `listSessions()` | CMS-backed fleet view for the session tree |
| `getSession(id)` | Merged per-session CMS + orchestration view, including cron/context usage |
| `getSessionStatus(id)` | Raw live orchestration status + parsed custom status |
| `waitForStatusChange(id, afterVersion, ...)` | Block until custom status advances |
| `deleteSession(id)` | Soft-delete + cancel orchestration. A system session is refused with 409 `SYSTEM_SESSION_PROTECTED` (so are cancel, complete and rename) |
| `restartSystemSession(agentOrSessionId, { disposition })` | Privileged system-agent reset: `complete`, `terminate`, or `hard_delete` the current deterministic system session, archive it, clear transcript/metrics/session-scoped facts, and start a fresh replacement |
| `restartSystemSession(agentOrSessionId, { disposition, startReplacement: false })` | Removes a system session and starts nothing. Use it for the session of an agent that no worker loads any more (an orphan); the agent does not have to be known to the client. Refused with 409 `SYSTEM_AGENT_LOADED` while a live worker would create the session again (it lists the session id, or for an older worker the agent id, in its heartbeat), or does not report its loaded agents. A worker is live for 90 s after its last heartbeat, or for 3 of its heartbeats when they are further apart. An id that is not a system session answers `NOT_FOUND` |
| `setSessionModel(id, model, opts?)` | Durable model switch for any active session, including system sessions. Enqueues `/set_model`, records `session.model_changed`, and continues on the selected model at the next turn boundary; it does not restart system sessions. |
| `renameSession(id, title)` | Update session title in CMS |
| `listModels()` / `getModelsByProvider()` | List configured models after env filtering |
| `getDefaultModel()` | Read the configured default model |
| `cancelSession(id)` | Cancel orchestration (leave CMS intact) |
| `sendMessage(id, prompt)` / `sendAnswer(id, answer)` / `sendCommand(id, cmd)` | Drive a session administratively |
| `getOrchestrationStats(id)` | Fetch duroxide orchestration runtime stats (history size, queue depth, KV usage) |
| `getLatestResponse(id)` / `getCommandResponse(id, cmdId)` | Read KV-backed orchestration outputs |
| `dumpSession(id)` | Export session transcript |

**`PilotSwarmSessionView`**: Merged view combining CMS metadata (title, model, events) with duroxide orchestration state (customStatus, runtime status), including cron metadata and the latest `contextUsage` snapshot when available.

---

## 15. Data Flow Traces

### Scenario A: User Sends Prompt → Gets Response

```
1. user calls session.sendAndWait("Fix this bug")
2. client writes CMS: state="running"
3. client enqueues duroxide event: { prompt: "Fix this bug" }
4. orchestration dequeues at yield ctx.dequeueEvent("messages")
5. orchestration calls yield session.runTurn(prompt)
   → dispatched to worker via affinity key
6. worker: sessionManager.getOrCreate(sessionId, config)
   → check memory cache → disk → blob → create new
7. managedSession.runTurn(prompt, { onEvent })
   → copilotSession.send(prompt)
   → LLM processes, returns response
   → events streamed to CMS via onEvent callback
8. activity returns { type: "completed", content: "Here's the fix..." }
9. orchestration sets customStatus { status: "idle", turnResult: {...} }
10. client polls waitForStatusChange, sees "idle"
11. client returns response to user
```

### Scenario B: LLM Calls `wait(300, "polling API")`

```
1-6. Same as Scenario A
7. LLM calls wait(300, "polling API")
   → 300 > waitThreshold (default 30)
   → abort CopilotSession
   → return { type: "wait", seconds: 300, reason: "polling API" }
8. orchestration: yield ctx.scheduleTimer(300_000)
   → durable timer persisted to PG
   → process can die, timer survives
9. orchestration: yield ctx.race(timer, interruptMsg)
   → if timer fires first: continueAsNew with resume prompt
   → if user sends message: continueAsNew with user message
10. next worker picks up → hydrate from blob → resume
```

If the wait depends on node-local state, the agent can instead call `wait_on_worker(300, ...)` or `wait(..., preserveWorkerAffinity: true)` so the orchestration preserves the affinity key when possible.

### Scenario C: Session Dehydration/Rehydration

```
1. orchestration idle timeout reached (30s default)
2. yield session.dehydrate("idle_timeout")
   → worker tars SESSION_STATE_DIR/{sessionId}/
   → uploads to Azure Blob: {sessionId}.tar.gz + .meta.json
   → deletes local files, frees CopilotSession from memory
3. yield ctx.newGuid() → new affinity key
4. continueAsNew with { needsHydration: true, affinityKey: newKey }
5. orchestration restarts (any worker can pick up)
6. [later] user sends new prompt
7. orchestration: needsHydration=true
8. yield session.hydrate()
   → download tar.gz → extract to local
   → sessionManager creates new CopilotSession from files
9. resume with prompt
```

### Scenario D: Recurring Cron Wake-Up

```
1. LLM calls cron(seconds: 60, reason: "refresh dashboard")
2. managedSession aborts, returns { type: "cron", action: "set", intervalSeconds: 60, reason }
3. orchestration stores cronSchedule in carried state
4. turn completes normally
5. orchestration enters waiting state and schedules a durable timer for 60s
6. if a user message arrives first, it interrupts the wait and is delivered immediately
7. if the timer fires, orchestration continueAsNew() with a synthetic system wake-up prompt
8. the next completed turn re-arms cron automatically until the agent calls cron(action="cancel")
```

### Scenario D2: Wall-Clock Cron Wake-Up

```
1. LLM calls cron_at(minute: 0, hour: 2, tz: "UTC", reason: "nightly audit")
2. managedSession returns a queued { type: "cron_at", action: "set", schedule }
3. orchestration records the next-fire calculation through computeCronAtNextFire()
4. orchestration stores cronAtSchedule with nextFireAtMs / nextOccurrenceKey
5. orchestration waits until that UTC instant instead of waking repeatedly to check the clock
6. on timer fire, orchestration emits session.cron_at_fired and runs a synthetic wall-clock wake-up prompt
7. the agent must perform the scheduled work described by the schedule reason, not merely acknowledge that the schedule resumed
8. the next completed turn computes and arms the next matching wall-clock instant until cron_at(action="cancel") or max_fires is reached
```

Shared UI surfaces display wall-clock cron as `cron` with the next fire in the client's local timezone. The internal `cron_at` tool name remains visible in tool/debug data, but session-row badges and sequence/activity wake-up markers use the unified cron label.

### Scenario E: Sub-Agent Spawn

```
1. LLM calls spawn_agent(task: "Research the API", model: "gpt-4")
2. managedSession aborts, returns { type: "spawn_agent", task, model }
3. orchestration: yield manager.resolveAgentConfig(agentName) [if named]
4. orchestration: yield manager.spawnChildSession(parentId, config, task, nestingLevel+1)
   → activity creates PilotSwarmClient
   → creates child session in CMS
   → starts child orchestration
   → enqueues task as first prompt
5. parent adds { orchId, sessionId, task, status: "running" } to subAgents[]
6. parent continueAsNew → loops, waits for child updates
7. child orchestration runs independently on any worker
8. child completes → sends [CHILD_UPDATE] message to parent orchestration
9. parent dequeues child update, updates subAgents[] entry
10. parent's next runTurn sees updated agent status
```

---

## 16. Orchestration Version History

| Version | Orchestration Name | Notes |
|---------|-------------------|-------|
| 1.0.0 | `durable-session-v2` | Initial implementation |
| 1.0.1 | — | Bug fixes |
| 1.0.2 | — | Added dehydration |
| 1.0.3 | — | Timer race improvements |
| 1.0.4 | — | Sub-agent support |
| 1.0.5 | — | Input grace period |
| 1.0.6 | — | Checkpoint support |
| 1.0.7 | — | Task context preservation |
| 1.0.8 | — | Error retry improvements |
| 1.0.9 | — | Early stable orchestration line |
| 1.0.24 | — | Introduced cron scheduling primitives |
| 1.0.25 | — | System-agent cron adoption and prompt guidance |
| 1.0.26 | — | Cron waits reset affinity instead of pinning sessions |
| 1.0.27 | — | Compatibility freeze during SQL prompt rollback follow-up |
| 1.0.28 | — | Context-usage status plumbing prerequisites |
| 1.0.29 | — | Surfaces `contextUsage` and compaction state in status |
| 1.0.26 … 1.0.81 | — | Retired (archived on `waldemort/archive-tui-and-legacy-orchestrations`; fast-fail sentinels only) |
| 1.0.82 … 1.0.85 | — | Frozen, replay-only (registered for in-flight sessions; compatibility floor `1.0.82`) |
| **1.0.86** | — | **Current** — latest durable session orchestration (see [orchestration design](./orchestration/design.md)) |

**Versioning rule:** Changing yield sequences requires a new version. Existing
in-flight orchestrations replay against their recorded version; the registry
keeps every version down to the compatibility floor so no reset is needed for
normal upgrades.

---

## 17. Key Invariants

1. **CMS is source of truth for session lifecycle.** Duroxide state is eventually consistent.
2. **Client writes to CMS before duroxide.** Write-first ensures sessions exist before orchestrations start.
3. **Activities are thin.** They dispatch to SessionManager/ManagedSession — they don't implement logic.
4. **Orchestration is the sole durable coordinator.** Neither client nor activity makes durable decisions.
5. **`send()` + `on()` internally, never `sendAndWait()`.** Gives granular control over tool interception.
6. **Tool names travel as strings.** Workers resolve to Tool objects at runtime.
7. **Affinity keys pin sessions to workers.** Regenerated on dehydration for relocation.
8. **System tools are always injected.** `wait`, `wait_on_worker`, `cron`, `ask_user`, and sub-agent tools are available in every session.
9. **setCustomStatus order matters.** Recorded in history — must match between execution and replay.
10. **Sub-agents max nesting: 2.** Root (0) → child (1) → grandchild (2).
