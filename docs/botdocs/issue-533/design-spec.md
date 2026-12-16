# Issue #533 Design Spec — Single-Child Lookups and Bounded Child Reads

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)
- **Owner:** @affandar

## Summary

Each in-turn child tool call currently reads every session in the catalog and loads live status for every direct child. Parallel calls on a session with hundreds of children exhaust the worker database pool and cancel the turn. This fix resolves named child tools in one lookup, queries one parent's children and outcomes in bulk, caps read concurrency, and shares in-flight loads.

## Background

During a model turn, a parent session can call built-in tools to inspect, message, stop, complete, cancel, wait on, or delete its spawned sub-agents. Those tool calls run inside the turn activity on the worker and share the worker's database connection pools.

| Name | Meaning |
|---|---|
| `resolveManagedChild` | Looks up one named direct child before a single-child tool acts on it. |
| `loadDirectChildSessions` | Loads all direct children of the parent with their live status and outcome. |
| `resolveWaitForAgents` | Resolves the target child IDs for a `wait_for_agents` call. |
| `_getSessionInfo` | Merges one session's catalog row with its live orchestration status and latest response. |
| `listChildSessions` | Catalog query returning non-deleted direct child rows for one parent ID. |

## Repro

A parent session has 300 idle direct children (`child-0` to `child-299`). The deployment has 1,000 unrelated sessions (`other-0` to `other-999`). In one model step, the model sends 30 parallel `delete_agent` calls (`child-0` through `child-29`).

| Step | What happens | Cumulative storage reads |
|---|---|---|
| 1 | 30 parallel `delete_agent` calls invoke `resolveManagedChild`. | 0 reads. |
| 2 | Each call runs `loadDirectChildSessions`, which calls `listSessions()`. | 30 full scans; 39,000 session rows loaded. |
| 3 | Each call runs `Promise.all` over all 300 direct children. | 9,000 child enrichments start at once. |
| 4 | Each enrichment reads `getSession`, `getStatus`, `getValue`, and `getChildOutcome`. | 9,000 `getSession`, 9,000 `getStatus`, 9,000 `getValue`, 9,000 `getChildOutcome`. |
| 5 | Each `delete_agent` keeps 1 child entry and discards the other 299. | 36,000 per-child reads plus 30 full-table scans for 30 deletes. |

**Observed failure:** On a worker with a 50-connection orchestration pool, all 50 connections saturate. Work-item lock renewal times out, the runtime cancels the turn, and the session stays stuck in `running` with no active turn.

## Why It Happens

Four design flaws multiply together inside the in-turn child control bridge.

1. **Single-child tools scan every child.** Every call to `delete_agent`, `cancel_agent`, `complete_agent`, `stop_agent_turn`, `message_agent`, and `regenerate_agent` calls `resolveManagedChild`. That helper calls `loadDirectChildSessions`, loads every direct child with four storage reads each, and discards all entries except one.
2. **Listing direct children scans the entire catalog.** `loadDirectChildSessions` and the `listChildSessions` activity call `listSessions()`, which fetches every non-deleted session in the deployment and filters by `parentSessionId` in memory. Each child enrichment then calls `getSession` again inside `_getSessionInfo` and calls `getChildOutcome` one child at a time.
3. **Waiting on explicit child IDs loads the full list repeatedly.** `resolveWaitForAgents` calls `loadDirectChildSessions()` first, discards the list when `agentIds` is non-empty, and then calls `resolveManagedChild` once per ID.
4. **Parallel calls do not share in-flight loads or bound concurrency.** Both `loadDirectChildSessions` and the `listChildSessions` activity run unbounded `Promise.all` over all direct children. Parallel calls in one model step each start an independent load.

The exact source lines for each point are listed in the Source References table below.

## The Fix

Single-child tools read only the named child row and check its parent. Multi-child tools query one parent's rows and outcomes in bulk under bounded concurrency and in-flight coalescing.

### Trace 1: Same 30 parallel `delete_agent` calls with the fix

| Step | What happens | Cumulative storage reads |
|---|---|---|
| 1 | 30 parallel `delete_agent` calls invoke `resolveManagedChild` with live status enabled. | 0 reads. |
| 2 | **Changed:** Each call reads only its own row via `getSession(targetId)` and checks `parentSessionId === parent`. | 30 `getSession` calls; 0 `listSessions` calls; 0 extra rows. |
| 3 | **Changed:** Per-child live reads acquire a turn-local limiter slot (max 8 concurrent) and pass the fetched `cmsRow` to `_getSessionInfo`. | Peak 8 concurrent reads; 0 duplicate `getSession` calls. |
| 4 | **Changed:** Each call runs `getStatus` and `getValue` for that one child only, with no `getChildOutcome` read. | 30 `getStatus`, 30 `getValue`, 0 `getChildOutcome`. |
| 5 | Each `delete_agent` inspects its child's status and requests deletion. | 30 targeted lookups instead of 9,000; pool stays healthy. |

### Trace 2: Parallel `check_agents` or `wait_for_agents` with IDs

| Step | What happens | Storage reads |
|---|---|---|
| 1 | A model step runs 3 parallel `check_agents` calls on 300 children. | 1 shared in-flight load starts. |
| 2 | The load calls `listChildSessions(parentId)` and `listChildOutcomes(parentId)`. | 1 indexed child-row query (300 rows, 0 unrelated sessions) and 1 outcome query. |
| 3 | `_getSessionInfo` runs for each child with `cmsRow` pre-supplied, capped at 8 concurrent reads. | 0 `getSession`, 300 `getStatus`, at most 300 `getValue`, peak concurrency 8. |
| 4 | In a separate step, `wait_for_agents` passes 10 explicit child IDs. | 1 `listChildSessions(parentId)` query validates all 10 IDs; 0 `getStatus`, 0 `getValue`, 0 `getChildOutcome`. |

### Trace 3: Missing or foreign child ID

| Step | What happens | Storage reads |
|---|---|---|
| 1 | `delete_agent` receives an unknown ID or another parent's child ID. | 1 `getSession(targetId)`. |
| 2 | Parent check fails; the error path calls the coalesced direct-child row loader for `"Known agents"`. | 1 `listChildSessions(parentId)`; 0 `getStatus`, 0 `getValue`, 0 `getChildOutcome`. |

## What the Fix Does Not Cover

- **Cross-turn or cross-session concurrency.** The read concurrency cap of 8 is per turn activity (and per `listChildSessions` activity call). For example, if 20 independent parent sessions on one worker all call `check_agents` simultaneously, total concurrent reads across sessions can reach 160.
- **Unfiltered `list_sessions` tool calls.** Calling `list_sessions` still reads the session catalog through `sdkClient.listSessions()`. For example, a session calling `list_sessions` with no filters on a 10,000-session deployment still fetches all rows.
- **Stored-procedure migration for `#208`.** This change adds a direct parameterized query on `PgSessionCatalog.listChildSessions` using the existing `idx_<schema>_sessions_parent` index from migration 0088. It does not add a new CMS stored procedure or migration.
- **Downstream `deleteSession` cascade cost.** Deleting an already-terminal child with many grandchildren still runs `getDescendantSessionIds` and deletes each descendant sequentially inside `PilotSwarmClient._deleteSession`.

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| Add a new CMS SQL stored procedure migration (`cms_list_child_sessions`) | Violates the no-migration rule and is unnecessary because migration 0088 already created `idx_<schema>_sessions_parent` on `sessions(parent_session_id)`. |
| Cache direct child lists across the whole turn | Stale cache after an earlier `spawn_agent` or `delete_agent` in the same turn would hide newly spawned children or show deleted ones. Coalescing only while in flight avoids stale reads. |
| Skip `_getSessionInfo` inside `deleteAgent` | `deleteAgent` needs the live merged status (`completed`, `failed`, or `cancelled`) to decide between direct deletion and enqueuing a graceful delete command. |
| Read from the worker's `catalog` parameter directly instead of `sdkClient._getCatalog()` | Existing tests and isolated client instances configure the session catalog on `PilotSwarmClient`. Reading `sdkClient._getCatalog()` stays consistent with `listSessions()` and `_getSessionInfo()`. |

## Compatibility and Risks

- **Zero breaking changes.** No public SDK export, tool name, tool argument, tool result string, error message format, event payload, or database schema changes.
- **Test-double compatibility.** Minimal `PilotSwarmClient` test doubles without `_getCatalog()` fall back to `sdkClient.listSessions()`. Partial catalogs without `listChildSessions` or `listChildOutcomes` fall back to `listSessions` and `getChildOutcome`.
- **Single-child status freshness.** `delete_agent` still calls `_getSessionInfo` for its target child. `message_agent`, `complete_agent`, `cancel_agent`, `stop_agent_turn`, and `regenerate_agent` do not use `child.status`, so skipping `_getSessionInfo` for them saves two orchestration reads per call without changing behavior.
- **Formal model alignment.** `client.ts` carries `TurnConsistency.tla ClientReadRow` on `_getSessionInfo`. Passing an immediately pre-fetched `cmsRow` preserves the exact `ClientReadRow` before `ClientReadStatus` ordering modelled in `TurnConsistency.tla`.

## What This Adds

| Kind | Addition | Scope |
|---|---|---|
| Optional interface method | `SessionCatalog.listChildSessions?(parentSessionId: string): Promise<SessionRow[]>` | `packages/sdk/src/cms.ts` (implemented on `PgSessionCatalog`) |
| Optional internal option | `options.cmsRow?: SessionRow \| null` on `PilotSwarmClient._getSessionInfo` | `packages/sdk/src/client.ts` (`@internal`) |
| Internal helpers | `DIRECT_CHILD_READ_CONCURRENCY = 8`, `createConcurrencyLimiter`, `loadDirectChildRows`, `loadDirectChildSessionsWithClient`, `enrichChildEntry` | `packages/sdk/src/session-proxy.ts` (module-private) |
| Exports, flags, events, columns | None. | — |

## Rules Relaxed for This Change

None.

## Source References

| Claim | Repo | File and line | Commit SHA |
|---|---|---|---|
| `loadDirectChildSessions` scans all sessions and fans out unbounded `Promise.all` | `pilotswarm` | `packages/sdk/src/session-proxy.ts:3519-3546` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| `resolveManagedChild` calls `loadDirectChildSessions` and keeps one entry | `pilotswarm` | `packages/sdk/src/session-proxy.ts:3548-3561` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| `resolveWaitForAgents` loads all children then calls `resolveManagedChild` per ID | `pilotswarm` | `packages/sdk/src/session-proxy.ts:4741-4747` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| Single-child tool callers (`regenerateAgent`, `messageAgent`, `completeAgent`, `cancelAgent`, `stopAgentTurn`, `deleteAgent`) | `pilotswarm` | `packages/sdk/src/session-proxy.ts:4594-5006` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| `listChildSessions` activity repeats the full-catalog scan and unbounded fan-out | `pilotswarm` | `packages/sdk/src/session-proxy.ts:7722-7768` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| Inline client borrows the worker's shared provider and catalog pools | `pilotswarm` | `packages/sdk/src/session-proxy.ts:1833-1844` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| `_getSessionInfo` reads `getSession`, `getStatus`, and `_getLatestResponse` (`ClientReadRow` / `ClientReadStatus`) | `pilotswarm` | `packages/sdk/src/client.ts:1432-1458` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| Existing `idx_<schema>_sessions_parent` index on `sessions(parent_session_id)` | `pilotswarm` | `packages/sdk/src/migrations/workflow-0088.ts:855-857` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| Existing `listChildOutcomes` query backed by `idx_<schema>_child_outcomes_parent` | `pilotswarm` | `packages/sdk/src/cms.ts:2853-2858` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
| Existing `TurnConsistency.tla` `ClientReadRow` and `ClientReadStatus` actions | `pilotswarm` | `docs/formal/session-consistency/TurnConsistency.tla:1178-1205` | `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` |
