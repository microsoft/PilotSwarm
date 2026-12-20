# Test Spec: Issue #570 (Option A)

- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Test Strategy

Every new regression test must be written first and verified to fail (RED) before product code changes.
Tests run in a Linux x86_64 builder environment against a disposable local PostgreSQL 16 instance with ambient `PG*` and `AZURE_*` variables unset.

---

## New Regression Tests (Must Fail Before Fix)

### 1. `packages/sdk/test/local/workflow-inside-workflow-option-a.test.js`

Covers end-to-end store, tool, depth, authorization, package-agent, and continued-visit teardown behavior on real PostgreSQL 16:

| # | Case | Expected RED failure before fix | Expected GREEN result after fix |
|---|---|---|---|
| 1 | Direct agent step (`level 0`) saves, reads, tests, starts (`level 1`), controls (`pause`, `resume`, `cancel`), and deletes its own Workflow Definition via `workflow_definition` and `update_workflow`. | `WORKFLOW_HUMAN_INPUT_DENIED` on save/start/test/delete. | All operations succeed; `W2` starts at level 1. |
| 2 | Spawned specialist sub-agent (`level 1`) saves and starts its own Workflow (`level 2`); level-2 step trying to start a Workflow fails `WORKFLOW_NESTING_LIMIT`. | `WORKFLOW_HUMAN_INPUT_DENIED` on save/start for specialist. | Specialist starts `W2` at level 2; level-3 attempt refused with `WORKFLOW_NESTING_LIMIT`. |
| 3 | Direct agent step (`level 0`) lists, reads `card`, and starts `<package>/<name>` via `workflow_definition`. Its Workflow's `type: spawn` state then spawns a level-2 child Workflow. | `WORKFLOW_HUMAN_INPUT_DENIED` on package attach/start and spawn. | Package attach/start succeeds at level 1; nested `spawn` succeeds at level 2. |
| 4 | Inside-Workflow session gets `FORBIDDEN` controlling enclosing Workflow and on `approval_respond` (`mayAnswer: false`). Other-session definitions return `DEFINITION_NOT_FOUND`. External person writes still return `403 WORKFLOW_HUMAN_INPUT_DENIED`. | `approval_respond` not blocked by `agentRoot` if child had approval; self-save fails. | Enclosing control `FORBIDDEN`; `approval_respond` `FORBIDDEN` and `mayAnswer: false`; person writes `403 WORKFLOW_HUMAN_INPUT_DENIED`. |
| 5 | Packaged agent declaring `workflows:` is accepted in `type: agent` states at save and Start (`AGENT_HAS_WORKFLOWS` lifted). | Refused with `AGENT_HAS_WORKFLOWS`. | Save and Start succeed and pin the agent. |
| 6 | Aborted `session: continue` visit (`end = "cancel"`, outer run active) cancels active direct child Workflows of the step session. Completed (`end = "done"`) visits leave them running. | Active child Workflow stays `running` after aborted visit. | Active child Workflow transitions to `cancelled` with `requestedBy = stepSessionId`; normal `done` visit does not cancel it; retry is idempotent. |

### 2. `packages/sdk/test/unit/workflow-inside-workflow-tools.test.mjs`

Fast unit tests without a database:

| # | Case | Expected RED failure before fix | Expected GREEN result after fix |
|---|---|---|---|
| 1 | `ManagedSession.subAgentToolDefs({ workflowInsideWorkflow: true, workspaceTools: true })` declares `workflow_definition`, `update_workflow`, `read_workflow` (with `update_workflow recover`), and omits `workspace` on `spawn_agent`. | `workflow_definition` and `update_workflow` absent; `read_workflow` omits recover. | Both tools declared, `read_workflow` includes recover, `spawn_agent` still omits `workspace`. |
| 2 | `ManagedSession` turn handler inside a Workflow invokes `controlBridge.workflowDefinition`, `controlBridge.updateWorkflow`, and `controlBridge.spawnWorkflow` instead of returning `WORKFLOW_DEFINITION_TOOLS_REFUSED`, while still refusing explicit `workspace` on `workflow_definition start`. | Returns `WORKFLOW_DEFINITION_TOOLS_REFUSED`. | Reaches bridge; explicit `workspace` on `start` returns `WORKFLOW_COMMAND_INVALID`. |
| 3 | `SessionManager` gives inside-Workflow sessions normal `DEFINITION_GUIDANCE`, `WORKFLOW_DECISION_GUIDANCE`, `WORKFLOW_PERSON_CONTROL_GUIDANCE`, and `cron`/`cron_at` scheduling hints, while keeping `set_session_workspace` hidden and MCP definition filters active. | Prompt carries `WORKFLOW_INSIDE_GUIDANCE`; `cron` lacks hint. | Normal guidance and scheduling hints present; `set_session_workspace` hidden; MCP filters active. |
| 4 | `validateAgentPackageDir` accepts a package whose workflow uses an agent declaring `workflows:`. | Fails with `workflow_agent_brings_workflows`. | Passes with zero errors. |
| 5 | Exported compatibility symbols (`WORKFLOW_DEFINITION_TOOLS_REFUSED`, `workflowDefinitionToolsRefused`, `WORKFLOW_INSIDE_GUIDANCE`, `agentBringsWorkflowsRefusal`, `requireNoAgentBringsWorkflows`) remain exported, and `workflow-limits/SKILL.md` stays within byte budget (`<= 17,082` bytes). | `requireNoAgentBringsWorkflows` throws `AGENT_HAS_WORKFLOWS`. | Exports intact; `requireNoAgentBringsWorkflows` resolves cleanly; skill within budget. |

---

## Relaxed Existing Test Updates (`existing-test-edit`)

Only the assertions directly invalidated by Option A are updated:

| Existing test file | Updated assertion |
|---|---|
| `packages/sdk/test/unit/workflow-simplified-a1.test.mjs` | `subAgentToolDefs({ workflowInsideWorkflow: true })` now includes `workflow_definition` and `update_workflow` (still omits `spawn_workflow`). |
| `packages/sdk/test/local/workflow-a1-refusal.test.js` | Same `subAgentToolDefs({ workflowInsideWorkflow: true })` declaration assertion. |
| `packages/sdk/test/unit/workflow-session-definitions.test.mjs` | Same `subAgentToolDefs({ workflowInsideWorkflow: true })` declaration assertion. |
| `packages/sdk/test/unit/workflow-model-text-variants.test.mjs` | `G-1 (wiring)` and `G-2 (wiring)`: inside-Workflow sessions now carry normal guidance and `read_workflow` with `update_workflow recover`. |
| `packages/sdk/test/unit/workflow-person-control.test.mjs` | `L1 (wiring)`: inside-Workflow sessions now carry `WORKFLOW_PERSON_CONTROL_GUIDANCE`. |
| `packages/sdk/test/local/workflow-context-on-demand.test.js` | Inside-Workflow session carries normal guidance and `WORKFLOW_SCHEDULING_HINT` on `cron` and `cron_at`. |
| `packages/sdk/test/local/workflow-package-definitions.test.js` | `A2` test: saving and starting a Workflow with `release-watcher` now succeeds instead of failing `AGENT_HAS_WORKFLOWS`. |
| `packages/sdk/test/unit/workflow-package-card.test.mjs` | `A2 in the package`: `validateAgentPackageDir` now returns zero errors. |
| `packages/sdk/test/local/workflow-definitions-step-guard.test.js` | 6th entry (`startSessionWorkflowTest`) uses external person `actor` (`kind: "user"`) to verify person test refusal while self-agent test is allowed. |
| `packages/sdk/test/local/workflow-session-definitions.test.js` | Section 9 (`stepChild` calling `delete` on another session's definition or unattached package definition) now fails with `DEFINITION_NOT_FOUND` instead of `WORKFLOW_HUMAN_INPUT_DENIED`. |

---

## Exact Commands to Run

### Build and privacy checks

```bash
npm run build
npm run lint
node scripts/check-repository-privacy.mjs
```

### Targeted unit tests (including prompt and skill budgets)

```bash
node --test \
  packages/sdk/test/unit/workflow-inside-workflow-tools.test.mjs \
  packages/sdk/test/unit/workflow-simplified-a1.test.mjs \
  packages/sdk/test/unit/workflow-simplified-a1-registries.test.mjs \
  packages/sdk/test/unit/workflow-session-definitions.test.mjs \
  packages/sdk/test/unit/workflow-model-text-variants.test.mjs \
  packages/sdk/test/unit/workflow-person-control.test.mjs \
  packages/sdk/test/unit/workflow-package-card.test.mjs \
  packages/sdk/test/unit/workflow-agent-resolver.test.mjs \
  packages/sdk/test/unit/workflow-human-commands.test.mjs \
  packages/sdk/test/unit/workflow-start-refusal-order.test.mjs \
  packages/sdk/test/unit/session-workspace-binding.test.mjs \
  packages/sdk/test/unit/workflow-mcp-sdk-surface.test.mjs
npm run test:unit --workspace=pilotswarm-sdk
npm run test:mcp --workspace=pilotswarm
```

### Targeted local PostgreSQL 16 integration tests

```bash
npx --workspace=pilotswarm-sdk vitest run --config packages/sdk/vitest.config.js \
  packages/sdk/test/local/workflow-inside-workflow-option-a.test.js \
  packages/sdk/test/local/workflow-a1-refusal.test.js \
  packages/sdk/test/local/workflow-package-definitions.test.js \
  packages/sdk/test/local/workflow-context-on-demand.test.js \
  packages/sdk/test/local/workflow-definitions-step-guard.test.js \
  packages/sdk/test/local/workflow-session-definitions.test.js \
  packages/sdk/test/local/workflow-session-definitions-person-names.test.js \
  packages/sdk/test/local/workflow-start-refusal-order.test.js \
  packages/sdk/test/local/workflow-continued-session.test.js \
  packages/sdk/test/local/non-canvas-control-tool-refusals.test.js
```

### Full local PostgreSQL 16 suite (at publish, Gate F1)

```bash
./scripts/run-tests.sh
```
