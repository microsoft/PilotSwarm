# Test Specification: Issue #335

- **Status:** Ready for execution
- **Base commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Scope Note

This is a docs-only issue with no product code fix. The workflow rule that every new test must fail before a product fix does not strictly apply to docs-only changes. Even so, we append one targeted doc-contract test case in `packages/sdk/test/unit/workflow-decision-docs.test.mjs` that fails against `origin/main` before the documentation edits and passes after them.

## Targeted Test Matrix

| Kind | File | Exact Command | Purpose |
|---|---|---|---|
| New + existing doc tests | `packages/sdk/test/unit/workflow-decision-docs.test.mjs` | `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` | Verifies the 3 existing Decision doc tests stay green and the new 4th test checks the updated proposal and user guide wording. |
| Privacy scan | Repository-wide | `node scripts/check-repository-privacy.mjs` | Ensures no internal hostnames, credentials, or private references entered any modified or added Markdown file. |
| Spec style lint | `docs/botdocs/issue-335/*.md` | `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-335/*.md` | Verifies all specification files pass the Blackfinger style gate with 0 findings. |

## Expected RED -> GREEN Sequence

1. **Before doc edits (RED):** After appending the 4th test to `packages/sdk/test/unit/workflow-decision-docs.test.mjs`, running `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` must report `3 pass, 1 fail`, failing on the unqualified `"A test run needs no provider credential"` assertion in `docs/proposals/workflow-decision-node.md`.
2. **After doc edits (GREEN):** Re-running `node --test packages/sdk/test/unit/workflow-decision-docs.test.mjs` must report `4 pass, 0 fail`.
3. **Privacy check:** `node scripts/check-repository-privacy.mjs` must exit `0` with `0 finding(s)`.

## Existing Test Coverage Not Touched

Because no runtime code in `packages/sdk/src/` changes, the existing runtime admission tests below remain unmodified and continue to define the documented behavior:

| Test File | Documented Behavior Covered |
|---|---|
| `packages/sdk/test/unit/workflow-agent-models.test.mjs` | `workflowTestAgentModels` refuses mocked Decision tests when `no_cluster_decision_default` is returned. |
| `packages/sdk/test/local/workflow-definition-test.test.js` | `workflow_definition` `test` refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE` when the Cluster Decision Default is unset, and runs fixture tests with zero provider calls when configured. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | Save invalidation, fresh Start/test capability checks, and replay preservation. |
