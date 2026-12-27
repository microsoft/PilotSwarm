# Issue #533 Implementation Report

- **Status:** Complete
- **Issue:** [microsoft/PilotSwarm#533](https://github.com/microsoft/PilotSwarm/issues/533)
- **Branch:** `waldemort/issue-533-in-turn-child-tools-read-every-child-of`
- **Base commit:** `a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce` (`origin/main`)
- **Owner:** @affandar

## What Changed and Why

In-turn child tools previously called `loadDirectChildSessions()`, which scanned every catalog session and ran unbounded parallel reads per child. Thirty parallel `delete_agent` calls on 358 children triggered 10,740 lookups at once, exhausting the worker orchestration pool and cancelling turns.

| File | Summary of changes |
|---|---|
| `packages/sdk/src/cms.ts` | Added optional `SessionCatalog.listChildSessions?(parentSessionId)` and implemented `PgSessionCatalog.listChildSessions(parentSessionId)` using the existing `idx_<schema>_sessions_parent` index from migration 0088 with `NULL::text AS group_id`. |
| `packages/sdk/src/session-proxy.ts` | Added 8-slot concurrency limiting, direct single-row `resolveManagedChild`, single-load `resolveWaitForAgents` for explicit IDs, and turn-local in-flight coalescing. Restored bounded per-child `row -> status -> outcome` loading for `loadDirectChildSessions` and `listChildSessions`. |
| `packages/sdk/test/local/child-lookup-cost.test.js` | Added 8 fake-storage tests covering 30 parallel `delete_agent` calls, single-child tools, error/test-bench/system paths, and coalesced `check_agents`. Also covers Workflow outcome-order preservation, sequential non-reuse, single-load `wait_for_agents`, and `listChildSessionsV2`. |
| `packages/sdk/test/local/cms-list-child-sessions.test.js` | Added 2 real PostgreSQL 16 tests covering newest-first order, 14-field parity with `getSession`, exclusion of deleted/grandchild/unrelated rows, 200-session isolation, and `idx_<schema>_sessions_parent` index validity. |

## Deviations from the Specs

Round 1 originally added an optional `cmsRow` prefetch on `PilotSwarmClient._getSessionInfo` and bulk `listChildOutcomes` reads. Round 1 review caught that reading rows and outcomes ahead of status reads could drop a Workflow child's terminal outcome. Bulk `listChildOutcomes` also read deleted children's retained outcomes and widened the `TurnConsistency.tla` `ClientReadRow` window. Round 2 reverted `packages/sdk/src/client.ts`, dropped `listChildOutcomes`, restored per-child `row -> status -> outcome` order inside the 8-slot limiter, and updated all three specs.

## Test Commands and Results

All tests ran on `pse-devws10` inside `/workspace/tasks/pilotswarm-issue-533` with ambient `PG*` and `AZURE_*` unset and a disposable PostgreSQL 16 instance (`max_connections = 2000`).

| Command | Scope | Result |
|---|---|---|
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | Build, `tsc --noEmit`, privacy check (3,467 files) | Passed (`0` errors, `0` findings) |
| `python3 docs/formal/session-consistency/check-annotations.py` | Formal annotation correspondence | Passed (`118` rows, `118` comments, `0` differences) |
| `npm run test:unit --workspace=pilotswarm-sdk` | Full SDK unit suite (86 suites) | Passed (`3,386` passed, `0` failed, `1` skipped) |
| `vitest run test/local/child-lookup-cost.test.js ...` (5 files) | New cost/order suite + existing mock suites | Passed (`5/5` files, `286/286` tests; 7 cost cases confirmed RED before fix) |
| `vitest run test/local/cms-list-child-sessions.test.js ...` (3 files, PG16) | New PG16 catalog suite + budget/workflow row suites | Passed (`3/3` files, `17/17` tests; new PG16 suite confirmed RED before fix) |
| `vitest run test/local/parent-child-handoff.test.js` | Real SDK parent-child handoff | Passed (`1/1` file, `124/124` tests) |
| `./scripts/run-tests.sh` (full local PostgreSQL 16 suite, F1) | Deploy scripts (`405/405`), MCP unit (`0` fail), SDK unit (`3,450/3,450`), `packages/app` (`2,561/2,561`). SDK Vitest: `491` pass, `2` fail, `9` skip (`5,101` pass, `3` fail). | 2 live-model files hit Foundry HTTP 429 rate limits under 6 parallel workers; both passed solo below |
| `./scripts/run-tests.sh workflow-notice-empty-answer-real-model` | Solo re-run on same head (`22629a818`) | Passed (`1/1` test, `Overall: PASS`) |
| `./scripts/run-tests.sh workflow-release-features-real-model` | Solo re-run on same head (`22629a818`) | Passed (`5/5` tests, `Overall: PASS`) |

## Review Rounds

| Round | Verdict | Summary of findings and resolution |
|---|---|---|
| Round 1 (`55ed4b72f`) | `changes_required` | 3 blockers: bulk read order, `client.ts` `ClientReadRow` TLA+ gate, incomplete `What This Adds`. 3 important: `listChildOutcomes` growth, PG test order/parity, SDK unit/F1 run. 3 minor: `group_id`, `impl-spec.md`, test name. All 9 fixed in `22629a818`. |
| Round 2 (`22629a818`) | `approved` | All 9 Round 1 findings verified fixed. 2 non-blocking minor notes: exclude the outcome-order guard from the "fails on main" sentence in `test-spec.md` (updated here), and run F1 at publish (completed above). |

## Compatibility

No existing test file or test helper was edited or deleted. No public SDK export, tool name, tool argument, tool result shape, error format, event payload, stored schema, or orchestration version changed.

Verification commands run on the final branch:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test
git diff origin/main...HEAD -- packages/sdk/src/client.ts
```

- `packages/sdk/test` shows only two added files (`child-lookup-cost.test.js` and `cms-list-child-sessions.test.js`).
- `packages/sdk/src/client.ts` has zero diff against `origin/main`.
- `CHANGELOG.md` was not edited.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (PG16) | Pass | `./scripts/run-tests.sh` on merged head `22629a818`: deploy-scripts `405/405`, MCP unit `0` fail, SDK unit `3,450/3,450`, `packages/app` `2,561/2,561`, SDK Vitest `491/502` files (`5,101` pass); the 2 Foundry HTTP 429 rate-limited live-model files both passed solo (`1/1` and `5/5`). |
| F2 — No existing test changed | Pass | `git diff --stat origin/main...HEAD` touches only 2 new test files; 0 lines modified in existing tests or helpers. |
| F3 — No workaround | Pass | Uses existing `idx_<schema>_sessions_parent` index from migration 0088 with no relaxed rules or workarounds. |
| F4 — Component formal model | Pass | `client.ts` untouched (`TurnConsistency.tla ClientReadRow` unchanged); `check-annotations.py` reports `118/118`, `0` differences; no formal model covers `resolveManagedChild` or `loadDirectChildSessions`. |
| F5 — Cross-family review | Pass | Independent cross-family review approved head `22629a818` in Round 2 (0 blockers). |
| F6 — What this adds | Pass | Exact table of every added method, constant, type, helper, option, and coalescing map in `design-spec.md` and the PR body. |
| F7 — No person email address | Pass | Verified `0` personal email addresses across commits, diff, and PR body; owner attributed as `@affandar`. |

## Changelog Entry

- **SDK (`pilotswarm-sdk`):** Resolve single-child in-turn tools (`delete_agent`, `cancel_agent`, `complete_agent`, `stop_agent_turn`, `message_agent`, `regenerate_agent`) with a direct `getSession` lookup instead of scanning all sessions and siblings. Query one parent's direct children via `PgSessionCatalog.listChildSessions` and resolve explicit `wait_for_agents` IDs in one load. Cap concurrent child reads at 8 and coalesce in-flight child loads across parallel tool calls (#533).

## Follow-Ups

- Issue `#208` remains open if a dedicated `cms_list_child_sessions` stored procedure migration is later desired alongside `PgSessionCatalog.listChildSessions`.
- Cross-session worker-wide read concurrency budgeting across many simultaneous parent turns remains out of scope for this localized fix.
