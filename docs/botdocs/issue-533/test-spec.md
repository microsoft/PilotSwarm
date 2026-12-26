# Issue #533 Test Spec

- **Status:** Proposed
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)

## Summary

This test plan covers two new regression test files, the SDK unit suite, and seven existing targeted suites. Every new cost and catalog test fails on `origin/main` and passes after the fix. The outcome-order guard preserves `origin/main` behavior and passes on both. No existing test file is edited. The full PostgreSQL local suite (Factory Gate F1) runs at publish on the merged head.

## New Regression Tests (Must Fail Before Fix)

### 1. `packages/sdk/test/local/child-lookup-cost.test.js` (fake storage, no DB)

| Case | Setup | Assertion before fix | Assertion after fix |
|---|---|---|---|
| `delete_agent` reads only the child it deletes and bounds concurrent reads | 300 idle children, 1,000 other sessions, 30 parallel `delete_agent` calls | Fails: `listSessionsCalls` is 30, `getStatus` is 9,000, `getChildOutcome` is 9,000 | Passes: `listSessionsCalls === 0`, `sessionRowsLoaded === 0`, `getSession <= 60`, `getStatus <= 30`, `getValue <= 30`, `getChildOutcome === 0`, peak concurrent `getStatus <= 8` |
| Other single-child tools do not scan siblings or call `getStatus` | 100 idle children, parallel `message_agent`, `complete_agent`, `cancel_agent`, `regenerate_agent` | Fails: scans all 100 children per call | Passes: `listSessionsCalls === 0`, `listChildSessionsCalls === 0`, `getStatus === 0`, `getSession <= 4` |
| Missing, foreign, system, and workflow-test-bench paths preserve errors without per-child `getStatus` | Direct, system, test-bench, and foreign child rows | Fails: calls `listSessions` and per-child `getStatus` | Passes: exact error strings, test-bench excluded from `Known agents`, `listSessionsCalls === 0`, `getStatus === 0`, `getChildOutcome === 0` |
| Parallel `check_agents` shares one in-flight parent-scoped load with bounded concurrency | 60 children, 200 other sessions, 5 parallel `check_agents` calls | Fails: 5 full `listSessions` scans, 300 `getStatus`, peak concurrency 60 | Passes: `listChildSessionsCalls === 1`, `listSessionsCalls === 0`, `listChildOutcomesCalls === 0`, `getChildOutcome === 60`, `getStatus === 60`, peak concurrency `<= 8` |
| Terminal child outcome written between `listChildSessions` and `getStatus` is not lost | Outcome added right before a child's `getStatus` returns `Completed` | — | Passes: both `check_agents` and `listChildSessionsV2` report the child's terminal outcome summary and verdict |
| Sequential `check_agents` calls do not reuse a settled in-flight load | 2 sequential `check_agents` calls after a child is added | Fails: `listChildSessionsCalls` is 0 | Passes: second call runs a fresh load and includes the new child (`listChildSessionsCalls === 2`) |
| `wait_for_agents` with explicit IDs resolves every ID from one load | 100 children, `resolveWaitForAgents` with 10 explicit IDs plus missing and system error checks | Fails: 16 full `listSessions` scans | Passes: `listSessionsCalls === 0`, `listChildSessionsCalls === 3`, `getStatus === 0`, `getChildOutcome === 0` |
| `listChildSessionsV2` activity uses parent-scoped query and bounded concurrency | 40 children, 100 other sessions, `listChildSessionsV2` activity | Fails: calls `listSessions`, peak concurrency 40 | Passes: `listSessionsCalls === 0`, `listChildSessionsCalls === 1`, `listChildOutcomesCalls === 0`, `getChildOutcome === 40`, `getStatus === 40`, peak concurrency `<= 8`, preserves `resultSource` |

### 2. `packages/sdk/test/local/cms-list-child-sessions.test.js` (real disposable PG16)

| Case | Setup | Assertion |
|---|---|---|
| Returns only non-deleted direct children of one parent, newest first, matching `getSession` parity | Parent A (2 live children with `childA1` updated later, 1 soft-deleted child, 1 grandchild), parent B (1 child), 10 unrelated roots | Exact order `[childA1, childA2]`; excludes deleted, grandchild, and unrelated rows. Every status and routing field on `rowA1` matches `getSession(childA1)`, including `groupId: null`. |
| Scales across 200 unrelated sessions with valid `idx_<schema>_sessions_parent` index | Seed 200 unrelated root sessions and 2 direct children under one parent | Returns only the 2 target children and confirms `idx_<schema>_sessions_parent` exists and `indisvalid = true` in `pg_index` |

## Existing Targeted Suites (Unchanged)

| Test file or suite | Why it covers this change |
|---|---|
| `npm run test:unit --workspace=pilotswarm-sdk` | Runs all SDK unit tests including API surface contracts, migration shapes, and prompt/skill budgets. |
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
# 1. Build, lint, privacy, annotations, and full SDK unit suite
npm run build && npm run lint && node scripts/check-repository-privacy.mjs
python3 docs/formal/session-consistency/check-annotations.py
npm run test:unit --workspace=pilotswarm-sdk

# 2. Fake-storage regression and existing mock suites (no DB needed)
cd packages/sdk
GITHUB_TOKEN=placeholder node ../../node_modules/vitest/vitest.mjs run \
  test/local/child-lookup-cost.test.js \
  test/local/inline-control-tools.test.js \
  test/local/child-cleanup.test.js \
  test/local/child-lifecycle-parent-view.test.js \
  test/local/retry-exhaustion-state.test.js \
  test/local/parent-child-handoff.test.js

# 3. Real PG16 targeted suites (against disposable /workspace/pg/pilotswarm-issue-533)
DATABASE_URL="postgresql://postgres@127.0.0.1:55633/pilotswarm_test" \
GITHUB_TOKEN=placeholder \
  node ../../node_modules/vitest/vitest.mjs run \
  test/local/cms-list-child-sessions.test.js \
  test/local/spawn-agent-child-budget.test.js \
  test/local/workflow-session-row.test.js
```
