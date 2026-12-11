# Implementation Spec: Issue #338 — Align Decision Facts with Shown Visit

**Status:** Planned  
**Issue:** [microsoft/PilotSwarm#338](https://github.com/microsoft/PilotSwarm/issues/338)  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

This plan changes one function (`WorkflowNodeSummary`) in one product file and adds one new UI test file. No core reducer, SDK, schema, or existing test file changes.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs` | Create | Add failing regression tests before changing product code. |
| `packages/app/ui/react/src/workflow-panels.js` | Edit | Compute `visitDecision` from `visit` and bind Decision facts and warning to it. |

## Ordered Implementation Steps

1. Create the regression test file `packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs` covering live visit selection and replay pinning.
2. Run the new test file before editing product code and confirm the new tests fail for the expected mismatch.
3. In `WorkflowNodeSummary`, compute `visitDecision` immediately after `visitReceive`.
4. Update the Decision fact rows and the `decision-warning` paragraph in `WorkflowNodeSummary` to read `visitDecision`.
5. Run the new test file and all targeted existing UI test files until every test passes.
6. Run `node scripts/check-repository-privacy.mjs` to confirm no private strings exist.

## Exact Product Code Change

In `WorkflowNodeSummary`, compute `visitDecision` right after `visitReceive`:

```js
const visitDecision = summary.decision
    ? (visit && visit !== current ? workflowNodeSummary(selected, { execution: visit }).decision : summary.decision)
    : null;
```

Update the Decision facts block and warning line to read `visitDecision`:

| Rendered Fact / Element | Attribute | Field Read |
|---|---|---|
| Type | `data-fact="decision-type"` | `visitDecision` |
| Model | `data-fact="decision-model"` | `visitDecision?.model` |
| Question | `data-fact="decision-question"` | `visitDecision?.questionType` |
| Threshold | `data-fact="decision-threshold"` | `visitDecision?.threshold` |
| Outcome | `data-fact="decision-outcome"` | `visitDecision.outcome` |
| Uncertain | `data-fact="decision-uncertain"` | `visitDecision?.uncertain` |
| Confidence | `data-fact="decision-confidence"` | `visitDecision?.confidence` |
| Probabilities | `data-fact="decision-probabilities"` | `visitDecision?.probabilities` |
| Score | `data-fact="decision-score"` | `visitDecision?.score` |
| Levels | `data-fact="decision-levels"` | `visitDecision?.levels` |
| Latency | `data-fact="decision-latency"` | `visitDecision?.latency` |
| Warning paragraph | `data-field="decision-warning"` | `visitDecision?.warning` |

## Source References

| Function | File | Lines |
|---|---|---|
| `WorkflowNodeSummary` | `packages/app/ui/react/src/workflow-panels.js` | `571-633` |
| `workflowNodeSummary` | `packages/app/ui/core/src/workflow-node-summary.js` | `261-294` |
