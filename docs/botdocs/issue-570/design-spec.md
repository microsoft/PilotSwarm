# Design Spec: Allow Sessions Inside a Workflow to Run Their Own Workflows (Issue #570, Option A)

- **Status:** Proposed (approved Option A by `@affandar`, 2026-12-20)
- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Summary

A specialist agent running inside a Workflow cannot save, test, start, or control its own Workflows.
Any attempt fails with `WORKFLOW_DEFINITION_TOOLS_REFUSED`, and Workflows cannot name packaged agents that declare `workflows:` because of `AGENT_HAS_WORKFLOWS`.
This change implements Option A: sessions inside a Workflow can run their own Workflows under existing depth, budget, ownership, and workspace-pinning limits.

---

## Background

A PilotSwarm Workflow delegates judgment steps to isolated agent sessions (`type: agent`).
Those agent sessions and their spawned sub-agents run inside the enclosing Workflow and share its pinned workspace.

| Term | Meaning |
|---|---|
| `agentRoot` | Nearest ancestor Workflow agent-step invocation in stored session lineage; non-null when inside a Workflow. |
| `workflowInsideWorkflow` | Session config flag set when `agentRoot` is non-null; pins workspace and filters person-mode MCP tools. |
| `effectiveLevel` | Depth rule capping sessions and Workflows at level 2 (first Workflow `+0`, agent step `+0`, later Workflow or sub-agent `+1`). |
| `requireSessionDefinitionsWritable` | Guard blocking external person definition writes (`403 WORKFLOW_HUMAN_INPUT_DENIED`) on inside-Workflow sessions. |
| `endContinuedVisit` | Runtime teardown for one visit of a `session: continue` agent step when the visit ends. |

---

## Repro

A top-level session starts Workflow `W1`.
An agent step of `W1` spawns a specialist sub-agent that needs a watcher Workflow.

| Step | What happens | State or result |
|---|---|---|
| 1 | Top-level session `P` (level 0) starts Workflow `W1` (level 0, free). | `W1` runs at level 0. |
| 2 | `W1` enters agent step `review` in child session `A` (level 0). | `A` has `agentRoot = W1`, `workflowInsideWorkflow = true`. |
| 3 | `A` calls `spawn_agent` to start specialist `S` (level 1). | `S` inherits `agentRoot = W1`, `workflowInsideWorkflow = true`. |
| 4 | `S` tries to declare and call `workflow_definition` (`save`, `start`) for watcher `W2`. | Tools absent; bridge returns `WORKFLOW_DEFINITION_TOOLS_REFUSED` (wrong). |
| 5 | Alternatively, `P` tries to save a Workflow using packaged agent `release-watcher` (`workflows: [release-watch]`). | Save and Start refuse with `AGENT_HAS_WORKFLOWS` (wrong). |

The user observes that specialist agents lose every Workflow they depend on whenever a Workflow invokes them.

---

## Why It Happens

An early blanket rule blocked all Workflow definition tools inside any Workflow agent-step subtree.
The rule aimed to stop four risks:

1. A step mutating or controlling the enclosing Workflow it runs inside.
2. Unbounded recursive chains of Workflows starting Workflows.
3. An inside-Workflow session bypassing tool scoping through person-mode MCP or HTTP routes.
4. External person definition edits injecting prompt notes into an agent-step session.

Existing controls already stop all four risks without banning built-in self-scoped Workflow tools:

| Risk | Existing control that stops it |
|---|---|
| Step mutates enclosing or ancestor Workflow | `authorizeWorkflowAccess` grants `agent_step` read-only access; `definitionOf` scopes to `ownerSessionId === callerSessionId`. |
| Recursive Workflow chains or fan-out | `effectiveLevel <= 2` (`WORKFLOW_NESTING_LIMIT`) and shared 100-child budget (`CHILD_LIMIT`). |
| Bypassing via person-mode MCP or HTTP routes | `workflowDefinitionMcpToolFilters`, `workflowDefinitionMcpPermission`, and `originatingSessionId` guards stay active. |
| External person notes queued into step session | `requireSessionDefinitionsWritable` keeps refusing person and non-self writes with `403 WORKFLOW_HUMAN_INPUT_DENIED`. |
| Step answering owner approval states | `approval_respond` stays refused when `agentRoot` is non-null, and admission forbids approvals inside a step subtree. |

Despite those controls, five places still enforced the blanket ban:

- `ManagedSession.subAgentToolDefs` omitted `workflow_definition` and `update_workflow` when `workflowInsideWorkflow` was true.
- `ManagedSession.runTurn` and `session-proxy` rejected `workflow_definition`, `update_workflow`, and legacy `spawn_workflow` inside a Workflow.
- `SessionManager` replaced normal Workflow guidance with `WORKFLOW_INSIDE_GUIDANCE` and stripped scheduling hints from `cron` and `cron_at`.
- `requireSessionDefinitionsWritable` blocked even self agent-tool calls (`actor.sessionId === ownerSessionId`) and internal `spawn` states.
- `service` and `agent-package-format` refused packaged agents declaring `workflows:` with `AGENT_HAS_WORKFLOWS` and `workflow_agent_brings_workflows`.

---

## The Fix

Allow sessions inside a Workflow to declare and call built-in Workflow tools on their own definitions and Workflows, and lift `AGENT_HAS_WORKFLOWS`.
Keep all enclosing-Workflow, approval, person-write, MCP-route, workspace-pinning, title-lock, depth, and child-budget guards intact, and cancel active direct child Workflows when a `session: continue` visit aborts.

### Trace 1: Same repro with the fix

| Step | What happens | State or result |
|---|---|---|
| 1 | Top-level session `P` (level 0) starts Workflow `W1` (level 0, free). | `W1` runs at level 0. |
| 2 | `W1` enters agent step `review` in child session `A` (level 0). | **Changed:** `A` gets `workflow_definition`, `update_workflow`, and normal guidance; workspace stays pinned. |
| 3 | `A` calls `spawn_agent` to start specialist `S` (level 1). | **Changed:** `S` gets built-in Workflow tools and normal guidance; MCP definition routes stay blocked. |
| 4 | `S` saves and starts watcher `W2` via `workflow_definition`. | **Changed:** `W2` starts at level 2 (`hasWorkflow` is true, so `+1`). `W2` completes and reports to `S` (right). |
| 5 | `P` saves and starts a Workflow invoking `release-watcher` (`workflows: [release-watch]`) directly in `type: agent`. | **Changed:** Save and Start succeed; step runs at level 0, its Workflow runs at level 1, and that Workflow's step can still spawn a level-2 sub-agent (right). |

### Trace 2: Aborted `session: continue` visit cancels active direct child Workflows

| Step | What happens | State or result |
|---|---|---|
| 1 | Outer Workflow `W1` enters `session: continue` agent step `worker` in session `A`. | `A` runs visit 1 (`nx-1`). |
| 2 | During visit 1, `A` starts its own child Workflow `W2` (level 1). | `W2` is live (`parent_session_id = A`). |
| 3 | Visit 1 times out or loses a parallel branch cut while `W1` stays active. | `endContinuedVisit` runs with `end = "cancel"`. |
| 4 | `endContinuedVisit` stops `A`'s running turn and **cancels active direct child Workflows of `A`**. | `W2` receives idempotent `recordSessionCommand("cancel")` with `requestedBy = A` and controller wake; `W2` ends (right). |
| 5 | `endContinuedVisit` marks visit 1 `WORKFLOW_AGENT_SESSION_CONTINUES`. | `A` stays open for visit 2 with no leaked `W2` (right). |

### Verified `effectiveLevel` depth table

`effectiveLevel` in `input-policy` enforces `<= 2` without any change to the formula:

| Path | Session levels | Remaining delegation |
|---|---|---|
| Spawned specialist | `P (0) -> W1 (0) -> step A (0) -> specialist S (1) -> W2 (2) -> step B (2)` | `B` cannot delegate (level 3 refused). |
| Direct specialist step | `P (0) -> W1 (0) -> specialist step A (0) -> W2 (1) -> step B (1) -> sub-agent C (2)` | `B` can spawn one sub-agent `C` or `W2` can `spawn` a level-2 child Workflow. |
| Nested `spawn` child from step | `P (0) -> W1 (0) -> step A (0) -> W2 (1) -> spawn W3 (2) -> step B (2)` | `W3` runs at level 2; `B` cannot delegate further. |

### Nested lifecycle rules

| Outer event | Effect on nested Workflows |
|---|---|
| Outer Workflow `pause` | Running nested Workflows keep running. |
| Outer `session: new` step ends (`done` or `cancel`) | Step session runs `beginGracefulShutdown`, which cascades `done` or `cancel` to all direct sub-agents and direct child Workflows. |
| Outer `session: continue` visit ends `done` (outer active) | Step session stays open; its turn commits normally. |
| Outer `session: continue` visit ends `cancel` (outer active) | `endContinuedVisit` stops the visit's turn and cancels active direct child Workflows of that step session. |
| Outer Workflow `cancel`, `stop`, or `delete` | Ends all step sessions (`beginGracefulShutdown`), cascading to every sub-agent and nested Workflow. |

---

## What the Fix Does Not Cover

Six boundaries stay outside this change.

| Area | Behavior and example |
|---|---|
| Option B (`request` starts a session) | Intentionally left out per `@affandar` (2026-12-20). `request` states still send only to an existing session. |
| Depth past level 2 | A spawned specialist's Workflow runs at level 2, so its steps cannot call `spawn_agent`. Invoke the specialist directly as a `type: agent` step (level 0) instead. |
| Owner approvals inside a Workflow | `approval_respond` fails `FORBIDDEN` when `agentRoot` is non-null. Admission also fails `approval` states inside a step subtree. |
| Person-mode MCP and HTTP routes | Calls with `originatingSessionId` inside a Workflow still fail `403 WORKFLOW_DEFINITION_TOOLS_REFUSED`. MCP definition tools remain filtered. |
| External person definition edits | Management API and portal writes on an inside-Workflow session still fail `403 WORKFLOW_HUMAN_INPUT_DENIED`. |
| Workspace overrides and title edits | `set_session_workspace`, explicit `workspace` on `spawn_agent` or `workflow_definition start`, and `set_session_model` titles (`SESSION_TITLE_REFUSED`) stay refused. |

---

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| Implement Option B (`request` state starts a session) | Owner selected Option A only; Option B adds new state semantics and cross-tree lifetime rules. |
| Remove `workflowInsideWorkflow` altogether | Would break workspace pinning, `sharedWorkflowWorkspace` guidance, `set_session_workspace` hiding, and person-mode MCP filtering. |
| Raise `SESSION_MAX_NESTING_LEVEL` above 2 | Unneeded once `AGENT_HAS_WORKFLOWS` is lifted; direct specialist steps already get full room at level 0. |
| Lift person-mode MCP `originatingSessionId` guards | Inside-Workflow sessions should use built-in scoped SDK tools, not person-mode MCP routes that bypass session scoping. |

---

## Compatibility and Risks

- **Zero SQL migrations and zero orchestration version bumps.**
- **Exported SDK symbols preserved:** `WORKFLOW_DEFINITION_TOOLS_REFUSED`, `workflowDefinitionToolsRefused`, `WORKFLOW_INSIDE_GUIDANCE`, `agentBringsWorkflowsRefusal`, and `requireNoAgentBringsWorkflows` remain exported.
- **`workflowSessionGuidance` backward compatibility:** Calling `workflowSessionGuidance(..., { insideWorkflow: true })` directly keeps returning `WORKFLOW_INSIDE_GUIDANCE`; `SessionManager._buildSystemMessage` stops passing `insideWorkflow: true`.
- **Workspace pin preserved on nested starts:** `ManagedSession` refuses explicit `workspace` arguments on `workflow_definition start` and `spawn_workflow` inside a Workflow. Nested Workflows inherit the outer pinned workspace.
- **Retry-safe teardown in `endContinuedVisit`:** Child-Workflow cancellation runs after `stopTurn` and before `markAgentEndSent`, using deterministic `operationId` (`workflow-cycle-cancel:<nodeExecutionId>`).
  If cancellation fails transiently, `end_sent_at` remains null and retry or run-end cleanup retries it idempotently.

### What this adds

| Surface | Addition or change |
|---|---|
| New fields, flags, exports, events, or DB columns | None. |
| Optional parameter on `requireSessionDefinitionsWritable` | Optional third argument `{ actor?, by?, spawn? }` defaulting to `{}` (preserves existing 2-argument callers). |
| Tool declarations inside a Workflow | `workflow_definition` and `update_workflow` declared; `read_workflow` carries `updateWorkflow: true`; `cron`/`cron_at` carry scheduling hints. |
| Runtime behavior | Built-in Workflow tools allowed on own session inside a Workflow; `AGENT_HAS_WORKFLOWS` / `workflow_agent_brings_workflows` lifted; `approval_respond` refused when `agentRoot` is non-null; `endContinuedVisit` cancels active direct child Workflows on `end === "cancel"`. |

---

## Rules Relaxed for This Change

Approved by `@affandar` on 2026-12-20 ("yea lets go with option A, start the issue-to-pr").

| Relaxed rule | Why required | Exact changes | Approval |
|---|---|---|---|
| `documented-limit` | Issue #570 Option A lifts the documented built-in inside-Workflow tool ban and `AGENT_HAS_WORKFLOWS`. | Built-in `workflow_definition`, `update_workflow`, and legacy `spawn_workflow` allowed on own Workflows inside a Workflow (`workflow-sessions.md`, `workflow-limits/SKILL.md`); `AGENT_HAS_WORKFLOWS` and `workflow_agent_brings_workflows` lifted (`sdk-agents.md`, `building-agent-packages.md`). | `@affandar` (2026-12-20) |
| `existing-test-edit` | Existing tests explicitly asserted the old inside-Workflow tool omission, inside guidance, and `AGENT_HAS_WORKFLOWS` refusal. | Updated only the assertions invalidated by Option A in: `workflow-simplified-a1.test.mjs`, `workflow-a1-refusal.test.js`, `workflow-session-definitions.test.mjs`, `workflow-model-text-variants.test.mjs`, `workflow-person-control.test.mjs`, `workflow-context-on-demand.test.js`, `workflow-package-definitions.test.js`, `workflow-package-card.test.mjs`, `workflow-definitions-step-guard.test.js`, and `workflow-session-definitions.test.js`. | `@affandar` (2026-12-20) |

---

## Source References

| Component | File and line (`187f4d3b3`) | Role |
|---|---|---|
| Tool declarations and handlers | `packages/sdk/src/managed-session.ts:1582-1775`, `3895-3955` | `subAgentToolDefs`, `spawnWorkflowTool`, `updateWorkflowTool`, `workflowDefinitionTool`, `readWorkflowTool` |
| System prompt, scheduling hints, MCP filters | `packages/sdk/src/session-manager.ts:3770-3795`, `4181-4186`, `4287-4290`, `7254-7262`, `7370-7388` | `set_session_workspace`, `workflowAwareSchedulingTool`, MCP gates, `_workflowContextMode`, `_buildSystemMessage` |
| Runtime bridge and title lock | `packages/sdk/src/session-proxy.ts:1432-1446`, `3591-3598`, `3948-3998`, `4621-4625` | `applyWorkflowToolContext`, inline workflow tool bridges, `SESSION_TITLE_REFUSED` |
| Session definition write guard | `packages/sdk/src/workflow/session-definitions.ts:345-391`, `1460-1465`, `1749-1755`, `1826-1830`, `1879-1881` | `requireSessionDefinitionsWritable`, `saveSessionWorkflowDefinition`, `startSessionWorkflowDefinition`, `deleteSessionWorkflowDefinition`, `attachSessionPackageWorkflow`, `copySessionPackageWorkflow` |
| Revision test write guard | `packages/sdk/src/workflow/definition-test.ts:436-455` | `startSessionWorkflowTest` |
| Approval refusal and `mayAnswer` | `packages/sdk/src/workflow/tools.ts:718-726`, `2211-2220` | `approvalFromTool`, `readWorkflowFromTool` |
| `AGENT_HAS_WORKFLOWS` lift | `packages/sdk/src/workflow/service.ts:205-227`, `281-285` | `agentBringsWorkflowsRefusal`, `requireNoAgentBringsWorkflows`, `publicationAgentPins` |
| Package A2 validation lift | `packages/sdk/src/agent-package-format.ts:1287-1299` | `workflow_agent_brings_workflows` check |
| Continued-visit teardown and spawn | `packages/sdk/src/workflow/runtime.ts:1292-1361`, `1429-1457`, `3664-3682` | `endWorkflowRunChildWorkflows`, `endContinuedVisit`, `spawn` state start |
| Access and depth policy | `packages/sdk/src/workflow/access.ts:105-153`, `packages/sdk/src/workflow/input-policy.ts:75-193` | `decideWorkflowAccess`, `authorizeWorkflowAccess`, `effectiveLevelDetail`, `sessionInsideWorkflow` |
| Docs and skills | `docs/developer/building/workflow-sessions.md:387-453`, `902-903`, `1772-1775`; `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md:55-82` | Operator and agent guidance |
