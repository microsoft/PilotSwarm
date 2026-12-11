# Issue 433 Test Specification

- **Status:** Ready for TDD Execution
- **Issue:** [microsoft/PilotSwarm#433](https://github.com/microsoft/PilotSwarm/issues/433)
- **Builder Environment:** `pse-devws4` (`/workspace/tasks/pilotswarm-issue-433`, Node `24.22.1`)

All targeted tests run locally with `FilesystemSessionStore` and `SqliteProvider.inMemory()`, requiring no PostgreSQL instance. No existing test file or helper is edited.

## New Regression Tests

File: `packages/sdk/test/local/workflow-memory-loss-foreign-cancelled.test.js`

Each test drives the real `runTurnV5` activity registered by `registerActivities` against a shared `FilesystemSessionStore` representing two workers (the current worker and a racing older-build worker).

| # | Test Case | Setup | Expected Before Fix (RED) | Expected After Fix (GREEN) |
|---|---|---|---|---|
| 1 | Direct prompt decided this turn hits `foreign_cancelled_winner` | `visit = { nodeExecutionId: NX2, open: true, inherited: false }`. Turn calls `opts.controlToolBridge.completeWorkflowNode`. Racing old build commits `{ turnKey: "k2", result: { type: "cancelled" } }` at `v2`. | Fails: `lost` is `[]` instead of 1 `session_lost`. | Passes: `lost` has 1 `{ nodeExecutionId: NX2, childSessionId, reason: "session_lost" }`; emits `snapshot_unpublished` (`foreign_cancelled_winner`); returns completed `v2`; `turnEnd` cursor `0`. |
| 2 | Inherited prompt decided this turn hits `foreign_cancelled_winner` | `visit = { nodeExecutionId: NX1, open: true, inherited: true }`. Turn calls `completeWorkflowNode`. Racing old build commits cancelled `k2` at `v2`. | Fails: `lost` is `[]` instead of 1 `session_lost`. | Passes: `lost` has 1 `{ nodeExecutionId: NX1, childSessionId, reason: "session_lost" }`. |
| 3 | Cross-worker race: older build decided visit, this attempt hits `foreign_cancelled_winner` | `visit = { nodeExecutionId: NX2, open: true, inherited: false }`. During turn, store `nodeState` becomes `"completed"` without this attempt calling `completeWorkflowNode`; old build commits cancelled `k2` at `v2`. | Fails: `lost` is `[]` instead of 1 `session_lost`. | Passes: fence reads `"completed"` via `readNodeStateAfterWriters` and records 1 `session_lost`. |
| 4 | Same-turnKey adoption of a real winner on a decided visit | `visit = { nodeExecutionId: NX2, open: true, inherited: false }`. Turn calls `completeWorkflowNode`. Racing worker commits `{ turnKey: "k2", result: { type: "completed", content: "winner" } }` at `v2`. | Passes (regression guard). | Passes: `lost` is `[]`; no `snapshot_unpublished` event; returns adopted `"winner"` result at `v2`. |
| 5 | Undecided Workflow visit hits `foreign_cancelled_winner` | `visit = { nodeExecutionId: NX2, open: true, inherited: false }`, `nodeState` stays `"pending"`, `completeWorkflowNode` is not called. Racing old build commits cancelled `k2` at `v2`. | Passes (regression guard). | Passes: `lost` is `[]`; emits `snapshot_unpublished` (`foreign_cancelled_winner`). |

## Existing Test Files Covering Touched Code

| File | Coverage |
|---|---|
| `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` | Workflow turn-to-visit fence, admission checks, and `session_lost` recording on cancelled attempts (`21` tests). |
| `packages/sdk/test/local/turn-control-run-turn.test.js` | `runTurn` lifecycle commits, turn control, and `foreign_cancelled_winner` unpublished event and steer credit (`64` tests). |
| `packages/sdk/test/local/turn-lifecycle.test.js` | `runTurnPreamble` and `runTurnCommit` unit contract, including `foreign_cancelled_winner` (`31` tests). |

## Exact Commands

Run all commands inside `/workspace/tasks/pilotswarm-issue-433` on `pse-devws4-builder-0` with ambient `PG*` and `AZURE_*` variables unset and Node `24.22.1` on `PATH`:

```bash
export PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE AZURE_AUTHORITY_HOST
cd /workspace/tasks/pilotswarm-issue-433

# 1. TDD RED check (before editing session-proxy.ts)
npx --workspace=pilotswarm-sdk vitest run \
  test/local/workflow-memory-loss-foreign-cancelled.test.js

# 2. Build after implementing the fix
npm run build

# 3. Full targeted verification (new + existing covering suites)
npx --workspace=pilotswarm-sdk vitest run \
  test/local/workflow-memory-loss-foreign-cancelled.test.js \
  test/local/workflow-simplified-turn-fence.test.js \
  test/local/turn-control-run-turn.test.js \
  test/local/turn-lifecycle.test.js

# 4. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Source References

| Reference | Repository | Location | Pinned SHA |
|---|---|---|---|
| Existing fence tests | `pilotswarm` | `packages/sdk/test/local/workflow-simplified-turn-fence.test.js` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing `foreign_cancelled_winner` runTurn test | `pilotswarm` | `packages/sdk/test/local/turn-control-run-turn.test.js:1012-1045` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
| Existing `turn-lifecycle` tests | `pilotswarm` | `packages/sdk/test/local/turn-lifecycle.test.js` | `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` |
