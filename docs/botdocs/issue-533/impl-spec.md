# Issue #533 Implementation Spec

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)

## Summary

This plan updates two files in `packages/sdk/src` to eliminate full-catalog scans, per-child fan-out on single-child tools, repeated `wait_for_agents` loads, and unbounded read bursts. `client.ts` stays unchanged so `TurnConsistency.tla` `ClientReadRow` remains untouched. No SQL migrations, orchestration versions, or existing tests change.

## File Ownership

| File | Responsibility |
|---|---|
| `packages/sdk/src/cms.ts:1310-1325, 2400-2455` | Declare optional `listChildSessions?(parentSessionId: string): Promise<SessionRow[]>` on `SessionCatalog` and implement it on `PgSessionCatalog`. |
| `packages/sdk/src/session-proxy.ts:3519-3565, 4741-4747, 4983-5006, 7720-7768` | Add bounded-concurrency helpers, O(1) `resolveManagedChild`, single-load `resolveWaitForAgents`, in-flight coalescing, and parent-scoped `loadDirectChildSessions` / `listChildSessions` activity loading. |

## Ordered Steps

### Step 1: Add `listChildSessions` to `SessionCatalog` and `PgSessionCatalog`

1. In `packages/sdk/src/cms.ts`, add an optional method declaration to `SessionCatalog` next to `listSessions`:
   ```ts
   /** List all non-deleted direct child sessions of one parent, newest first. */
   listChildSessions?(parentSessionId: string): Promise<SessionRow[]>;
   ```
2. Implement `listChildSessions(parentSessionId: string): Promise<SessionRow[]>` on `PgSessionCatalog` using a parameterized query filtered by `sess.parent_session_id = $1 AND sess.deleted_at IS NULL`, ordered by `sess.updated_at DESC, sess.session_id DESC`.
3. Select the exact columns expected by `rowToSessionRow`, including owner joins and extra session columns (`session_kind`, `service_kind`, `service_of`, `workflow_ref`, `context_tier`, `model_resolution_source`, `transcript_epoch`, `last_regenerated_at`, `active_turn_index`, `turn_high`).
4. Select `NULL::text AS group_id` so unplaced reads match `cms_get_session` and `cms_list_sessions` instead of exposing the legacy `sessions.group_id` column.
5. Quote the schema identifier with `"${this.sql.schema}"` matching all other raw queries in `PgSessionCatalog`.

### Step 2: Add bounded-concurrency and child-loading helpers in `session-proxy.ts`

1. Add module-private constant `DIRECT_CHILD_READ_CONCURRENCY = 8`.
2. Add a small FIFO concurrency limiter `createConcurrencyLimiter(limit: number)` returning `ConcurrencyLimiter`, always releasing its slot in `finally`.
3. Add `getClientCatalog(sdkClient)` and `loadDirectChildRows(sdkClient, parentSessionId)` returning `RawDirectChildEntry[]`:
   - If `clientCatalog?.listChildSessions` exists, query `clientCatalog.listChildSessions(parentSessionId)` and filter `!row.deletedAt && !isWorkflowTestBench(row)`.
   - Else if `clientCatalog?.listSessions` exists, query `clientCatalog.listSessions()` and filter `!row.deletedAt && !isWorkflowTestBench(row) && row.parentSessionId === parentSessionId`.
   - Else fall back to `sdkClient.listSessions()` and filter `s.parentSessionId === parentSessionId`.
4. Add `directChildEntryFromRow(row)` for single-child callers that do not need live orchestration status.
5. Add `enrichDirectChildEntry(sdkClient, entry, catalog, includeResultSource, includeOutcome)`:
   - Calls `sdkClient._getSessionInfo(sessionId, includeResultSource ? { includeResultSource: true } : undefined)` first. `client.ts` stays untouched so `ClientReadRow` and `ClientReadStatus` stay back-to-back.
   - When `includeOutcome` is true and `catalog?.getChildOutcome` exists, reads `catalog.getChildOutcome(sessionId).catch(() => null)` after `_getSessionInfo` in the same slot. That preserves `row -> status -> outcome` order and never reads deleted children's outcomes.
   - Maps all output fields identically to the existing return object.
6. Add `loadDirectChildSessionsWithClient(sdkClient, parentSessionId, catalog, includeResultSource, limitRun, loadRows)`:
   - Fetches live direct children via `loadRows()`. Returns `[]` if empty.
   - Enriches each live child through `limitRun` using `enrichDirectChildEntry(..., includeOutcome = true)` so at most 8 per-child reads execute concurrently.

### Step 3: Update `runTurn` child bridge and `listChildSessions` activity

1. Inside `runTurn`, create one turn-scoped `childReadLimit = createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY)`.
2. Add in-flight promise coalescing for `loadDirectChildRowsCoalesced` and `loadDirectChildSessions`. Clear each reference inside `try/finally` before settlement so later calls always read fresh state.
3. Add in-flight per-child coalescing in `resolveManagedChild(agentId, opts?: { includeLiveStatus?: boolean })` using `inFlightManagedChildren` keyed by `live:<id>` or `row:<id>`:
   - Normalize `targetSessionId` and `targetOrchId`.
   - When `clientCatalog?.getSession` exists:
     - Read `row = await childReadLimit(() => clientCatalog.getSession(targetSessionId))`. Release the limiter slot before any not-found fallback.
     - If `!row || row.deletedAt != null || isWorkflowTestBench(row) || row.parentSessionId !== input.sessionId`, load non-system direct child IDs via `loadDirectChildRowsCoalesced(sdkClient)` and throw the exact `"not found. Known agents: ..."` error.
     - If `row.isSystem`, throw the exact `"worker-managed system agent"` error.
     - If `opts?.includeLiveStatus` is true, call `enrichDirectChildEntry(sdkClient, { fromCatalog: true, row }, catalog, false, false)` under `childReadLimit` and re-check `enriched.isSystem`.
     - Otherwise return `directChildEntryFromRow(row)` directly.
   - When `clientCatalog?.getSession` does not exist (minimal mock client), fall back to `loadDirectChildSessions()` and preserve the exact existing lookup and error messages.
4. Update `deleteAgent` to call `resolveManagedChild(args.agent_id, { includeLiveStatus: true })`. Keep all other single-child callers (`regenerateAgent`, `messageAgent`, `completeAgent`, `cancelAgent`, `stopAgentTurn`) using `resolveManagedChild(args.agent_id)`.
5. Update `resolveWaitForAgents(agentIds?: string[])`:
   - When `agentIds && agentIds.length > 0`, load raw direct children once via `loadDirectChildRowsCoalesced(sdkClient)` (which falls back to `sdkClient.listSessions()` when no client catalog exists). Index by `orchId` and validate every ID against that map with the same error messages.
   - When `agentIds` is empty or omitted, call `loadDirectChildSessions()` once, filter `!child.isSystem`, and return running IDs or all non-system IDs as before.
6. Update the `listChildSessions` activity handler to call `loadDirectChildSessionsWithClient` with a fresh `createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY)`.

### Step 4: Verify formal annotations, unit suite, and targeted tests

1. Run `python3 docs/formal/session-consistency/check-annotations.py` to confirm zero annotation drift and verify `git diff packages/sdk/src/client.ts` is empty.
2. Run `npm run test:unit --workspace=pilotswarm-sdk` plus all new and existing targeted tests listed in `test-spec.md`.
