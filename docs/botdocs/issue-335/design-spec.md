# Design Specification: Issue #335 — Decision Test Admission vs. Execution Docs

- **Status:** Proposed (docs-only fix for `microsoft/PilotSwarm#335`, follow-up to PR #328 finding F16)
- **Repository:** `microsoft/PilotSwarm` at `origin/main` `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`
- **Branch:** `waldemort/issue-335-decision-test-runs-need-a-credentialed-c`

## Summary

The Workflow Decision proposal states that a test run needs no provider credential. That sentence is true during test execution, when fixtures answer every Decision state, but false during save and test admission. Both save and fresh test admission require an eligible, shared, credentialed Cluster Decision Default on the cluster. This change clarifies that boundary in the proposal and user guide without changing runtime admission behavior or breaking existing tests.

## Glossary

| Term | Meaning |
|---|---|
| **Cluster Decision Default** | The admin-configured shared `provider:model` tuple used as the cluster capability gate for Workflow Decision states. |
| **Eligible Decision provider** | A shared provider instance whose adapter supports Decision models and holds a qualified credential and endpoint. |
| **Test admission** | Pre-run validation in `workflowTestAgentModels` that checks model choices and pins Decision models before a test run starts. |
| **Test execution** | Running an admitted test where Decision states create interceptions answered by fixtures or `test_respond` instead of calling a provider. |
| **Operation replay** | Retrying an already-admitted Start or test with the same `operationId` (or `key`), returning the stored receipt without re-checking capability. |

## Problem Before vs. After

| Surface | Before this change | After this change |
|---|---|---|
| Proposal review summary | Says `"A test run needs no provider credential: the fixture or parent supplies the answer."` | Separates call-time test execution (no provider call, credential use, or budget charge) from cluster-level save and test admission (requires an eligible Cluster Decision Default). |
| Proposal model-binding rules | Rule 1 mentions authoring, save, and fresh Start, but omits fresh test admission. | Rule 1 explicitly includes fresh test admission and notes that replays keep their admitted model map. |
| Proposal test-mode section | Describes interception and fixtures only. | Explicitly documents both cluster admission (`workflowTestAgentModels`, `WORKFLOW_DECISION_MODEL_UNAVAILABLE`) and execution-time isolation. |
| User guide (`workflows.md`) | Describes the Cluster Decision Default requirement for Start only. | States that save and fresh test admission enforce the same cluster requirement, while test execution makes no live provider call or usage charge. |

## Current Behavior

A cluster without a shared, credentialed Decision provider cannot save a valid Decision revision or admit a fresh test run:

```text
  Cluster catalog (shared instances + qualified credentials)
         │
         ▼
  resolveClusterDecisionCapability()
         │
         ├──► Save: workflowSaveCompilation() ──► valid: false (WORKFLOW_DECISION_MODEL_UNAVAILABLE)
         ├──► Live Start: startAgentModels()  ──► throws WORKFLOW_DECISION_MODEL_UNAVAILABLE
         └──► Fresh Test: workflowTestAgentModels() ──► calls startAgentModels()
                                                       ──► throws WORKFLOW_DECISION_MODEL_UNAVAILABLE
                                                       (if admitted: runtime.ts intercepts; zero provider calls)
```

1. `runtimeDecisionModels` filters to `instance.class === "shared"` entries that pass `resolveQualifiedDecisionProviderCredential`.
2. `resolveClusterDecisionCapability` returns `available: false` (`no_cluster_decision_default` or `cluster_decision_default_ineligible`) when no shared, credentialed default is configured.
3. At save time, `workflowSaveCompilation` runs `workflowDecisionSaveDiagnostics` and stores the revision as `valid: false` with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`.
4. At fresh test admission, `startSessionWorkflowTest` and `startWorkflowTest` both call `workflowTestAgentModels`, which delegates to `startAgentModels` and throws `WORKFLOW_DECISION_MODEL_UNAVAILABLE` when no eligible default exists.
5. Replays of an already-admitted test (`readOperationReceipt`) return the original receipt without re-running capability admission.
6. During test execution (`current.mode === "test"`), the controller reads the pinned model name via `decisionBindingFor(current, node.id, false)` and opens a `decision` interception. No provider binding is pinned, no credential is resolved, no HTTP call is sent, and no inference-ledger row is written.

### Concrete Example

Suppose a developer runs a local cluster with chat providers only and no Cluster Decision Default:

- Saving a Workflow containing a `decision` state succeeds with `valid: false` and diagnostic `WORKFLOW_DECISION_MODEL_UNAVAILABLE`.
- Calling `workflow_definition` `test` or `update_workflow` `test` on a previously saved revision after clearing the Cluster Decision Default fails with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`.
- On a configured cluster with a shared Decision provider and Cluster Decision Default, a fixture-only `workflow_definition` `test` passes admission. Execution runs against fixtures, sends zero HTTP requests, and records zero provider tokens.

## Chosen Design

Choose the **documentation clarification** option from issue #335:

1. Update `docs/proposals/workflow-decision-node.md` in three places (Review result, Model binding rule 1, and Test mode) to distinguish cluster-level admission from execution-time interception.
2. Update `docs/user-guide/workflows.md` in the Decision model contract section to explain the same distinction for users and operators.
3. Append one unit test case to `packages/sdk/test/unit/workflow-decision-docs.test.mjs` verifying that both documents state the distinction and that the misleading sentence does not return.

Existing agent skills (`workflow-tools`, `workflow-testing`) and the support-desk example README already document this behavior accurately and need no changes.

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| Let `workflowTestAgentModels` bind an uncredentialed catalog Decision model | Breaks existing unit and integration tests (`workflow-agent-models.test.mjs`, `workflow-definition-test.test.js`) that explicitly assert `WORKFLOW_DECISION_MODEL_UNAVAILABLE` when the Cluster Decision Default is unset. Also leaves `save` blocked unless the core v11 capability gate is weakened. |
| Relax both `save` and `test` to ignore the Cluster Decision Default | Contradicts the v11 design rule that the Cluster Decision Default gates authoring, save, start, and test. Breaks `workflow-decision-model-admission.test.js` and `workflow-decision-models.test.mjs`. |

## Compatibility and Risks

- **Runtime surface:** Zero production code, API, schema, CLI, MCP, or skill changes.
- **Existing tests:** Zero existing tests edited or deleted. One new test case is appended to `workflow-decision-docs.test.mjs`.
- **Risk:** Low. Existing doc-assertion regexes in `workflow-decision-docs.test.mjs` must remain satisfied; running that suite verifies compatibility directly.

## Source References

| Claim | File and Line |
|---|---|
| Shared + credentialed Decision model filter | `packages/sdk/src/provider-catalog.ts:506-518` |
| Cluster Decision Default capability check | `packages/sdk/src/provider-catalog.ts:520-541` |
| Save-time `WORKFLOW_DECISION_MODEL_UNAVAILABLE` diagnostic | `packages/sdk/src/workflow/agent-models.ts:120-141` |
| Live Start Decision capability check (`startAgentModels`) | `packages/sdk/src/workflow/service.ts:493-513` |
| Test model admission (`workflowTestAgentModels`) | `packages/sdk/src/workflow/service.ts:550-561` |
| Direct test admission and replay (`startWorkflowTest`) | `packages/sdk/src/workflow/service.ts:1902-1944` |
| Session test bench admission (`startSessionWorkflowTest`) | `packages/sdk/src/workflow/definition-test.ts:428-501` |
| Execution-time Decision test interception | `packages/sdk/src/workflow/runtime.ts:2554-2562` |
| Existing unit test pinning test admission refusal | `packages/sdk/test/unit/workflow-agent-models.test.mjs:139-143` |
| Existing PG test pinning mocked test refusal | `packages/sdk/test/local/workflow-definition-test.test.js:298-311` |
| Existing docs tests | `packages/sdk/test/unit/workflow-decision-docs.test.mjs:1-46` |
| Proposal review summary sentence | `docs/proposals/workflow-decision-node.md:15` |
| Proposal model-binding rule 1 | `docs/proposals/workflow-decision-node.md:212` |
| Proposal test-mode section | `docs/proposals/workflow-decision-node.md:445-449` |
| User guide Decision model contract | `docs/user-guide/workflows.md:635-642` |
| Already-accurate skill and example docs | `packages/sdk/plugins/workflow/skills/workflow-tools/SKILL.md:133-138`, `packages/sdk/plugins/workflow/test-mode-skills/workflow-testing/SKILL.md:65-72`, `examples/workflows/support-desk/README.md:59-61` |
