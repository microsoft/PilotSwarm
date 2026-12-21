# Implementation Report: Issue #338 — Align Decision Facts with Shown Visit

**Status:** Implemented and Approved  
**Issue:** [microsoft/PilotSwarm#338](https://github.com/microsoft/PilotSwarm/issues/338)  
**Branch:** `waldemort/issue-338-workflow-node-panel-decision-facts-show`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## What Changed and Why

`WorkflowNodeSummary` previously rendered all Decision facts and the Decision warning from `summary.decision`, which used the node's latest execution (`current`). Meanwhile, `WorkflowVisitSection` rendered `Visit N of M` and its Decision result from `visit` returned by `workflowNodeDetailsVisit`. When a live visit selection or tied-timestamp replay pin pointed to an earlier visit, the panel mixed two visits. It showed latest-visit outcomes, confidence, probabilities, scores, latencies, and warnings above an earlier visit's output.

The fix computes `visitDecision` from `visit` inside `WorkflowNodeSummary` whenever `visit` differs from `current`, and reuses `summary.decision` when they match. All twelve Decision UI outputs now read `visitDecision`, matching how `visitReceive` already tracks the shown visit. Node-level `Now`, `Visits`, and the separated prior-result block still read `summary` from `current`.

| File | Change |
|---|---|
| `packages/app/ui/react/src/workflow-panels.js` | Added `visitDecision` in `WorkflowNodeSummary` and switched all Decision facts and `decision-warning` to read it. |
| `packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs` | Added 4 regression tests covering live choice selection, pending latest visit, score loops, and tied-timestamp replay pinning. |
| `docs/botdocs/issue-338/{design-spec,impl-spec,test-spec,implementation-report}.md` | Added the four issue documents. |

## Deviations from the Specs

Product code and test scope match `design-spec.md`, `impl-spec.md`, and `test-spec.md`. The issue text assumed time travel was never affected. The design spec and fourth regression test also cover tied-timestamp replay pinning where `frame.nodeExecutionId` differs from `node.current`.

## Tests Run

All test commands ran on the merged branch head with Node 24.22.1 and ambient `PG*` and `AZURE_*` variables unset.

| Phase | Command | Result |
|---|---|---|
| TDD Red (before product edit) | `node --test --test-reporter=tap packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs` | 0 passed, 4 failed (all 4 failed for the expected visit mismatch) |
| Targeted Green (new test) | `node --test --test-reporter=tap packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs` | 4 passed, 0 failed |
| Targeted Green (full targeted set) | `node --test --test-reporter=tap packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs packages/app/ui/core/test/workflow-decision-ui.test.mjs packages/app/ui/core/test/workflow-decision-definition.test.mjs packages/app/ui/core/test/workflow-visit-io.test.mjs packages/app/ui/core/test/workflow-replay-node-details.test.mjs packages/app/ui/core/test/workflow-receive-multi-ui.test.mjs packages/app/ui/core/test/workflow-simplified-node-summary.test.mjs packages/app/ui/core/test/workflow-simplified-node-item-result.test.mjs` | 56 passed, 0 failed |
| Repository privacy check | `node scripts/check-repository-privacy.mjs` | Passed (0 findings) |
| Portal bundle build | `npm run build:web --workspace=pilotswarm` | Passed (built cleanly) |

## Review Rounds

| Round | Verdict | Findings and Disposition |
|---|---|---|
| Round 1 | Approved (0 blockers, 5 minor) | Independent reviewer verified all 4 new tests fail on base and pass with the fix, and confirmed 0 regressions across 2,112 UI tests. Five minor optional notes were recorded without blocking approval. (1) Call `workflowDecisionSummary(selected, visit ?? current)` directly instead of `workflowNodeSummary(...).decision`. (2) Note in `WorkflowNodeSummary` JSDoc which facts follow `visit`. (3) Fix minor line-number drift in `design-spec.md` and `impl-spec.md` Source References. (4) Update `Proposed` and `Planned` status banners on pre-implementation specs. (5) Note explicitly that tied-timestamp replay goes beyond the issue text. Product code stayed verbatim as approved; optional polish is tracked under Follow-ups. |

## Compatibility

No existing test file, assertion, fixture, snapshot, or test helper was edited or deleted. No exported symbol, React prop, DOM `data-fact` attribute, `data-field` attribute, SDK contract, Web API route, MCP tool, stored schema, or orchestration version changed. `CHANGELOG.md` was not edited.

Commands used to verify compatibility against `origin/main`:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/app/ui/core/test packages/sdk/test packages/app/web/test packages/app/mcp/test
git diff origin/main...HEAD -- packages/app/ui/core/test
```

The test-folder diff contains only the newly added file `packages/app/ui/core/test/workflow-decision-visit-facts.test.mjs`.

## Changelog entry

- Fixed `WorkflowNodeSummary` so Decision facts and `decision-warning` reflect the shown visit instead of always reading the latest execution (`#338`).

## Follow-ups

- Optional cleanup: call `workflowDecisionSummary(selected, visit ?? current)` directly in `WorkflowNodeSummary`. Document in its JSDoc that Decision and Receive facts follow the shown visit while `Now` and `Visits` remain node-level.
