# Test Spec: Issue #466 and Part of #402

> **Base:** `microsoft/PilotSwarm@bb54dcfc2` (`origin/main`)  
> **Environment:** Builder pod `pse-devws7` (`/workspace/tasks/pilotswarm-issue-466`, Node `v24.22.1`, `PG*` and `AZURE_*` unset)

This plan names the exact targeted tests and formal verification runs required for this change. No full-suite, all-providers, or browser E2E runs are used.

## 1. New regression tests (RED before fix, GREEN after fix)

| Test file | Cases added | Why each fails before the fix |
|---|---|---|
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | 1. Thrown `runTurn` across 3 attempts sets `blockedError`, parks in `customStatus.status = "error"` (not `"idle"`), writes `latestResponse` (`type: "error"`), and records one durable `session.error` with `clientMessageIds`. | `1.0.87` omits `blockedError`, `writeLatestResponse`, and `recordSessionEvent`, so park publishes `"idle"` and 0 `session.error` events exist. |
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | 2. Returned empty-response error (`Execution failed: No response was returned...`) across 3 attempts records one durable `session.error` carrying `clientMessageIds` and parks in `"error"`. | Same omission in `1.0.87` `handleGenericRetry`. |
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | 3. Spawned child notifies parent with `[CHILD_UPDATE ... type=failed ... verdict=failed state=failed]` on both initial exhaustion and follow-up `message_agent` exhaustion; parent `parseChildUpdate` + `applyChildUpdate` + `decide` marks child `failed` and wakes a `material_change` parent. | `1.0.87` sends zero parent messages on exhaustion. |
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | 4. Later successful turn (both newly dequeued and already queued in FIFO) clears `blockedError` and parks back in `"idle"`. | Without clearing `blockedError` on non-error turn completion, a pre-queued succeeding prompt re-parks in `"error"`. |
| `packages/sdk/test/local/retry-exhaustion-state.test.js` | 5. `PilotSwarmClient._getSessionInfo` leaves `cmsRow.state === "error"` untouched with `lastError` intact when `customStatus.status === "error"`, and still recovers stale `error` rows when `customStatus.status === "idle"`. | `client.ts` inline recovery branch currently rewrites `cmsRow` to `{ state: "running", lastError: null }`. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs` | Freeze pins for `orchestration_1_0_87/` (file list, SHA-256 hashes, imports, proxy contract, registry) plus replay divergence test (`1.0.87` vs `1.0.88` exhaustion). | Fails before `orchestration_1_0_87/` and `1.0.88` exist. |
| `packages/app/ui/core/test/session-warning-stability.test.mjs` (appended) | 1. Exhaustion `session.error` renders one Warning card live (reconciled with `status: "error"`), survives reload, and survives a later successful turn. Bare attempt diagnostics stay Activity-only. 2. Control: quiet system turns (`session.empty_answer`, no `session.error`) stay quiet live and after reload. | Verifies `ui/core` end-to-end rendering of the exact `1.0.88` exhaustion event payload (the SDK emission is RED before the fix; `ui/core` already renders non-activity-only `session.error` events). |

## 2. Existing test files covering touched code

| Suite | Exact command | Covers |
|---|---|---|
| Build & privacy | `source /workspace/env.sh && npm run build && node scripts/check-repository-privacy.mjs` | TypeScript build (`packages/sdk`, `packages/app`) and public-repo privacy check. |
| SDK freeze & registry unit tests | `source /workspace/env.sh && node --test packages/sdk/test/unit/orchestration-freeze-1-0-82.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-84.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-85.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-86.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-intake-1-0-83.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs packages/sdk/test/unit/orchestration-retired-versions.test.mjs packages/sdk/test/unit/workflow-intake-activities.test.mjs packages/sdk/test/unit/workflow-milestone-worker.test.mjs` | Frozen copies, registry ordering, retired sentinels, intake routing, and `1.0.88` latest pin. |
| SDK targeted Vitest suites | `source /workspace/env.sh && npm exec --workspace=pilotswarm-sdk -- vitest run test/local/retry-exhaustion-state.test.js test/local/orchestration-retry-exhaustion.test.js test/local/workflow-agent-turn-failure-orchestration.test.js test/local/failed-runtime-status.test.js test/local/child-lifecycle-parent-view.test.js test/local/child-cleanup.test.js test/local/orchestration-workspace-compat.test.js` | New exhaustion regressions, existing retry exhaustion, workflow turn failure, client status recovery, child lifecycle, and workspace compat. |
| UI core warning tests | `source /workspace/env.sh && node --test packages/app/ui/core/test/session-warning-stability.test.mjs` | Existing warning stability plus new #402 exhaustion reload, later-success, and quiet system-turn cases. |

## 3. Formal verification (TLA+ / TLC)

| Check | Exact command | Expected result |
|---|---|---|
| Packet integrity | `cd docs/formal/session-orchestration && ./check-packet.sh` | `OK: <N> cases; SHA256SUMS OK` |
| SANY & TLC on all `OwnedRetry` cases | `cd docs/formal/session-orchestration && TLA_TOOLS=/workspace/toolchains/tla-tools JAVA=/workspace/toolchains/jdk/bin/java ...` (exact single-module `OwnedRetry` runner invoking SANY + TLC on every `OwnedRetry` row in `cases.tsv`) | All positive `OwnedRetry` cases exit `0` (`PASS`). Expected comparison, fault, and witness cases emit exit `12` or `13`. Zero timeouts (`124`) or setup errors. |
