# Implementation Spec: Reject Incoherent Decision Probability Distributions (Issue #339)

Status: Proposed · Base: `microsoft/PilotSwarm@f7e250c36` · Issue: `#339`

This plan lists the exact files, helpers, and ordered steps to implement probability-coherence validation for Decision responses.
Product changes stay inside `packages/sdk/src/decision-provider.ts` with additive tests in two existing test files.

## File Ownership

| File | Role | Change Type |
|---|---|---|
| `packages/sdk/src/decision-provider.ts` | Add `PROBABILITY_TOLERANCE`, `sumsToOne`, and coherence checks in `normalizeAnswer`. | Edit (about 15 lines) |
| `packages/sdk/test/unit/workflow-decision-provider.test.mjs` | Append incoherent distribution rejection tests, tolerance tests, and usage-preservation check. | Additive tests only |
| `packages/app/ui/core/test/workflow-decision-ui.test.mjs` | Append display-formatting test for `noul` complement `1 - 0.83`. | Additive test only |

No existing test assertions, fixtures, exports, migrations, or orchestration files are edited.

## Ordered Implementation Steps

### Step 1: Add Failing Regression Tests (RED)

1. Open `packages/sdk/test/unit/workflow-decision-provider.test.mjs` and append new `test(...)` blocks at the end of the file.
2. Add a rejection test verifying `invalid_output` after one call (no retry) for incoherent distributions:
   - `choice` summing above `1`: `{ engineering: 1, billing: 1, support: 1 }` and `{ engineering: 0.4, billing: 0.3, support: 0.32 }`.
   - `choice` summing below `1`: `{ engineering: 0, billing: 0, support: 0 }` and `{ engineering: 0.4, billing: 0.3, support: 0.28 }`.
   - `score` summing above `1`: `{ 0: 1, 1: 1, 2: 1, 3: 1 }` and `{ 0: 0.2, 1: 0.3, 2: 0.3, 3: 0.3 }`.
   - `score` summing below `1`: `{ 0: 0, 1: 0, 2: 0, 3: 0 }` and `{ 0: 0.1, 1: 0.2, 2: 0.3, 3: 0.2 }`.
   - `noul` contradicting `probabilities.true`: `{ noul: 0.9, probabilities: { true: 0.1, false: 0.9 } }` and `{ noul: 0.83, probabilities: { true: 0.85, false: 0.15 } }`.
   - `noul` pair not summing to `1`: `{ noul: 0.9, probabilities: { true: 0.9, false: 0.9 } }`, `{ noul: 0.9, probabilities: { true: 0.9, false: 0 } }`, and `{ noul: 0.5, probabilities: { true: 0, false: 0 } }`.
   - `noul` pair where `false` drifts beyond tolerance from `1 - noul`: `{ noul: 0.9, probabilities: { true: 0.909, false: 0.082 } }`.
3. Add a test confirming incoherent responses still retain independently valid `usage` and leak no body bytes.
4. Add a test confirming slightly rounded distributions within `0.01` tolerance still pass for `choice`, `noul`, and `score`.
5. Run `node --test packages/sdk/test/unit/workflow-decision-provider.test.mjs` and confirm the new rejection tests fail before the fix.

### Step 2: Add Portal Display-Formatting Test

1. Open `packages/app/ui/core/test/workflow-decision-ui.test.mjs` and append one `test(...)` block at the end of the file.
2. Verify `workflowDecisionPercentage(1 - 0.83)` returns `"17%"` and `workflowDecisionPercentage(1 - 0.98)` returns `"2%"`.
3. Verify `workflowDecisionSummary` renders a derived `noul` output (`probability: 0.83`, `no: 1 - 0.83`) with `yes 83% · no 17%` and no floating-point tail.

### Step 3: Implement Coherence Validation in `decision-provider.ts` (GREEN)

1. In `packages/sdk/src/decision-provider.ts`, add constant `PROBABILITY_TOLERANCE = 0.01` beside `normalizeAnswer` helpers.
2. Add helper `sumsToOne(values: readonly number[]): boolean`:

```ts
const PROBABILITY_TOLERANCE = 0.01;

function sumsToOne(values: readonly number[]): boolean {
    let sum = 0;
    for (const value of values) sum += value;
    return Math.abs(sum - 1) <= PROBABILITY_TOLERANCE;
}
```

3. Update the three branches of `normalizeAnswer`:

```ts
// choice branch (after exactProbabilities check):
if (!sumsToOne(values)) throw invalid("choice probabilities must sum to 1.");

// noul branch (when answer.probabilities !== undefined, after exactProbabilities check):
if (!sumsToOne(values)) throw invalid("noul probabilities must sum to 1.");
if (!(Math.abs(values[0] - probability) <= PROBABILITY_TOLERANCE)
    || !(Math.abs(values[1] - (1 - probability)) <= PROBABILITY_TOLERANCE)) {
    throw invalid("noul probabilities must agree with noul.");
}

// score branch (after exactProbabilities check):
if (!sumsToOne(values)) throw invalid("score probabilities must sum to 1.");
```

4. Keep `no: 1 - probability` unchanged when `answer.probabilities === undefined`.
5. Do not change `applyDecisionPolicy`, error codes, or exported symbols.

### Step 4: Build and Verify

1. Build `pilotswarm-sdk` (`npm run build --workspace=pilotswarm-sdk`) so `packages/sdk/dist/decision-provider.js` reflects the TypeScript change.
2. Run typecheck (`npm run lint --workspace=pilotswarm-sdk`) and repository privacy check (`node scripts/check-repository-privacy.mjs`).
3. Run all targeted test commands listed in `test-spec.md`.
4. Inspect `git diff origin/main...HEAD` to verify no existing test lines were edited or removed.

## Source References

| Symbol | Location | Commit |
|---|---|---|
| `normalizeAnswer` | `packages/sdk/src/decision-provider.ts:580-617` | `f7e250c36` |
| `exactProbabilities` | `packages/sdk/src/decision-provider.ts:620-629` | `f7e250c36` |
| `workflowDecisionPercentage` | `packages/app/ui/core/src/workflow-decision.js:217-220` | `f7e250c36` |
| `workflowDecisionSummary` | `packages/app/ui/core/src/workflow-decision.js:304-367` | `f7e250c36` |
