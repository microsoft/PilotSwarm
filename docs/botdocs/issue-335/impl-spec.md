# Implementation Specification: Issue #335

- **Status:** Ready for implementation (docs-only change + additive doc-contract unit test)
- **Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Overview

This change edits two documentation files and appends one unit test case. No TypeScript source, compiled output, database migration, skill prompt, or existing test assertion changes.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `docs/proposals/workflow-decision-node.md` | Edit | Clarify admission vs. execution credential requirements in Review result (line 15), Model binding rule 1 (line 212), and Test mode (lines 445-449). |
| `docs/user-guide/workflows.md` | Edit | Clarify in the Decision model contract (lines 635-642) that save and fresh test admission require the Cluster Decision Default. Note that execution uses fixtures with no provider call. |
| `packages/sdk/test/unit/workflow-decision-docs.test.mjs` | Append | Add one new `test(...)` block checking the updated proposal and user guide wording. |

## Ordered Steps

### Step 1 — Add the Failing Doc-Contract Test

Append one test case to the end of `packages/sdk/test/unit/workflow-decision-docs.test.mjs`. Do not alter any existing test or helper.

The new test checks:

1. `docs/proposals/workflow-decision-node.md` no longer contains the unqualified sentence `"A test run needs no provider credential"`.
2. `docs/proposals/workflow-decision-node.md` pairs `no live provider call` with cluster-level `Cluster Decision Default` admission in both the review summary and `## Test mode`.
3. `docs/user-guide/workflows.md` states that save and fresh test admission require a Cluster Decision Default (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`). It also states that test execution makes no live provider call, call-time credential lookup, or usage charge.

```sh
node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs
```

Confirm the new test fails while the 3 existing tests pass.

### Step 2 — Update `docs/proposals/workflow-decision-node.md`

Make three targeted edits while preserving all existing anchors checked by `workflow-decision-docs.test.mjs`:

| Section | Change |
|---|---|
| **Review result** | Replace `"A test run needs no provider credential: the fixture or parent supplies the answer."` State that test execution makes no live provider call, credential use, or budget charge. Add that save and fresh test admission still require an eligible, shared, credentialed Cluster Decision Default (`WORKFLOW_DECISION_MODEL_UNAVAILABLE` otherwise). |
| **Model binding rule 1** | Add fresh test admission alongside fresh Start (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`). Note that replays of already-admitted starts or tests keep their admitted model map. |
| **Test mode** | Separate **Cluster admission** (`workflowTestAgentModels`, `workflow_definition` `test`, `update_workflow` `test`, `WORKFLOW_DECISION_MODEL_UNAVAILABLE`, and replays) from **Test execution** (no provider call, call-time credential lookup, pinned incarnation, or ledger charge). |

### Step 3 — Update `docs/user-guide/workflows.md`

In the Decision model contract paragraph, add two sentences right after `"With no override, the default is pinned into the run."`:

- Save and fresh test admission (`workflow_definition` `test` or `update_workflow` `test`) require an eligible, shared, credentialed Cluster Decision Default. Without one, save flags the revision invalid and fresh test admission refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`.
- During test execution, Decision states are intercepted and answered by fixtures or `test_respond`. No live provider call, call-time credential lookup, or provider usage charge occurs.

Preserve all existing references (`startSessionWorkflowDefinition`, `decisionModels`, `` `start` ``, `` `decision_models` ``) checked by `workflow-decision-docs.test.mjs`.

### Step 4 — Verify and Commit

1. Run `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` and confirm all 4 tests pass.
2. Run `node scripts/check-repository-privacy.mjs` and confirm 0 findings.
3. Run `git diff origin/main...HEAD -- packages/sdk/test/` to verify only the appended test block was added and zero existing tests were modified.
4. Commit with the bot git identity (`waldemort-auto[bot]`) and Co-authored-by trailer.
