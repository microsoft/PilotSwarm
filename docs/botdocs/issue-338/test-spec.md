# Test Spec: Issue #338 — Decision Facts Match Shown Visit

**Status:** Planned  
**Issue:** [microsoft/PilotSwarm#338](https://github.com/microsoft/PilotSwarm/issues/338)  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

Verification uses targeted Node UI tests run with ambient `PG*` and `AZURE_*` variables unset. New regression tests live in a new test file so no existing test file is edited. Every new `test(...)` case fails before the product fix and passes after it.

## New Regression Tests

File: `packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs`

| Test Case | Setup | Expected Failure Before Fix | Expected Pass After Fix |
|---|---|---|---|
| **Choice loop with live visit selection and non-matching fallbacks** | 3-visit Decision loop: Visit 1 (`engineering`, 92%, 210 ms, no warning), Visit 2 (`support`), Visit 3 (`billing`, 60%, 540 ms, 2-call warning). Render `RunNodePanel` with live `selectedExecution` set to Visit 1, plus `null`, wrong `runId`, wrong `stateId`, and missing `executionId`. | Decision facts show `billing`, `60%`, `540 ms`, and Visit 3 warning above `Visit 1 of 3`. | Visit 1 selection shows `engineering`, `92%`, Visit 1 probabilities, `210 ms`, and no warning; non-matching selections show Visit 3. |
| **Live selection of Visit 1 while Visit 3 is pending** | Visit 1 completed (`engineering`, 92%, 210 ms); Visit 3 pending. Render `RunNodePanel` with `selectedExecution` set to Visit 1. | Decision Outcome shows `Not run` and omits Visit 1 confidence, probabilities, and latency. | Decision Outcome shows `engineering`, `92%`, Visit 1 probabilities, and `210 ms`; node `Now` stays `Running`. |
| **Score loop with live visit selection** | 2-visit `score` Decision loop: Visit 1 (`score: 1.25`, `Minor 80% · Major 20%`, 180 ms), Visit 2 (`score: 2.37`, `Minor 10% · Major 90%`, 620 ms). Select Visit 1. | Decision Score shows `2.37`, Visit 2 levels, and `620 ms` above `Visit 1 of 2`. | Decision Score shows `1.25`, `Minor 80% · Major 20%`, and `180 ms`, matching `Visit 1 of 2`. |
| **Replay pinned visit on tied timestamp** | Two completed Decision visits share one timestamp. Replay frame pins Visit 1 (`nx-route_ticket-1`) while `node.current` is Visit 2. | Decision facts show Visit 2 while `WorkflowVisitSection` shows Visit 1. | Decision facts match the pinned Visit 1. |

## Existing Test Files Covering Touched Code

| Test File | What It Verifies |
|---|---|
| `packages/app/ui/core/test/workflow-decision-ui.test.mjs` | Decision capability, choice/noul/score summaries, latency, warnings, and truncation in `WorkflowNodeSummary`. |
| `packages/app/ui/core/test/workflow-decision-definition.test.mjs` | Definition-view rendering of Decision nodes in `WorkflowNodeSummary`. |
| `packages/app/ui/core/test/workflow-visit-io.test.mjs` | Live visit selection, pending visit result separation, and Decision replay moment hiding future results. |
| `packages/app/ui/core/test/workflow-replay-node-details.test.mjs` | Replay branch selection in `RunNodePanel`. |
| `packages/app/ui/core/test/workflow-receive-multi-ui.test.mjs` | `visitReceive` rendering in `WorkflowNodeSummary`. |
| `packages/app/ui/core/test/workflow-simplified-node-summary.test.mjs` | General `WorkflowNodeSummary` facts and formatting. |
| `packages/app/ui/core/test/workflow-simplified-node-item-result.test.mjs` | Parallel branch item results in `WorkflowNodeSummary`. |

## Exact Test Commands

Run from the repository root with ambient `PG*` and `AZURE_*` variables unset:

```bash
# 1. TDD red phase (before product edit — expect all 4 new tests to fail)
node --test --test-reporter=tap packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs

# 2. Targeted green phase (after product edit — expect 0 failures)
node --test --test-reporter=tap \
  packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs \
  packages/app/ui/core/test/workflow-decision-ui.test.mjs \
  packages/app/ui/core/test/workflow-decision-definition.test.mjs \
  packages/app/ui/core/test/workflow-visit-io.test.mjs \
  packages/app/ui/core/test/workflow-replay-node-details.test.mjs \
  packages/app/ui/core/test/workflow-receive-multi-ui.test.mjs \
  packages/app/ui/core/test/workflow-simplified-node-summary.test.mjs \
  packages/app/ui/core/test/workflow-simplified-node-item-result.test.mjs

# 3. Repository privacy check
node scripts/check-repository-privacy.mjs
```
