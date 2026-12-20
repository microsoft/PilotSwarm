# Test Spec: Issue #570 (Option A)

- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Test Strategy

Every new regression test was written first and verified to fail (RED) before product code changes.
Tests run in a Linux x86_64 builder environment against a disposable local PostgreSQL 16 instance with ambient `PG*` and `AZURE_*` variables unset.
Directed TLA+ cases run exhaustively with TLC 2.19 on OpenJDK 21.

---

## New Regression Tests

### 1. `packages/sdk/test/local/workflow-inside-workflow-option-a.test.js`

Covers end-to-end store, tool, real `session-proxy` `runTurn` bridge, depth, authorization, package-agent, and continued-visit teardown behavior on PostgreSQL 16:

| # | Case | Expected RED failure before fix | Expected GREEN result after fix |
|---|---|---|---|
| 1 | Direct agent step (`level 0`) saves, reads, tests (`startSessionWorkflowTest`), starts (`level 1`), runs legacy `spawn_workflow`, controls, and deletes its own Workflow Definition. | `WORKFLOW_HUMAN_INPUT_DENIED` on save/start/test/delete. | All operations succeed; `W2` starts at level 1. |
| 2 | Spawned specialist (`level 1`) saves and starts its own Workflow (`level 2`); level-2 step starting a Workflow fails `WORKFLOW_NESTING_LIMIT`. | `WORKFLOW_HUMAN_INPUT_DENIED` on save/start for specialist. | Specialist starts `W2` at level 2; level-3 attempt refused with `WORKFLOW_NESTING_LIMIT`. |
| 3 | Direct step lists `canStart`, reads `card`, and starts `<package>/<name>`. Its Workflow's `type: spawn` state spawns a level-2 child Workflow. | `WORKFLOW_HUMAN_INPUT_DENIED` on package attach/start and spawn. | Package attach/start succeeds at level 1; nested `spawn` succeeds at level 2. |
| 4 | Inside-Workflow session gets `FORBIDDEN` controlling enclosing Workflow and on `approval_respond` (`mayAnswer: false`). External person writes return `403 WORKFLOW_HUMAN_INPUT_DENIED`. | `approval_respond` not blocked by `agentRoot`; self-save fails. | Enclosing control `FORBIDDEN`; `approval_respond` `FORBIDDEN` (`mayAnswer: false`); person writes `403 WORKFLOW_HUMAN_INPUT_DENIED`. |
| 5 | Packaged agent declaring `workflows:` is accepted in `type: agent` states at save and Start (`AGENT_HAS_WORKFLOWS` lifted). | Refused with `AGENT_HAS_WORKFLOWS`. | Save and Start succeed and pin the agent. |
| 6 | Aborted `session: continue` visit (`end = "cancel"`, outer run active) cancels active direct child Workflows of the step session. Completed (`end = "done"`) visits leave them running. | Active child Workflow stays admitted after aborted visit. | Child Workflow transitions to `cancelled` with `requestedBy = stepSessionId`; normal `done` visit keeps it running; replay is idempotent. |
| 7 | Real `session-proxy` `runTurn` `controlToolBridge` for an inside-Workflow session invokes `workflowDefinition` (`save`/`start`), `updateWorkflow` (`pause` own vs `FORBIDDEN` enclosing), `spawnWorkflow`, and `setSessionModel` (`SESSION_TITLE_REFUSED`). | Bridge returns `WORKFLOW_DEFINITION_TOOLS_REFUSED`. | Own workflow ops succeed through the bridge; enclosing pause returns `FORBIDDEN`; title change returns `SESSION_TITLE_REFUSED`. |

### 2. `packages/sdk/test/unit/workflow-inside-workflow-tools.test.mjs`

| # | Case | Expected RED failure before fix | Expected GREEN result after fix |
|---|---|---|---|
| 1 | `subAgentToolDefs` inside a Workflow declares `workflow_definition`, `update_workflow`, and `read_workflow` (`updateWorkflow: true`), and still omits `workspace` on `spawn_agent`. | `workflow_definition` and `update_workflow` absent. | Both tools declared; `spawn_agent` still omits `workspace`. |
| 2 | `ManagedSession` turn handlers forward `workflow_definition`, `update_workflow`, and `spawn_workflow` to the bridge while refusing explicit `workspace` on `start` (`WORKFLOW_COMMAND_INVALID`). | Returns `WORKFLOW_DEFINITION_TOOLS_REFUSED`. | Reaches bridge; explicit `workspace` on `start` returns `WORKFLOW_COMMAND_INVALID`. |
| 3 | `SessionManager` emits normal guidance plus `WORKFLOW_INSIDE_LIMITS_GUIDANCE` and `cron`/`cron_at` scheduling hints while hiding `set_session_workspace` and keeping MCP filters active. | Prompt carries `WORKFLOW_INSIDE_GUIDANCE`; `cron` lacks hint. | Normal guidance, limits line, and scheduling hints present; `set_session_workspace` hidden; MCP filters active. |
| 4 | `validateAgentPackageDir` accepts a packaged workflow whose agent step invokes a packaged agent declaring `workflows:`. | Fails with `workflow_agent_brings_workflows`. | Passes with zero errors. |
| 5 | Exported compatibility symbols stay exported, `requireNoAgentBringsWorkflows` resolves cleanly, and `workflow-limits/SKILL.md` fits the 20,480-byte cap. | `requireNoAgentBringsWorkflows` throws `AGENT_HAS_WORKFLOWS`. | Exports intact; `requireNoAgentBringsWorkflows` resolves; skill within 20,480 bytes. |

---

## Relaxed Existing Test Updates (`existing-test-edit`)

| Existing test file | Updated assertion |
|---|---|
| `packages/sdk/test/unit/workflow-simplified-a1.test.mjs` | `subAgentToolDefs` inside a Workflow includes `workflow_definition` and `update_workflow`; `spawn_workflow` default deps reach `WORKFLOW_API_VERSION` while opt-in `definitionToolsRefused` compatibility callback still refuses. |
| `packages/sdk/test/local/workflow-a1-refusal.test.js` | Same declaration and `spawn_workflow` default-vs-compatibility assertions. |
| `packages/sdk/test/unit/workflow-session-definitions.test.mjs` | `subAgentToolDefs({ workflowInsideWorkflow: true })` includes `workflow_definition` and `update_workflow`. |
| `packages/sdk/test/unit/workflow-model-text-variants.test.mjs` | `G-1 (wiring)` and `G-2 (wiring)`: inside-Workflow sessions carry normal guidance and `read_workflow` with `update_workflow recover`. |
| `packages/sdk/test/unit/workflow-person-control.test.mjs` | `L1 (wiring)`: inside-Workflow sessions carry `WORKFLOW_PERSON_CONTROL_GUIDANCE`. |
| `packages/sdk/test/local/workflow-context-on-demand.test.js` | Inside-Workflow session carries normal guidance and `WORKFLOW_SCHEDULING_HINT` on `cron` and `cron_at`. |
| `packages/sdk/test/local/workflow-package-definitions.test.js` | `A2` test: saving and starting a Workflow with `release-watcher` succeeds instead of failing `AGENT_HAS_WORKFLOWS`. |
| `packages/sdk/test/unit/workflow-package-card.test.mjs` | `A2 in the package`: `validateAgentPackageDir` returns zero errors. |
| `packages/sdk/test/local/workflow-definitions-step-guard.test.js` | 6th entry (`startSessionWorkflowTest`) uses external person `actor` (`kind: "user"`) to verify person write refusal. |
| `packages/sdk/test/local/workflow-session-definitions.test.js` | Section 9 (`stepChild` calling `delete`) fails with `DEFINITION_NOT_FOUND` (other session) and `DEFINITION_LOCKED` (package name). |

---

## Exact Commands to Run

### Build, lint, privacy, and formal packet checks

```bash
npm run build
npm run lint
node scripts/check-repository-privacy.mjs
bash docs/formal/workflow/continued-session/check-packet.sh
```

### Directed TLA+ / TLC cases (`docs/formal/workflow/continued-session`)

Run SANY on `WfContinuedSession.tla` and `WfBranchContinuedSession.tla`. Then run TLC 2.19 on the 10 `#570` directed cases plus `i8.fix-two-branch-outer-safety` and `impl.cc-g2` (see `CORRESPONDENCE-issue570.md`).

### Unit and MCP suites

```bash
npm run test:unit --workspace=pilotswarm-sdk
npm run test:mcp --workspace=pilotswarm
```

### Targeted local PostgreSQL 16 integration suites

```bash
npx --workspace=pilotswarm-sdk vitest run --config vitest.config.js \
  test/local/workflow-inside-workflow-option-a.test.js \
  test/local/workflow-a1-refusal.test.js \
  test/local/workflow-package-definitions.test.js \
  test/local/workflow-context-on-demand.test.js \
  test/local/workflow-definitions-step-guard.test.js \
  test/local/workflow-session-definitions.test.js \
  test/local/workflow-session-definitions-person-names.test.js \
  test/local/workflow-start-refusal-order.test.js \
  test/local/workflow-simplified-session-continue.test.js \
  test/local/workflow-branch-session-continue-store.test.js \
  test/local/workflow-branch-session-continue.test.js \
  test/local/workflow-agent-node.test.js \
  test/local/workflow-continued-schedule.test.js \
  test/local/non-canvas-control-tool-refusals.test.js
```

### Full local PostgreSQL 16 suite (at publish, Gate F1)

```bash
./scripts/run-tests.sh
```
