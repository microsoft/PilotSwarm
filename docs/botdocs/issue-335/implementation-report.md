# Implementation Report: Issue #335

- **Issue:** `microsoft/PilotSwarm#335` — Decision test runs need a credentialed Cluster Decision Default they never call (follow-up from PR #328 finding F16)
- **Branch:** `waldemort/issue-335-decision-test-runs-need-a-credentialed-c`
- **Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## What Changed and Why

The Workflow Decision proposal stated that a test run needs no provider credential. That claim holds during test execution, when fixtures or `test_respond` answer every Decision state, but not during save or fresh test admission. Both save (`workflowDecisionSaveDiagnostics`) and fresh test admission (`workflowTestAgentModels`) require an eligible, shared, credentialed Cluster Decision Default on the cluster. Existing unit and PostgreSQL tests pin that behavior, and the agent skills and support-desk README already describe it.

This change implements the documentation option from issue #335:

| File | Summary of Change |
|---|---|
| `docs/proposals/workflow-decision-node.md` | Clarified cluster-level admission vs. call-time test execution in Review result, Model binding rule 1, and `## Test mode`. Separated `DEFINITION_INVALID` (testing a revision saved without a default) from `WORKFLOW_DECISION_MODEL_UNAVAILABLE` (testing a revision saved before the default became unavailable). |
| `docs/user-guide/workflows.md` | Added the same save, test admission, and call-time execution distinction to the Decision model contract paragraph. |
| `packages/sdk/test/unit/workflow-decision-docs.test.mjs` | Appended one doc-contract test verifying the updated proposal and user guide wording. |
| `docs/botdocs/issue-335/*.md` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. |

## Deviations from the Specs

No runtime deviations. After Review Round 1, we applied four minor precision fixes on top of the initial implementation:

1. Clarified that a revision saved without a Cluster Decision Default is marked invalid (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`) and cannot be tested (`DEFINITION_INVALID`). Testing a revision saved earlier fails with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`.
2. Attributed save validation to `workflowDecisionSaveDiagnostics` and fresh test admission to `workflowTestAgentModels`.
3. Tightened the appended test regexes to bind the review summary to one paragraph (`[^\n]*`) and check both error codes and function names.
4. Corrected six base line-number anchors in `design-spec.md` and `impl-spec.md`.

## Tests Run

| Phase | Command | Result |
|---|---|---|
| Baseline (before edits) | `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` | 3 pass, 0 fail |
| RED (appended test before doc edits) | `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` | 3 pass, 1 fail (failed on `A test run needs no provider credential`) |
| GREEN (after initial doc edits) | `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` | 4 pass, 0 fail |
| Post-review polish + merged head | `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` | 4 pass, 0 fail |
| Spec style lint (all 4 docs) | `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-335/*.md` | 4/4 PASS (0 findings) |
| Repository privacy scan | `node scripts/check-repository-privacy.mjs` | PASS (0 findings) |

## Review Rounds

### Round 1 — Approved (4 minor findings)

| Severity | Area | Finding | Resolution |
|---|---|---|---|
| Minor | `docs/user-guide/workflows.md`, `docs/proposals/workflow-decision-node.md` | Imprecise refusal code when testing a revision saved without a default (`DEFINITION_INVALID` vs. `WORKFLOW_DECISION_MODEL_UNAVAILABLE`). | Fixed in both docs before publish. |
| Minor | `docs/proposals/workflow-decision-node.md` | Parenthetical attributed save to `workflowTestAgentModels` instead of `workflowDecisionSaveDiagnostics`. | Fixed before publish. |
| Minor | `packages/sdk/test/unit/workflow-decision-docs.test.mjs` | Review-summary regex used `[\s\S]*` across paragraphs instead of `[^\n]*`. | Tightened regex in the appended test before publish. |
| Minor | `docs/botdocs/issue-335/design-spec.md`, `impl-spec.md` | Six base `file:line` references drifted by a few lines at `f7e250c36`. | Updated all six line anchors before publish. |

## Compatibility

No existing test was edited or deleted, and no existing SDK, API, tool, CLI, MCP, configuration, event, or stored-state surface changed. `CHANGELOG.md` was not edited.

Verification commands run on the final merged branch:

```sh
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test/
```

The test-folder diff contains only the single appended `test(...)` block at the end of `packages/sdk/test/unit/workflow-decision-docs.test.mjs`, with zero deletions or modifications to existing tests.

## Changelog entry

- **Docs (Workflows):** Clarified Workflow Decision test admission vs. execution in `docs/proposals/workflow-decision-node.md` and `docs/user-guide/workflows.md` (#335). Saving and admitting fresh Decision tests require an eligible, shared, credentialed Cluster Decision Default (`WORKFLOW_DECISION_MODEL_UNAVAILABLE` / `DEFINITION_INVALID`). Test execution intercepts Decision states with fixtures or `test_respond` and makes no live provider call, credential lookup, or budget charge.

## Follow-ups

None. Allowing fixture-only Decision tests without a Cluster Decision Default would require an intentional design change. That change would update `workflowSaveCompilation`, `workflowTestAgentModels`, and the existing admission tests.
