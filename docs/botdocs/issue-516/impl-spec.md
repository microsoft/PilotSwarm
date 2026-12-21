# Implementation Spec — Issue 516: Forward Paging From Sequence 0 in Session Events

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm`
**Upstream main:** `e72cfe00e`
**Issue:** [microsoft/PilotSwarm#516](https://github.com/microsoft/PilotSwarm/issues/516)

---

## Summary

This plan adds migration `0110` and updates the three callers that sent `0` for "no cursor yet". It also refreshes the API and MCP descriptions and updates the migration inventory fixture. Each step keeps changes minimal and scoped to the right layer.

---

## Ordered Implementation Steps

### Step 1: Add CMS migration `0110` and its diff note

| File | Action | Details |
|---|---|---|
| `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts` | Create | Export `sessionEventsAfterSeqZeroMigration(schema: string): string`. Escape `schema` with `schema.replace(/"/g, '""')`. Use `SET LOCAL lock_timeout = '5s';`. `CREATE OR REPLACE FUNCTION` for both 3-arg `(p_session_id TEXT, p_after_seq BIGINT, p_limit INT)` and 4-arg `(p_session_id TEXT, p_after_seq BIGINT, p_limit INT, p_event_types TEXT[])` overloads of `cms_get_session_events` with `IF p_after_seq IS NOT NULL AND p_after_seq >= 0 THEN`. Keep `v_limit` clamping (`1..1000`) and `RETURNS SETOF` identical. |
| `packages/sdk/src/migrations/0110_diff.md` | Create | Document migration `0110` (`session_events_after_seq_zero`), noting zero table/index/data changes, unified diffs against baselines `0013` (3-arg) and `0025` (4-arg), mixed-version behavior, and upgrade note. |
| `packages/sdk/src/cms-migrations.ts` | Edit | Import `sessionEventsAfterSeqZeroMigration` and append `{ version: "0110", name: "session_events_after_seq_zero", sql: sessionEventsAfterSeqZeroMigration(schema) }` right after `0109`. |

### Step 2: Fix callers that send `0` for "no cursor yet"

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/web/web-client.ts` | `WebPilotSwarmSession._catchUp` | Omit `afterSeq` when `this.lastSeenSeq === 0`: pass `...(this.lastSeenSeq > 0 ? { afterSeq: this.lastSeenSeq } : {})` to `this.api.call("getSessionEvents", ...)`. |
| `packages/sdk/src/client.ts` | `PilotSwarmSession._poll` | Pass `this.lastSeenSeq > 0 ? this.lastSeenSeq : undefined` as the second argument to `catalog.getSessionEvents(...)`. |
| `packages/app/ui/core/src/controller.js` | `PilotSwarmUiController.syncSessionEvents` | Pass `afterSeq > 0 ? afterSeq : undefined` as the second argument to `this.transport.getSessionEvents(...)`. |

### Step 3: Update descriptions, comments, and generated Web API types

| File | Symbol | Change |
|---|---|---|
| `packages/app/mcp/src/tools/sessions.ts` | `get_session_events` tool & `after_seq` schema | Clarify that omitting `after_seq` returns the latest page, `after_seq: 0` returns the first page (oldest first), and `after_seq > 0` returns events after that sequence number. |
| `packages/sdk/src/cms.ts` | `SessionCatalogProvider.getSessionEvents` JSDoc | Document omitted/`undefined` (latest page), `0` (first page, oldest first), and positive `afterSeq` (next forward page). |
| `packages/sdk/src/management-client.ts` | `PilotSwarmManagementClient.getSessionEvents` JSDoc | Match the exact semantics documented on `SessionCatalogProvider.getSessionEvents`. |
| `packages/sdk/api/src/protocol.js` | `getSessionEvents` operation `summary` | Clarify omitted `afterSeq` (latest page) versus `afterSeq=0` (first page, oldest first) and `afterSeq>0` (forward paging). |
| `packages/sdk/src/web/generated-op-methods.ts` | Generated JSDoc for `getSessionEvents` | Regenerate via `npm run generate:web-ops --workspace=pilotswarm-sdk` so `web-client-op-coverage.test.mjs` stays clean. |
| `docs/formal/SessionEventWake.tla` | Comment above `PollCompletePage` | Update comment from `p_after_seq <= 0` to `afterSeq omitted -> p_after_seq IS NULL` (zero changes to TLA+ formulas or invariants). |

### Step 4: Update migration pin fixture and add tests

| File | Action | Details |
|---|---|---|
| `packages/sdk/test/fixtures/composition-migrations.json` | Edit (relaxed `existing-test-edit`) | Update git blob SHA-1 for `src/cms-migrations.ts` and insert sorted entries for `src/migrations/0110_diff.md` and `src/migrations/session-events-after-seq-zero-0110.ts`. |
| `packages/sdk/test/unit/cms-migrations-shape.test.mjs` | Append test | Add a test checking migration `0110` registration, quoted schema escaping, and both 3-arg and 4-arg `cms_get_session_events` `p_after_seq >= 0` definitions. Do not modify existing tests. |
| `packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs` | Create | Unit tests for migration `0110`, `WebPilotSwarmSession._catchUp` (`lastSeenSeq = 0` vs `> 0`), and `PilotSwarmSession._poll` (`lastSeenSeq = 0` vs `> 0`). |
| `packages/sdk/test/local/cms-events-after-seq-zero.test.js` | Create | PG16 tests for `0110` upgrade, idempotency, and quoted schemas. Tests `afterSeq` `0`, `undefined`, and `-1` on 3-arg and 4-arg overloads, plus forward paging across `100` events (`limit: 40`). |
| `packages/app/ui/core/test/sync-events-cursor.test.mjs` | Create | Unit test verifying `PilotSwarmUiController.syncSessionEvents` omits `afterSeq` when `lastSeq = 0` and passes `lastSeq` when positive. |
| `packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` | Create | Verifies MCP `get_session_events` forwards `0` as `0` and omitted as `undefined`. Checks schema text and forward paging across `100` events from `0` to end. |

---

## Source References

| File | Role | Pinned SHA |
|---|---|---|
| `packages/sdk/src/cms-migrations.ts` | Migration registry and prior `0013` / `0025` proc definitions | `e72cfe00e` |
| `packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts` | Reference pattern for latest migration `0109` | `e72cfe00e` |
| `packages/sdk/src/migrations/0109_diff.md` | Reference pattern for migration diff notes | `e72cfe00e` |
| `packages/sdk/src/web/web-client.ts` | `WebPilotSwarmSession._catchUp` caller | `e72cfe00e` |
| `packages/sdk/src/client.ts` | `PilotSwarmSession._poll` caller | `e72cfe00e` |
| `packages/app/ui/core/src/controller.js` | `PilotSwarmUiController.syncSessionEvents` caller | `e72cfe00e` |
| `packages/app/mcp/src/tools/sessions.ts` | MCP `get_session_events` tool definition | `e72cfe00e` |
| `packages/sdk/api/src/protocol.js` | Web API operation table | `e72cfe00e` |
| `packages/sdk/test/fixtures/composition-migrations.json` | Migration inventory blob-hash fixture | `e72cfe00e` |
