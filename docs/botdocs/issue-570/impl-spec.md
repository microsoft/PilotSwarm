# Implementation Spec: Issue #570 (Option A)

- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Overview

This plan lists the exact files, functions, and ordered edits to implement Option A for issue #570.
No SQL migration or orchestration version bump is required.

---

## Ordered Implementation Steps

| Step | File | Function or section | Exact change |
|---|---|---|---|
| 1 | `packages/sdk/src/managed-session.ts` | `subAgentToolDefs` | Always include `[workflowDefinitionTool, updateWorkflowTool]` in `definitionTools`. Pass `readWorkflowToolSpec(workflowSpecs)` (`updateWorkflow: true`). Keep `workspace` omitted from `spawn_agent` when `workflowInsideWorkflow` is true. |
| 2 | `packages/sdk/src/managed-session.ts` | `runTurn` | Remove inside-Workflow refusal from `spawnWorkflowTool`, `updateWorkflowTool`, and `workflowDefinitionTool`. Pass `readWorkflowToolSpec(workflowSpecs)`. Refuse explicit `workspace` args on `workflow_definition start` and `spawn_workflow start` inside a Workflow with `WORKFLOW_COMMAND_INVALID`. |
| 3 | `packages/sdk/src/workflow/guidance.ts` and `packages/sdk/src/session-manager.ts` | `WORKFLOW_INSIDE_LIMITS_GUIDANCE`, `getOrCreate`, `_buildSystemMessage` | Export `WORKFLOW_INSIDE_LIMITS_GUIDANCE` stating no `approval` states and brake-only person controls. Pass `workflowContext` to `workflowAwareSchedulingTool`. Give inside-Workflow sessions normal guidance plus `WORKFLOW_INSIDE_LIMITS_GUIDANCE`. Keep `set_session_workspace` hidden and MCP filters active. |
| 4 | `packages/sdk/src/session-proxy.ts` | `runTurn` inline bridge | Replace `definitionToolsRefused` with `insideWorkflow` helper (used by `SESSION_TITLE_REFUSED`). Remove `definitionToolsRefused` from `spawnWorkflow`, `updateWorkflow`, and `workflowDefinition` bridge handlers. Keep `applyWorkflowToolContext` setting `config.workflowInsideWorkflow = true`. |
| 5 | `packages/sdk/src/workflow/session-definitions.ts` | `requireSessionDefinitionsWritable` and callers | Read stored lineage first (fail closed). Add optional `{ actor?, by?, spawn? }` allowing self calls (`by !== "person"`, `actor.kind` is `"agent"` or `"session"`, `actor.sessionId === ownerSessionId`) and internal `spawn` (`actor.name === "workflow-spawn"`). Keep refusing external person and non-self calls (`403 WORKFLOW_HUMAN_INPUT_DENIED`). Remove `requireNoAgentBringsWorkflows` call in save. |
| 6 | `packages/sdk/src/workflow/definition-test.ts` | `startSessionWorkflowTest` | Pass `{ actor: request.actor }` to `requireSessionDefinitionsWritable`. |
| 7 | `packages/sdk/src/workflow/tools.ts` | `approvalFromTool`, `readWorkflowFromTool` | Call `store.readWorkflowLineage(callerSessionId)` directly (fail closed). Throw `FORBIDDEN` on `approval_respond` and force `mayAnswer: false` when `agentRoot` is non-null. |
| 8 | `packages/sdk/src/workflow/service.ts` | `requireNoAgentBringsWorkflows`, `publicationAgentPins` | Keep `agentBringsWorkflowsRefusal` and `requireNoAgentBringsWorkflows` exported; make `requireNoAgentBringsWorkflows` a no-op and remove `resolved.bringsWorkflows` throw in `publicationAgentPins`. |
| 9 | `packages/sdk/src/agent-package-format.ts` | `validateAgentPackageDir` | Remove `workflow_agent_brings_workflows` error loop and the now-unused `workflowIrs` map. |
| 10 | `packages/sdk/src/workflow/runtime.ts` | `cancelDirectChildWorkflows`, `endContinuedVisit` | Place `cancelDirectChildWorkflows` above `endContinuedVisit`'s JSDoc and annotate both with `TLA+:` references. Call it after `stopTurn` and before `markAgentEndSent` when `end === "cancel"` and end is owed or `afterSpawn` is true. Call `listChildWorkflows` and `recordSessionCommand` directly (fail closed), wake controllers, and propagate non-`WORKFLOW_DELETED` errors. |
| 11 | `docs/formal/workflow/continued-session/` | `WfContinuedSession.tla`, `WfBranchContinuedSession.tla`, `gen-cases.py`, `CORRESPONDENCE-issue570.md`, `README.md`, `SHA256SUMS` | Model `StartChildWf` and `cancelDirectChildWorkflows` in `EndVisit`/`RetryStop`, add 10 directed `#570` cases (safety, liveness, 3 faults, 3 witnesses), verify `check-packet.sh` and exhaustive TLC. |
| 12 | Docs, skills, and shipped prompts | `workflow-sessions.md`, `workflows.md`, `sdk-agents.md`, `building-agent-packages.md`, `workflow-limits/SKILL.md`, `agent-manager.agent.md` | Update all lifted A1/A2 rules, depth tables, risk rationale (including parent-decides sentence), CMS trigger lifecycle, and stale code comments. |
| 13 | Tests | 2 new test files + 10 relaxed existing test files | Add unit, local PG16, and real `session-proxy` `runTurn` bridge tests; apply minimal `existing-test-edit` updates. |

---

## Invariants Preserved

| Invariant | How preserved |
|---|---|
| Enclosing Workflow protection | `authorizeWorkflowAccess` returns `agent_step` (read-only) for the enclosing Workflow and refuses `update_workflow` control/definition operations with `FORBIDDEN`. |
| Definition ownership isolation | `definitionOf` and `resolveDeleteTarget` require `definition.ownerSessionId === callerSessionId`. |
| Person-mode MCP and HTTP isolation | `refuseSessionDefinitionFromInsideWorkflow`, `refuseDefinitionFromInsideWorkflow`, `createSessionForWorkflow`, `workflowDefinitionMcpToolFilters`, and `workflowDefinitionMcpPermission` remain untouched. |
| Workspace pinning and title lock | `config.workflowInsideWorkflow = true` remains set for `set_session_workspace`, `spawn_agent` workspace arg, `workflow_definition start` / `spawn_workflow start` workspace arg, `sharedWorkflowWorkspace` preamble, and `SESSION_TITLE_REFUSED`. |
| Export compatibility | `WORKFLOW_DEFINITION_TOOLS_REFUSED`, `workflowDefinitionToolsRefused`, `WORKFLOW_INSIDE_GUIDANCE`, `agentBringsWorkflowsRefusal`, and `requireNoAgentBringsWorkflows` remain exported. |

---

## Source References

| File | Anchors (`187f4d3b3`) |
|---|---|
| `packages/sdk/src/managed-session.ts` | `1582-1775`, `3449-3451`, `3895-3955` |
| `packages/sdk/src/session-manager.ts` | `3770-3795`, `4181-4186`, `4287-4290`, `7254-7262`, `7370-7388` |
| `packages/sdk/src/workflow/guidance.ts` | `10-46`, `110-120` |
| `packages/sdk/src/session-proxy.ts` | `1432-1446`, `3591-3598`, `3948-3998`, `4621-4625` |
| `packages/sdk/src/workflow/session-definitions.ts` | `345-391`, `1460-1465`, `1749-1755`, `1826-1830`, `1879-1881` |
| `packages/sdk/src/workflow/definition-test.ts` | `436-455` |
| `packages/sdk/src/workflow/tools.ts` | `718-726`, `2211-2220` |
| `packages/sdk/src/workflow/service.ts` | `205-227`, `281-285` |
| `packages/sdk/src/agent-package-format.ts` | `1197-1299` |
| `packages/sdk/src/workflow/runtime.ts` | `1292-1361`, `1412-1505` |
| `docs/formal/workflow/continued-session/` | `WfContinuedSession.tla`, `WfBranchContinuedSession.tla`, `gen-cases.py`, `CORRESPONDENCE-issue570.md` |
