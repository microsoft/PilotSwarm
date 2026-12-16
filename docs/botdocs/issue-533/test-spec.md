# Issue #533 Test Spec

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)

## Summary

This test plan covers two new regression test files and seven existing targeted suites. Every new regression test fails against `origin/main` before the fix and passes after the fix. No existing test file is edited.

## New Regression Tests (Must Fail Before Fix)

### 1. `packages/sdk/test/local/child-lookup-cost.test.js` (fake storage, no DB)

| Case | Setup | Assertion before fix | Assertion after fix |
|---|---|---|---|
| `delete_agent` reads only the child it deletes | 300 idle children, 1,000 other sessions, 30 parallel `delete_agent` calls | Fails: `getStatus` is 9,000, `sessionRowsLoaded` is 39,000, `getChildOutcome` is 9,000 | Passes: `listSessionsCalls === 0`, `getSession <= 30`, `getStatus <= 30`, `getValue <= 30`, `getChildOutcome === 0`, peak concurrent `getStatus <= 8` |
| Other single-child tools do not scan siblings or call `getStatus` | 100 idle children, parallel `message_agent`, `complete_agent`, `cancel_agent`, `regenerate_agent` | Fails: scans all 100 children per call | Passes: `listSessionsCalls === 0`, `getStatus === 0`, `getSession <= calls` |
| Missing or foreign child ID reports `Known agents` without per-child `getStatus` | 50 children, 100 other sessions, `delete_agent` on missing ID and foreign child ID | Fails: calls `getStatus` 50 times per missing lookup | Passes: error lists only non-system direct children; `getStatus === 0`, `getChildOutcome === 0` |
| System child and workflow test bench handling | 1 system child and 1 `serviceKind: "workflow-test"` child | — | System child throws worker-managed refusal without `getStatus`; test bench throws not-found and is excluded from `Known agents` |
| `check_agents` uses `listChildSessions` and `listChildOutcomes` with bounded concurrency and in-flight coalescing | 60 children, 200 other sessions, 5 parallel `check_agents` calls in one step | Fails: 5 full `listSessions` scans, 300 `getStatus`, peak concurrency 60+ | Passes: `listChildSessionsCalls === 1`, `listSessionsCalls === 0`, `listChildOutcomesCalls === 1`, `getChildOutcome === 0`, `getSession === 0`, `getStatus === 60`, peak concurrency `<= 8` |
| Sequential `check_agents` across steps does not return stale data | 2 sequential `check_agents` calls after a child is added | — | Second call runs a fresh load and includes the new child |
| `wait_for_agents` with explicit IDs resolves all IDs from one load | 100 children, `resolveWaitForAgents` with 10 explicit IDs | Fails: 11 full loads and 1,100 `getStatus` calls | Passes: `listChildSessionsCalls === 1`, `getStatus === 0`, `getChildOutcome === 0`; missing and system IDs still throw exact errors |
| `listChildSessions` activity uses parent-scoped query, bulk outcomes, and bounded concurrency | 40 children, 100 other sessions, `listChildSessionsV2` activity | Fails: `listSessions` called, 40 `getChildOutcome`, peak concurrency 40 | Passes: `listChildSessionsCalls === 1`, `listChildOutcomesCalls === 1`, `getSession === 0`, peak concurrency `<= 8` |

### 2. `packages/sdk/test/local/cms-list-child-sessions.test.js` (real disposable PG16)

| Case | Setup | Assertion |
|---|---|---|
| `PgSessionCatalog.listChildSessions` returns only non-deleted direct children of one parent | Real PG16 schema with parent A (3 direct children, 1 soft-deleted child, 1 grandchild) and parent B (2 direct children) plus 10 unrelated roots | Returns only the 2 live direct children of parent A, ordered newest first, with `owner`, `sessionKind`, `serviceKind`, `isSystem`, and `parentSessionId` intact; excludes soft-deleted, grandchild, parent B, and unrelated rows |
| `EXPLAIN` uses `idx_<schema>_sessions_parent` when table has many sessions | Seed unrelated sessions and inspect query plan or result correctness | Returns only parent A's children without errors on PostgreSQL 16 |

## Existing Targeted Suites (Unchanged)

| Test file | Why it covers this change |
|---|---|
| `packages/sdk/test/local/inline-control-tools.test.js` | Verifies control-bridge fence tests and mock `PilotSwarmClient` without `_catalog` (`bridgeOfEndedTurn`). |
| `packages/sdk/test/local/child-cleanup.test.js` | Verifies `completeAgent`, `cancelAgent`, `deleteAgent`, and `listChildSessions` / `listChildSessionsV2` activity with mocked `PilotSwarmClient`. |
| `packages/sdk/test/local/child-lifecycle-parent-view.test.js` | Verifies parent view of child status across `check_agents` and `wait_for_agents`. |
| `packages/sdk/test/local/parent-child-handoff.test.js` | Verifies inline and generator child handoff with mocked `PilotSwarmClient`. |
| `packages/sdk/test/local/spawn-agent-child-budget.test.js` | Verifies `spawn_agent` child budget admission on real PostgreSQL 16. |
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | Verifies `PilotSwarmClient._getSessionInfo` status derivation and stale-error recovery. |
| `packages/sdk/test/local/workflow-session-row.test.js` | Verifies `PilotSwarmClient._getSessionInfo` on workflow session rows. |

## Exact Commands

Run on the assigned dev builder pod (`pse-devws10`) inside `/workspace/tasks/pilotswarm-issue-533` after `source /workspace/env.sh` and unsetting `PG*` and `AZURE_*`:

```bash
# 1. Build and unit / contract checks
npm run build
node --test packages/sdk/test/unit/api-surface-contract.test.mjs packages/sdk/test/unit/cms-migrations-shape.test.mjs
python3 docs/formal/session-consistency/check-annotations.py

# 2. Fake-storage regression and existing mock suites (no DB needed)
cd packages/sdk
GITHUB_TOKEN=placeholder node ../../node_modules/vitest/vitest.mjs run \
  test/local/child-lookup-cost.test.js \
  test/local/inline-control-tools.test.js \
  test/local/child-cleanup.test.js \
  test/local/child-lifecycle-parent-view.test.js \
  test/local/retry-exhaustion-state.test.js

# 3. Real PG16 targeted suites (against disposable /workspace/pg/pilotswarm-issue-533)
DATABASE_URL="postgresql://postgres@127.0.0.1:<PORT>/pilotswarm_test" \
GITHUB_TOKEN=placeholder \
  node ../../node_modules/vitest/vitest.mjs run \
  test/local/cms-list-child-sessions.test.js \
  test/local/spawn-agent-child-budget.test.js \
  test/local/workflow-session-row.test.js
```
