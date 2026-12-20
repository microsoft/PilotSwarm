# Implementation Spec: Issue #570 (Option A)

- **Repository:** `microsoft/PilotSwarm`
- **Base commit:** `187f4d3b3fbd0814ade008b40dda1f96ac6ef969` (`origin/main`)
- **Branch:** `waldemort/issue-570-a-specialist-agent-started-from-inside-a`

---

## Overview

This plan lists the exact files, functions, and ordered edits to implement Option A for issue #570.
No SQL migration, orchestration version bump, or new exported symbol is required.

---

## Ordered Implementation Steps

| Step | File | Function or section | Exact change |
|---|---|---|---|
| 1 | `packages/sdk/src/managed-session.ts` | `subAgentToolDefs` | Always include `[workflowDefinitionTool, updateWorkflowTool]` in `definitionTools`. Pass `readWorkflowToolSpec(workflowSpecs)` (`updateWorkflow: true`). Keep `workspace` omitted from `spawn_agent` when `workflowInsideWorkflow` is true. |
| 2 | `packages/sdk/src/managed-session.ts` | `runTurn` | Remove `if (insideWorkflow) return workflowDefinitionToolsRefusal()` from `spawnWorkflowTool`, `updateWorkflowTool`, and `workflowDefinitionTool`. Pass `readWorkflowToolSpec(workflowSpecs)`. Refuse explicit `workspace` args on `workflow_definition start` and `spawn_workflow` when `workflowInsideWorkflow` is true with `WORKFLOW_COMMAND_INVALID`. |
| 3 | `packages/sdk/src/session-manager.ts` | `getOrCreate` (`systemTools`), `_buildSystemMessage` | Pass `workflowContext` directly to `workflowAwareSchedulingTool`. Stop passing `insideWorkflow: config.workflowInsideWorkflow === true` to `workflowSessionGuidance`. Keep `set_session_workspace` hidden and MCP tool filters / permission gate active when `workflowInsideWorkflow` is true. |
| 4 | `packages/sdk/src/session-proxy.ts` | `runTurn` inline bridge | Replace `definitionToolsRefused` with `insideWorkflow` helper (used by `SESSION_TITLE_REFUSED`). Remove `definitionToolsRefused` from `spawnWorkflowFromTool` deps and from `updateWorkflow` and `workflowDefinition` bridge handlers. Keep `applyWorkflowToolContext` setting `config.workflowInsideWorkflow = true`. |
| 5 | `packages/sdk/src/workflow/session-definitions.ts` | `requireSessionDefinitionsWritable` and callers | Add optional third arg `{ actor?, by?, spawn? }`. Return early for self calls (`by !== "person"`, `actor.kind` is `"agent"` or `"session"`, `actor.sessionId === ownerSessionId`) and internal `spawn` states (`spawn === true`, `actor.kind === "system"`, `actor.name === "workflow-spawn"`). Keep refusing all external person and non-self calls with `403 WORKFLOW_HUMAN_INPUT_DENIED`. Pass options from `saveSessionWorkflowDefinition`, `startSessionWorkflowDefinition`, `deleteSessionWorkflowDefinition`, and `attachSessionPackageWorkflow`. Leave `copySessionPackageWorkflow` and `management-client` refusing unconditionally. Remove `requireNoAgentBringsWorkflows` call in `saveSessionWorkflowDefinition`. |
| 6 | `packages/sdk/src/workflow/definition-test.ts` | `startSessionWorkflowTest` | Pass `{ actor: request.actor }` to `requireSessionDefinitionsWritable`. |
| 7 | `packages/sdk/src/workflow/tools.ts` | `approvalFromTool`, `readWorkflowFromTool` | In `approvalFromTool`, read stored lineage for `callerSessionId`; if `lineage?.agentRoot` is non-null, throw `WorkflowStoreError("FORBIDDEN", ...)`. In `readWorkflowFromTool`, set `mayControl = false` when `callerSessionId` has `agentRoot !== null`. |
| 8 | `packages/sdk/src/workflow/service.ts` | `requireNoAgentBringsWorkflows`, `publicationAgentPins` | Keep `agentBringsWorkflowsRefusal` and `requireNoAgentBringsWorkflows` exported; make `requireNoAgentBringsWorkflows` a no-op and remove the `resolved.bringsWorkflows` throw in `publicationAgentPins`. |
| 9 | `packages/sdk/src/agent-package-format.ts` | `validateAgentPackageDir` | Remove the `workflow_agent_brings_workflows` error loop so packaged workflows may invoke packaged agents declaring `workflows:`. |
| 10 | `packages/sdk/src/workflow/runtime.ts` | `endContinuedVisit` | Add `cancelDirectChildWorkflows` and call it after `stopTurn` and before `markAgentEndSent` when `end === "cancel"` and end is owed or `afterSpawn` is true. List active direct child Workflows with `listChildWorkflows`. Cancel each with `recordSessionCommand` (`operationId = workflow-cycle-cancel:<nodeExecutionId>[:sent]`, `requestedBy = parentSessionId`) and wake its controller. Propagate non-`WORKFLOW_DELETED` errors so `end_sent_at` stays null for retry. |
| 11 | Docs and skills | `workflow-sessions.md`, `workflow-limits/SKILL.md`, `sdk-agents.md`, `building-agent-packages.md` | Document why the old rule existed, what stays enforced, the verified depth table, nested lifecycle rules, `100` child budget, and lifted `AGENT_HAS_WORKFLOWS`. Keep `workflow-limits/SKILL.md` under 17,082 bytes. |
| 12 | Relaxed existing tests | 10 existing test files | Apply minimal assertion updates listed in `test-spec.md` under `existing-test-edit`. |

---

## Invariants Preserved

| Invariant | How preserved |
|---|---|
| Enclosing Workflow protection | `authorizeWorkflowAccess` still returns `agent_step` (read-only) for the enclosing Workflow and refuses `update_workflow` control/definition operations with `FORBIDDEN`. |
| Definition ownership isolation | `definitionOf` and `resolveDeleteTarget` still require `definition.ownerSessionId === callerSessionId`. |
| Person-mode MCP and HTTP isolation | `refuseSessionDefinitionFromInsideWorkflow`, `refuseDefinitionFromInsideWorkflow`, `createSessionForWorkflow`, `workflowDefinitionMcpToolFilters`, and `workflowDefinitionMcpPermission` remain untouched. |
| Workspace pinning and title lock | `config.workflowInsideWorkflow = true` remains set for `set_session_workspace`, `spawn_agent` workspace arg, `workflow_definition start` workspace arg, `sharedWorkflowWorkspace` preamble, and `SESSION_TITLE_REFUSED`. |
| Export compatibility | `WORKFLOW_DEFINITION_TOOLS_REFUSED`, `workflowDefinitionToolsRefused`, `WORKFLOW_INSIDE_GUIDANCE`, `agentBringsWorkflowsRefusal`, and `requireNoAgentBringsWorkflows` remain exported. |

---

## Source References

| File | Anchors (`187f4d3b3`) |
|---|---|
| `packages/sdk/src/managed-session.ts` | `1582-1775`, `3449-3451`, `3895-3955` |
| `packages/sdk/src/session-manager.ts` | `3770-3795`, `4181-4186`, `4287-4290`, `7254-7262`, `7370-7388` |
| `packages/sdk/src/session-proxy.ts` | `1432-1446`, `3591-3598`, `3948-3998`, `4621-4625` |
| `packages/sdk/src/workflow/session-definitions.ts` | `345-391`, `1460-1465`, `1749-1755`, `1826-1830`, `1879-1881` |
| `packages/sdk/src/workflow/definition-test.ts` | `436-455` |
| `packages/sdk/src/workflow/tools.ts` | `718-726`, `2211-2220` |
| `packages/sdk/src/workflow/service.ts` | `205-227`, `281-285` |
| `packages/sdk/src/agent-package-format.ts` | `1287-1299` |
| `packages/sdk/src/workflow/runtime.ts` | `1292-1361`, `1429-1457` |
