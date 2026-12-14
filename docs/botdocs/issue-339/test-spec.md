# Test Spec: Reject Incoherent Decision Probability Distributions (Issue #339)

Status: Proposed · Base: `microsoft/PilotSwarm@f7e250c36` · Issue: `#339`

This document specifies the exact targeted test commands, new regression tests, and existing test suites covering issue `#339`.
All commands run inside `/workspace/tasks/pilotswarm-issue-339` on `pse-devws6` after sourcing `/workspace/env.sh`.

## Environment Prerequisites

Run every command after sourcing `/workspace/env.sh`, which puts Node `24.22.1` first on `PATH` and unsets `PG*` and `AZURE_*` variables.
Build `pilotswarm-sdk` before running SDK unit tests because they dynamically import `packages/sdk/dist/decision-provider.js`.

```bash
source /workspace/env.sh
cd /workspace/tasks/pilotswarm-issue-339
npm run build --workspace=pilotswarm-sdk
```

## New Tests

### 1. Coherence Regression Tests (RED Before Fix, GREEN After Fix)

Appended to `packages/sdk/test/unit/workflow-decision-provider.test.mjs`:

| Test Case | Input Summary | Before Fix | After Fix |
|---|---|---|---|
| `choice` all-ones sum `3` | `{ engineering: 1, billing: 1, support: 1 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `choice` all-zeros sum `0` | `{ engineering: 0, billing: 0, support: 0 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `choice` sum below tolerance | `{ engineering: 0.4, billing: 0.3, support: 0.28 }` (sum `0.98`) | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `choice` sum above tolerance | `{ engineering: 0.4, billing: 0.3, support: 0.32 }` (sum `1.02`) | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `score` all-ones sum `4` | `{ 0: 1, 1: 1, 2: 1, 3: 1 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `score` all-zeros sum `0` | `{ 0: 0, 1: 0, 2: 0, 3: 0 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `score` sum below tolerance | `{ 0: 0.1, 1: 0.2, 2: 0.3, 3: 0.2 }` (sum `0.8`) | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `score` sum above tolerance | `{ 0: 0.2, 1: 0.3, 2: 0.3, 3: 0.3 }` (sum `1.1`) | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` reversed pair | `noul: 0.9`, `{ true: 0.1, false: 0.9 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` slightly drifted `true` | `noul: 0.83`, `{ true: 0.85, false: 0.15 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` both `0.9` (sum `1.8`) | `noul: 0.9`, `{ true: 0.9, false: 0.9 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` `false` zero (sum `0.9`) | `noul: 0.9`, `{ true: 0.9, false: 0 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` all zeros (sum `0`) | `noul: 0.5`, `{ true: 0, false: 0 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| `noul` drifted `false` | `noul: 0.9`, `{ true: 0.909, false: 0.082 }` | Resolves (FAILS test) | Rejects `invalid_output`, 1 call |
| Incoherent answer keeps usage | `noul: 0.9`, `{ true: 0.1, false: 0.9 }` with valid `usage` and secret field | Resolves (FAILS test) | Rejects `invalid_output`, preserves `usage`, hides secret |
| Rounded distributions within `0.01` | `choice` sum `0.995` and `1.005`; `score` sum `1.004`; `noul: 0.834` with `{ true: 0.83, false: 0.17 }` | Resolves | Resolves unchanged |

### 2. Display-Contract Pinning Test (Existing Portal Behavior)

Appended to `packages/app/ui/core/test/workflow-decision-ui.test.mjs`:

- Verifies `workflowDecisionPercentage(1 - 0.83)` returns `"17%"` and `workflowDecisionPercentage(1 - 0.98)` returns `"2%"`.
- Verifies `workflowDecisionSummary` formats `{ questionType: "noul", probability: 0.83, probabilities: { yes: 0.83, no: 1 - 0.83 } }` with `"yes 83% · no 17%"` and no `"0.170000"` tail.
- This test pins already-implemented display formatting (issue `#339` nit 1) and passes both before and after the SDK fix.

## Targeted Test Commands

Run these exact commands after building `pilotswarm-sdk`:

```bash
# 1. Typecheck and build SDK
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk

# 2. Targeted SDK unit suites covering decision-provider and its consumers
node --test \
  packages/sdk/test/unit/workflow-decision-provider.test.mjs \
  packages/sdk/test/unit/decide-tool.test.mjs \
  packages/sdk/test/unit/workflow-decision-runtime.test.mjs \
  packages/sdk/test/unit/workflow-decision-docs.test.mjs \
  packages/sdk/test/unit/workflow-definition-test-gaps.test.mjs

# 3. Targeted UI unit suite covering Portal probability display
node --test packages/app/ui/core/test/workflow-decision-ui.test.mjs

# 4. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Existing Coverage Map

| Existing Test File | Touched Surface Covered |
|---|---|
| `packages/sdk/test/unit/workflow-decision-provider.test.mjs` | `normalizeDecisionResponse`, `createDecisionProvider`, `applyDecisionPolicy`, Foundry and TypeSafe adapters. |
| `packages/sdk/test/unit/decide-tool.test.mjs` | Agent `decide` tool normalization, recorded live fixtures (`choice.json`, `noul.json`, `score.json`), and error mapping. |
| `packages/sdk/test/unit/workflow-decision-runtime.test.mjs` | Workflow Decision node execution and policy application over normalized responses. |
| `packages/sdk/test/unit/workflow-decision-docs.test.mjs` | Contract checks on decision docs and test naming invariants. |
| `packages/sdk/test/unit/workflow-definition-test-gaps.test.mjs` | Workflow draft test-mode normalization via `normalizeDecisionResponse`. |
| `packages/app/ui/core/test/workflow-decision-ui.test.mjs` | `workflowDecisionPercentage`, `workflowDecisionOutputSummary`, and `workflowDecisionSummary` rendering. |
