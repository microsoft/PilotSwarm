# Issue 349 Design Spec: Workflow Start Refusal Order Before Default-Folders Check

Status: Proposed for `microsoft/PilotSwarm#349`
Base commit: `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

A person starting a Workflow on an agent step session must receive `403 WORKFLOW_HUMAN_INPUT_DENIED`.
A person starting a Workflow on a level-3 session must receive `409 WORKFLOW_NESTING_LIMIT`.
Today, `PilotSwarmManagementClient.startSessionWorkflowDefinition` checks default folders before calling the workflow store, so sessions without a first-turn record return `400 WORKFLOW_COMMAND_INVALID` instead.

This change defers workspace snapshot resolution and the default-folders check into `startSessionWorkflowDefinition` via an optional `resolveWorkspace` callback.
All non-workspace guards run in their canonical store order before default folders are checked.

## Glossary

| Term | Meaning |
|---|---|
| **Person Start** | A Workflow start invoked through `PilotSwarmManagementClient.startSessionWorkflowDefinition` (Portal, Web API, or MCP). |
| **Agent step session** | A child session running a Workflow `agent` state, or any descendant session below it. |
| **Default-folders record** | Either a `session.workspace_defaults` event on the owning session or a `workspaceDefaults` key in its creation config. |
| **Workspace snapshot** | The pinned `{ workspace, defaults, workingDirectory }` object attached to a started Workflow's creation config. |
| **Non-workspace guard** | A Start refusal that does not depend on workspace folders: step-session protection, replay lookup, definition validation, scripts gate, nesting level, and child budget. |

## Problem: Before vs After

When an owning session has never run a turn, it has no `session.workspace_defaults` event and no `workspaceDefaults` in its creation config.
For an ordinary top-level session, omitting `workspace` refuses with `400 WORKFLOW_COMMAND_INVALID` and advises the caller to send one turn first.
A person cannot send a turn to an agent step session, and sending a turn cannot cure a level-3 nesting refusal.

| Scenario (session has no default-folders record, `workspace` omitted) | Current behavior (`f7e250c36`) | Target behavior |
|---|---|---|
| Agent step session or descendant, any `definitionId` | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | `403 WORKFLOW_HUMAN_INPUT_DENIED` |
| Level-3 session, valid saved definition | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | `409 WORKFLOW_NESTING_LIMIT` |
| Normal 0-turn session, nonexistent definition | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | `404 DEFINITION_NOT_FOUND` |
| Normal 0-turn session, script definition, `workflowScripts: false` | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | `422 WORKFLOW_SCRIPTS_DISABLED` |
| Normal 0-turn session, idempotent retry of existing `operationId` | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | Replays stored receipt (`replayed: true`) |
| Normal 0-turn session, valid non-script definition | `400 WORKFLOW_COMMAND_INVALID` ("Send one turn...") | `400 WORKFLOW_COMMAND_INVALID` (unchanged) |
| Normal 0-turn session, valid definition, `workspace: "none"` | Starts with `{ workspace: null, defaults: null }` | Starts (unchanged) |
| Normal 0-turn session, valid `rerunFrom` | Starts using source Workflow workspace | Starts (unchanged) |

## Chosen Design

Move workspace reading and the uncaptured default-folders check behind an optional callback `resolveWorkspace` on `startSessionWorkflowDefinition`.
This matches the existing `binding` callback pattern already used for lazy parent tool-grant capture.

```text
PilotSwarmManagementClient.startSessionWorkflowDefinition
  1. _requirePersonCommands()                         -> 501 WORKFLOW_COMMANDS_UNAVAILABLE
  2. personRerunFrom(request)                         -> 400 RERUN_ARGUMENT_REFUSED
  3. _sessionForDefinitions(ownerSessionId)           -> 404 / 503
  4. refuseSessionDefinitionFromInsideWorkflow(...)   -> 403 WORKFLOW_DEFINITION_TOOLS_REFUSED
  5. delegate to session-definitions.ts:startSessionWorkflowDefinition(..., resolveWorkspace)
       5a. requireSessionDefinitionsWritable(...)     -> 403 WORKFLOW_HUMAN_INPUT_DENIED
       5b. storedStartPin(...) -> replaySessionStart  -> idempotent replay or 409 conflict
       5c. rerunFrom branch                           -> source workspace, or resolveWorkspace fallback
       5d. definitionOf / revision / compileWorkflow  -> 404 / 409 / 422
       5e. requireWorkflowScripts (if scripts=false)  -> 422 WORKFLOW_SCRIPTS_DISABLED
       5f. requireWorkflowStartLimits(...)            -> 409 WORKFLOW_NESTING_LIMIT / 429 CHILD_LIMIT
       5g. startToolBinding(...)                      -> tool binding capture (null for person Start)
       5h. resolveWorkspace()                         -> 400 WORKFLOW_COMMAND_INVALID if defaults uncaptured
       5i. startWorkspaceArg / startWorkspaceSelection
       5j. workflowAgentOffers / models / createWorkflow
```

### Concrete Example: Agent Step Session Without First-Turn Record

1. A Workflow creates agent step session `S` and child `C` under `S`.
2. Neither `S` nor `C` has a `session.workspace_defaults` event.
3. A person calls `mgmt.startSessionWorkflowDefinition(S, { definitionId: "def-any", operationId: "op-1" }, { principal })`.
4. `management-client.ts` passes `resolveWorkspace` into `startSessionWorkflowDefinition` without reading workspace events.
5. `requireSessionDefinitionsWritable` reads stored lineage, detects `agentRoot`, and throws `WORKFLOW_HUMAN_INPUT_DENIED`.
6. `_definitionFailure` maps that error to HTTP `403`, and zero workspace queries or database writes execute.

### Concrete Example: Level-3 Session Without First-Turn Record

1. Sessions form a chain `root (0) -> child (1) -> grandchild (2) -> greatGrandchild (3)`.
2. `greatGrandchild` has a saved valid definition `D` and no `session.workspace_defaults` event.
3. A person calls `mgmt.startSessionWorkflowDefinition(greatGrandchild, { definitionId: D, operationId: "op-2" }, { principal })`.
4. `requireSessionDefinitionsWritable` passes, `storedStartPin` returns `null`, and `D` compiles cleanly.
5. `requireWorkflowStartLimits` inspects stored lineage, finds level 3 exceeds max level 2, and throws `WORKFLOW_NESTING_LIMIT`.
6. `_definitionFailure` maps that error to HTTP `409`, and `resolveWorkspace` is never called.

### Replay and `rerunFrom` Handling

| Path inside `startSessionWorkflowDefinition` | When `resolveWorkspace` runs | Behavior |
|---|---|---|
| `replaySessionStart` with `workspaceInherited: true` | Never | Replays recorded workspace directly without failing on 0-turn sessions. |
| `replaySessionStart` with explicit `workspace: "none"` | Never | Compares `{ workspace: null, defaults: null }` against recorded workspace. |
| `replaySessionStart` with explicit `workspace` (`null` or object) | Only after `sameWorkspace` matches `recordedWorkspace.workspace` | Compares captured defaults and working directory against recorded workspace. |
| `replaySessionStart` with explicit `workspace: null` on a 0-turn session whose first Start used `"none"` | Called because `sameWorkspace(null, null)` matches | Throws `400 WORKFLOW_COMMAND_INVALID` (same as base, because `null` requires captured defaults). |
| `rerunFrom` with `resolvedGrant.sourceWorkspace` present | Never | Reuses the source Workflow's pinned workspace. |
| `rerunFrom` with `resolvedGrant.sourceWorkspace === null` | Called once (`rerunFrom` skips missing-defaults refusal) | Captures any available defaults or working directory, else `null`. |
| Fresh Start with `workspace: "none"` | Short-circuits without DB queries | Returns `{ workspace: "none", workspaceDefaults: null, workspaceInherited: false }`. |
| Fresh Start without `"none"` | Called once after `requireWorkflowStartLimits` | Throws `400 WORKFLOW_COMMAND_INVALID` if neither defaults event nor creation defaults exist. |

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| **Call `requireSessionDefinitionsWritable` and a new `requireWorkflowNestingLevel` helper directly in `management-client.ts` before workspace reads.** | Duplicates lineage checks (4 recursive CTE queries instead of 2 on the happy path). Reorders `WORKFLOW_NESTING_LIMIT` ahead of `WORKFLOW_SCRIPTS_DISABLED` and `DEFINITION_NOT_FOUND`, diverging from direct store calls and changing behavior for sessions that already have default folders. Still leaves idempotent replay and `CHILD_LIMIT` blocked behind the default-folders check. |
| **Remove the default-folders refusal entirely.** | Breaks the workspace-pinning safety contract from PR #326 and breaks existing assertions in `workflow-start-tool-grant.test.js` and `workflow-rerun-read.test.js`. |
| **Skip default-folders check only when `lineage.agentRoot` is set.** | Leaves `WORKFLOW_NESTING_LIMIT` (`S2RT-F4`), `CHILD_LIMIT`, `WORKFLOW_SCRIPTS_DISABLED`, and receipt-first replay behind the wrong `400` refusal. |

## Compatibility and Risks

- **Public surfaces unchanged:** `PilotSwarmManagementClient.startSessionWorkflowDefinition`, Web API routes, MCP tools, error codes, HTTP statuses, and refusal messages do not change.
- **Internal signature additive:** `resolveWorkspace` is an optional field on the internal `startSessionWorkflowDefinition` request object in `session-definitions.ts`. Existing callers passing `workspace`, `workspaceDefaults`, `workspaceWorkingDirectory`, and `workspaceInherited` directly behave identically.
- **Zero migrations or orchestration version changes:** No SQL schema, stored procedure, or Duroxide orchestration code changes.
- **Existing tests untouched:** All existing tests, including `workflow-definitions-step-guard.test.js`, `workflow-start-review.test.js`, `workflow-start-tool-grant.test.js`, and `workflow-rerun-read.test.js`, pass without modification.
- **Residual risk:** A caller passing an invalid `definitionId` on a 0-turn normal session now receives `404 DEFINITION_NOT_FOUND` instead of `400 WORKFLOW_COMMAND_INVALID`. No existing test expects `400` for a nonexistent definition, and `404` is the accurate failure.

## Source References

| Claim | Repository & Path | Commit SHA |
|---|---|---|
| Person Start runs default-folders check before calling store | `packages/sdk/src/management-client.ts:2687-2758` | `f7e250c36` |
| Step-session guard runs first inside store Start | `packages/sdk/src/workflow/session-definitions.ts:346-351, 1445` | `f7e250c36` |
| Receipt-first replay and workspace conflict comparison | `packages/sdk/src/workflow/session-definitions.ts:818-832, 1452-1453` | `f7e250c36` |
| Nesting-level and child-budget guard inside store Start | `packages/sdk/src/workflow/session-definitions.ts:76-107, 1461, 1559` | `f7e250c36` |
| HTTP status mapping (`403`, `400`, `409`, `422`, `429`) | `packages/sdk/src/workflow/human-commands.ts:173-218` | `f7e250c36` |
| Step-guard test using `recordSessionRanATurn` | `packages/sdk/test/local/workflow-definitions-step-guard.test.js:77-80` | `f7e250c36` |
| Nesting-limit test (`S2RT-F4`) using `recordSessionRanATurn` | `packages/sdk/test/local/workflow-start-review.test.js:223-226, 248-257` | `f7e250c36` |
| Uncaptured default-folders refusal test | `packages/sdk/test/local/workflow-start-tool-grant.test.js:422-454` | `f7e250c36` |
| `rerunFrom` on 0-turn session test | `packages/sdk/test/local/workflow-rerun-read.test.js:388-404` | `f7e250c36` |
