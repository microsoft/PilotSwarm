# Keep a Workflow when a tool changes

Base: `4541405a8fd939be29a49de19cbb29b0486acc8c`. Design for Issue \#580. Related: \#300.

A harmless tool edit should not stop a job. An incompatible edit should stop only the affected run, without losing its work.
The owner can inspect the change before the interrupted step repeats.

## Background

Start records a grant: the tools and input contracts a run may use. A visit is one execution of one step.
The coordinator is the session that controls the run. A controller routes completed visits using a plan derived from the saved definition.

## Today

Consider a job that has stored `cursor: 42`. The `send` step calls `record` and then `deliver`.

| Step | Result |
|---|---|
| 1 | Start captures `deliver(address: string)`. |
| 2 | A release renames `address` to `destination`. |
| 3 | `record` succeeds. The worker refuses `deliver`. |
| 4 | The script exits. Its failure route loops and repeats `record`. |

## Why

The worker compares full schema hashes and a deployment agent fingerprint. Even a description edit can fail that comparison.
The script endpoint sends back an error. The controller sees a failed script, not a stale grant.

## The same job after the change

| Step | Result |
|---|---|
| 1 | Start keeps the full hash, normalized schema and normalized hash. |
| 2 | The rename removes a property. A description edit alone would only create a log entry. |
| 3 | The worker records `tool_changed` and pauses the run in one transaction. |
| 4 | The coordinator receives `tools_changed`. It checks the destination and the effect of repeating `record`. |
| 5 | It saves a compatible revision using `destination`, then requests `readmit` with a reason. |
| 6 | The controller retries `send` with cursor 42. It does not repeat the earlier steps. |

<svg viewBox="0 0 700 94" xmlns="http://www.w3.org/2000/svg">
<rect width="700" height="94" fill="#161b22" rx="8"/>
<g fill="#e6edf3" font-family="sans-serif" font-size="15">
<text x="16" y="37">Call refused</text><text x="195" y="37">Run paused</text><text x="396" y="37">New grant</text><text x="563" y="37">Retry step</text>
<text x="194" y="73" fill="#ffa657">Different effects? Wait for the owner.</text></g>
<path d="M122 32h55l-7 -5m7 5l-7 5M302 32h70l-7 -5m7 5l-7 5M490 32h54l-7 -5m7 5l-7 5" stroke="#79c0ff" fill="none"/>
</svg>

## Decisions

| Choice | Rule |
|---|---|
| Description only | Log the change on the run without a message. Keep property names and literal values even when named `title`. |
| Portal | Only the owner can request readmission for `tool_changed` or `needs_owner`. Keep the brake restriction inside agent steps. |
| Timeout | Freeze only the remaining run budget for those reasons. Ordinary pauses and existing step timers keep their clocks. |
| Names | Use `readmit` and `tools_changed`. |
| Consent | If outputs, decisions, routes, effects or destinations differ, explain the proposal and wait for explicit owner approval. |
| Revision | Move in place only for compatible edits. Preserve completed visits, variables, the graph, limits and pinned workspace. |
| Parent | A temporarily unavailable coordinator leaves the pause visible. An ended parent still cancels its runs. |
| Nested grant | Refresh contracts only for tools shared by the coordinator and the immediate parent. Recheck the parent grant before writing. |
| Parallel calls | Wait for pending script and agent visits to settle before replacing their grant. A completed sibling does not repeat. |
| Upgrade | Upgrade every serving worker before changing contracts or readmitting. Old workers can still fail. |
| Large notice | Measure the escaped queue item. If it exceeds 60 KiB, point to the immutable visit details instead. |

## Compatibility and limits

Accept new optional fields and wider enums. Keep other validation constraints. Check deployment membership against admitted tools, never grant additions implicitly.
Keep the measured native description aliases. For other old full hash mismatches, report unknown details. Ordinary spawned sessions keep strict checks.
Dynamic names cannot always be predicted. Distinguish potential uses from measured calls.
Neither schema matching nor readmission guarantees unchanged handler behavior or exactly-once effects.

## Alternatives

Restarting loses the cursor. A new run from an ended visit cannot resume a paused run.
Retaining worker images and reporting deployment impact are outside this change.

## Rules relaxed for this change

The approved exceptions cover one additive migration, its inventory, controller 1.4.0 and the [exact test changes](impl-spec.md#rules-relaxed-for-this-change).
Freeze 1.3.0. Keep historical hashes, replay fixtures and brake permissions. The branch uses the required repository prefix.

| Approved exception | Reason |
|---|---|
| Migration 0113 and its three inventory entries | Keep the interruption, budget and audit without changing the Start receipt. |
| Controller freeze, version lists, pass-over replay and intake path list | Recognize the retry only on the new handler. |
| Required `changed` property and extended artifact grant assertion | Keep incompatible and legacy checks while accepting optional additions. |
| Current command lists, help and sender map | Expose `readmit` and verify the distinct `tools_changed` stamp. |

## What this adds

The run stores the pause, remaining budget, grant, and audit.
The interrupted visit holds the immutable comparison, and only a fresh grant resumes a tool pause.

| Kind | Addition | Scope and read condition |
|---|---|---|
| SQL migration `0113` | `workflow_runs.tool_pause`, `tool_budget`, `tool_audit`; `workflow_node_executions.tool_change`, `tool_notice_sent` | Additive columns on existing tables. Populated only when a live run observes tool changes or pauses. |
| Session creation config | `workflowReadmissionBinding` (removes `workflowToolLabels` on readmission) | Replaces the effective Workflow tool grant on readmission. Checked on tool calls and replacement-share drain. |
| Tool grant fields | Normalized `schema`, `contractHash`, `descriptionHash` | Stored on each admitted grant at Start or readmission. Used by `compareWorkflowTool` and `checkWorkflowContract`. |
| Controller and effect fields | Controller `1.4.0` (`1.3.0` frozen), `retryTools`, outcome and winner `tool_changed`, error `WORKFLOW_TOOL_CHANGED` with script error `toolChange.{tool, kind}` | Returned by collection when a running run without stop has a `tool_changed` visit to retry. Script tool errors carry `toolChange: { tool, kind }`. |
| `readmit` command | `update_workflow` `operation: "readmit"` requiring `workflow_id`, `operation_id`, `pause_id`, `reason` (optional `run_id`, `revision`, `needs_owner`) | Rejects `approved`; host derives approval from actor or owner reply. `needs_owner` is coordinator-only; human surfaces forbid it. Portal owner requests return a pending receipt (`status: "paused"`, `pending: true`) and write `toolPause.ownerRequest` (`operationId`, `coordinator`, `reason`, `revision`). |
| Events | `workflow.paused` data (`runId`, `reason`, `pauseId`, `stateId`, `tools`); `workflow.resumed` data (`runId`, `reason`, `actor`, `readmitted: true`) | Emitted on tool pause creation and readmission resume; existing event names stay unchanged. |
| Notice and comparison | Parent message `type=tools_changed` with `state`, `pause`, `stateId`, `pauseId`, `removed`, `changes` (each with `tool`, `kind`, `admitted`, `current`, `steps`, `possibleSteps`), and `read` (`workflow_id`, `run_id`, `execution_id`) | Uses stable `clientMessageId` (`workflow-tools:<executionId>`) and `workflowRuntimeSender("tools_changed")`. Falls back to a compact payload above the queue byte limit. |
| Public read fields | `read_workflow` run fields `pauseReason`, `toolPause` (with `tools`, optional `proposal`, `revision`, `ownerRequest`), `toolAudit`; visit field `execution.toolChange` (with `changes[].steps` and `possibleSteps`) | Returned by `read_workflow` when a tool pause, audit entry, or tool comparison exists. |
| Internal row field | `WorkflowNodeExecutionRow.toolNoticeSent` (mapped from `workflow_node_executions.tool_notice_sent`) | Internal store/runtime row field for notice deduplication; not exposed on public `read_workflow` read fields. |
| Module exports | `ReadmitCommand`, `readmitWorkflow`, `processOwnerReadmission` (`workflow/service.ts`); `WorkflowToolChange`, `WorkflowToolChangedError`, `workflowChildBinding`, `compareWorkflowTool`, `checkWorkflowContract` (`workflow/tool-policy.ts`); `describeToolChanges`, `changedGrants`, `toolChangeNotice` (`workflow/tool-changes.ts`) | Internal SDK workflow module exports; public package entry points do not change. |
| Store methods and internal hooks | Store: `countToolInterruptions`, `pauseForToolChange`, `recordToolAnnotation`, `markToolNoticeSent`, `applyToolReadmission`. Hooks: host tool capture/confirmation, owner visibility, annotation observer, `parentGrant` snapshot, executor share `draining`/`drained`, host-only `tool_changed` effect recovery | `countToolInterruptions` runs at admission only when the run has a `readmit` audit entry. Live tool metadata is checked via `resolveWorkflowTool` and `captureWorkflowTools` on tool calls and readmission. |

## Source References

All paths are in `packages/sdk/src` at the base above.

| Rule | Source |
|---|---|
| Grant and call | `workflow/tool-policy.ts:299-369`, `session-manager.ts:6193-6292` |
| First grant | `workflow/service.ts:855-859,1088-1097` |
| Timers and routes | `workflow/controller/index.ts:515-607,911-949` |
| Notice limit | `orchestration/state.ts:653`, `orchestration/queue.ts:1198-1215` |
| Owner restrictions | `workflow/human-commands.ts:31-46,272-275` |
