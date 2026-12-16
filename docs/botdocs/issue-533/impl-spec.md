# Issue #533 Implementation Spec

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)

## Summary

This plan updates three files in `packages/sdk/src` to eliminate full-catalog scans, per-child fan-out on single-child tools, duplicate `getSession` and `getChildOutcome` reads, and unbounded read bursts. No SQL migrations, orchestration versions, or existing tests change.

## File Ownership

| File | Responsibility |
|---|---|
| `packages/sdk/src/cms.ts:1370-1390, 2400-2450` | Declare optional `listChildSessions?(parentSessionId: string): Promise<SessionRow[]>` on `SessionCatalog` and implement it on `PgSessionCatalog`. |
| `packages/sdk/src/client.ts:1432-1440` | Accept optional `cmsRow?: SessionRow \| null` in `PilotSwarmClient._getSessionInfo` to avoid a duplicate `getSession` read when the caller already fetched the row. |
| `packages/sdk/src/session-proxy.ts:3519-3565, 4741-4747, 4983-5006, 7720-7768` | Add bounded-concurrency helpers, O(1) `resolveManagedChild`, single-load `resolveWaitForAgents`, in-flight coalescing, and bulk child/outcome loading for `loadDirectChildSessions` and `listChildSessions`. |

## Ordered Steps

### Step 1: Add `listChildSessions` to `SessionCatalog` and `PgSessionCatalog`

1. In `packages/sdk/src/cms.ts`, add an optional method declaration to `SessionCatalog` next to `listSessions`:
   ```ts
   /** List non-deleted direct child sessions of one parent, newest first. */
   listChildSessions?(parentSessionId: string): Promise<SessionRow[]>;
   ```
2. Implement `listChildSessions(parentSessionId: string): Promise<SessionRow[]>` on `PgSessionCatalog` using a parameterized query filtered by `sess.parent_session_id = $1 AND sess.deleted_at IS NULL`, ordered by `sess.updated_at DESC, sess.session_id DESC`.
3. Select the exact columns expected by `rowToSessionRow`, including owner joins and extra session columns (`session_kind`, `service_kind`, `service_of`, `workflow_ref`, `context_tier`, `model_resolution_source`, `transcript_epoch`, `last_regenerated_at`, `active_turn_index`, `turn_high`).
4. Quote the schema identifier with `"${this.sql.schema}"` matching all other raw queries in `PgSessionCatalog`.

### Step 2: Accept pre-fetched `cmsRow` in `PilotSwarmClient._getSessionInfo`

1. In `packages/sdk/src/client.ts`, widen the internal `_getSessionInfo` options type to:
   ```ts
   options?: { includeResultSource?: boolean; cmsRow?: SessionRow | null }
   ```
2. Keep the `// TLA+: docs/formal/session-consistency/TurnConsistency.tla ClientReadRow` comment directly above the `cmsRow` binding.
3. Resolve `cmsRow` as:
   ```ts
   const cmsRow = options && Object.prototype.hasOwnProperty.call(options, "cmsRow")
       ? (options.cmsRow ?? null)
       : await this._catalog.getSession(sessionId);
   ```
4. Leave all downstream status derivation, sync logic, and return fields unchanged.

### Step 3: Add bounded-concurrency and child-loading helpers in `session-proxy.ts`

1. Add module-private constant `DIRECT_CHILD_READ_CONCURRENCY = 8`.
2. Add a small FIFO concurrency limiter `createConcurrencyLimiter(limit: number)` that returns `run<T>(fn: () => Promise<T>): Promise<T>`, always releasing its slot in `finally`.
3. Add `loadDirectChildRows(sdkClient, parentSessionId)` returning `{ fromCatalog: true, row: SessionRow }[]` or `{ fromCatalog: false, info: PilotSwarmSessionInfo }[]`:
   - If `clientCatalog?.listChildSessions` exists, query `clientCatalog.listChildSessions(parentSessionId)` and filter out `isWorkflowTestBench(row)`.
   - Else if `clientCatalog?.listSessions` exists, query `clientCatalog.listSessions()` and filter `!row.deletedAt && !isWorkflowTestBench(row) && row.parentSessionId === parentSessionId`.
   - Else fall back to `sdkClient.listSessions()` and filter `s.parentSessionId === parentSessionId`.
4. Add `enrichChildEntry(sdkClient, entry, outcome, includeResultSource)` that calls `sdkClient._getSessionInfo` (passing `cmsRow: entry.row` only when `entry.fromCatalog` is true) and maps fields identically to the existing return object.
5. Add `loadDirectChildSessionsWithClient(sdkClient, parentSessionId, catalog, includeResultSource, limitRun, loadRows)`:
   - Fetch raw direct children via `loadRows()`. If empty, return `[]`.
   - When `catalog?.listChildOutcomes` exists, call `catalog.listChildOutcomes(parentSessionId).catch(() => null)` once and build a `Map<string, ChildOutcomeRow>` by `childSessionId`.
   - Otherwise, when `catalog?.getChildOutcome` exists, read `getChildOutcome(childId).catch(() => null)` inside each limited per-child task.
   - Enrich every child through `limitRun` so at most 8 per-child reads execute concurrently.

### Step 4: Update `runTurn` child bridge and `listChildSessions` activity

1. Inside `runTurn`, create one turn-scoped `childReadLimit = createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY)`.
2. Add in-flight promise coalescing for `loadDirectChildRowsCoalesced` and `loadDirectChildSessions`, clearing each reference in `.finally(...)` when it settles so later steps always read fresh state.
3. Add in-flight per-child coalescing in `resolveManagedChild(agentId, opts?: { includeLiveStatus?: boolean })`:
   - Normalize `targetSessionId` and `targetOrchId`.
   - When `clientCatalog?.getSession` exists:
     - Read `row = await childReadLimit(() => clientCatalog.getSession(targetSessionId))`. Release the limiter slot before any not-found fallback.
     - If `!row || row.deletedAt != null || isWorkflowTestBench(row) || row.parentSessionId !== input.sessionId`, load non-system direct child IDs via `loadDirectChildRowsCoalesced(sdkClient)` and throw the exact `"not found. Known agents: ..."` error.
     - If `row.isSystem`, throw the exact `"worker-managed system agent"` error.
     - If `opts?.includeLiveStatus` is true, enrich via `enrichChildEntry(sdkClient, { fromCatalog: true, row }, null, false)` under `childReadLimit` (and re-check `resolved.isSystem`).
     - Otherwise return the resolved child object directly from `row` (`status: row.state`, `orchId`, `sessionId`, `parentSessionId`, `isSystem: false`, `sessionKind: row.sessionKind ?? "agent"`, etc.).
   - When `clientCatalog?.getSession` does not exist (minimal mock client), fall back to `loadDirectChildSessions()` and preserve the exact existing lookup and error messages.
4. Update `deleteAgent` to call `resolveManagedChild(args.agent_id, { includeLiveStatus: true })`. Keep all other single-child callers (`regenerateAgent`, `messageAgent`, `completeAgent`, `cancelAgent`, `stopAgentTurn`) using `resolveManagedChild(args.agent_id)`.
5. Update `resolveWaitForAgents(agentIds?: string[])`:
   - When `agentIds && agentIds.length > 0`, load raw direct children once via `loadDirectChildRowsCoalesced(sdkClient)` (if `clientCatalog` exists; otherwise `loadDirectChildSessions()`), index by `orchId`, and validate every requested ID against that single map using the exact same `"not found"` and `"worker-managed system agent"` error messages.
   - When `agentIds` is empty or omitted, call `loadDirectChildSessions()` once, filter `!child.isSystem`, and return running IDs or all non-system IDs as before.
6. Update the `listChildSessions` activity handler to call `loadDirectChildSessionsWithClient` with a fresh `createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY)`.

### Step 5: Verify formal annotations and targeted tests

1. Run `python3 docs/formal/session-consistency/check-annotations.py` to confirm zero annotation drift.
2. Run all new regression tests (confirming RED before Step 1–4 and GREEN after) plus all existing targeted tests listed in `test-spec.md`.
