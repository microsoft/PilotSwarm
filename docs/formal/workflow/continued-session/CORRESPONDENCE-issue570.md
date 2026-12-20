# Correspondence: Issue #570 (Option A) — Aborted `session: continue` Visit Child-Workflow Cancel

Binds the Issue #570 Option A additions in `WfContinuedSession.tla` and `WfBranchContinuedSession.tla` to `packages/sdk/src/workflow/runtime.ts`.

## Action-to-Code Mapping

| Model action / invariant | Code | Notes |
|---|---|---|
| `StartChildWf(s)` / `StartChildWf(b, s)` | `workflow_definition` `start` / `spawn_workflow` called from an active turn of a continued agent-step session | Creates a direct child Workflow (`parent_session_id = childSessionId`, `session_kind = 'workflow'`). |
| `EndVisit(v)` / `EndVisit(b, k)` (`ChildWfCancel = "fix"` or `"fail-once"`) | `packages/sdk/src/workflow/runtime.ts`: `endContinuedVisit` -> `stopTurn` -> `cancelDirectChildWorkflows` -> `store.markAgentEndSent(WORKFLOW_AGENT_SESSION_CONTINUES)` | When `end === "cancel"` and end is owed (or `afterSpawn`), `cancelDirectChildWorkflows` lists active direct child Workflows (`listChildWorkflows` with `status: "active"`, `includeDeleted: false`, `requireDefinitionParent: true`), calls `store.recordSessionCommand` (`command: "cancel"`, deterministic `operationId: workflow-cycle-cancel:<nodeExecutionId>[:sent]`, `requestedBy: invocation.childSessionId`), and enqueues a controller wake. Runs before `markAgentEndSent`: any non-`WORKFLOW_DELETED` failure leaves `end_sent_at = NULL` (owed). |
| `RetryStop(u)` (`ChildWfCancel \in {"fix", "fail-once"}`) | `endPriorVisit` (G2 before next visit spawn) and `endWorkflowRunAgents` (run end / recover) calling `endWorkflowAgentChild` -> `endContinuedVisit` | Retries both the cycle Stop and `cancelDirectChildWorkflows` idempotently until `markAgentEndSent` commits. |
| `EndBranchSession(b, s)` child cancel | PostgreSQL trigger `workflow_on_owner_session_ended` (`workflow-outcome-retention-0096.ts`) | When the step session transitions to `completed`, `cancelled`, or `failed`, the CMS trigger cancels any remaining active direct child Workflows. |
| `Inv_NoLeakedChildWfOnAbort` / `Inv_NoLeakedChildWfOnCut` | Promise: once an aborted visit's end is marked sent (not owed), no child Workflow started before that cancel remains live. | Broken by `c570.fault-no-cancel`, `c570.fault-after-mark`, and `i8.c570-fault-no-cancel`. |

## Not Modelled

- Asynchronous in-flight `start` calls that commit a new child Workflow run **after** `listChildWorkflows` returns and before the asynchronous `stopTurn` aborts the turn (and bare session claims before `workflow_runs` admission). Those runs are bounded by a subsequent aborted visit or by `workflow_on_owner_session_ended` when the step session ends at the outer run's end.
- Multi-hop descendant Workflows under a spawned sub-agent of the continued session (ended when the sub-agent ends).

## Directed TLC Results (TLC 2.19, OpenJDK 21, 2 workers, 2026-12-20)

| Case | Module | Expected | Exit | States (generated / distinct) | Verdict |
|---|---|---|---|---|---|
| `c570.fix-safety` | `WfContinuedSession` | `PASS` | `0` | `23,227` / `8,675` | PASS |
| `c570.fix-live` | `WfContinuedSession` | `PASS` | `0` | `23,227` / `8,675` | PASS (`Prop_VisitsDecided`, `Prop_AllEnded`, `Prop_OwedSent`) |
| `c570.fault-no-cancel` | `WfContinuedSession` | `safety` | `12` | `302` / `165` | Violates `Inv_NoLeakedChildWfOnAbort` as expected |
| `c570.fault-after-mark` | `WfContinuedSession` | `safety` | `12` | `1,229` / `577` | Violates `Inv_NoLeakedChildWfOnAbort` as expected |
| `c570.wit-abort-cancels` | `WfContinuedSession` | `safety` | `12` | `313` / `173` | Witness `W_NoChildWfCancelledOnAbort` reached |
| `c570.wit-cancel-fail-retry` | `WfContinuedSession` | `safety` | `12` | `1,246` / `581` | Witness `W_NoChildWfCancelRetried` reached |
| `i8.c570-fix-safety` | `WfBranchContinuedSession` | `PASS` | `0` | `104,408` / `35,620` | PASS |
| `i8.c570-fix-live` | `WfBranchContinuedSession` | `PASS` | `0` | `38,224` / `14,814` | PASS (`Prop_AllEnded`) |
| `i8.c570-fault-no-cancel` | `WfBranchContinuedSession` | `safety` | `12` | `92` / `65` | Violates `Inv_NoLeakedChildWfOnCut` as expected |
| `i8.c570-wit-cut-cancels` | `WfBranchContinuedSession` | `safety` | `12` | `101` / `69` | Witness `W_ChildWfCancelledOnCut` reached |
| `i8.fix-two-branch-outer-safety` | `WfBranchContinuedSession` | `PASS` | `0` | `16,527,516` / `4,211,022` | PASS (existing regression) |
| `impl.cc-g2` | `WfContinuedSession` | `PASS` | `0` | `18,514` / `5,909` | PASS (existing regression) |

All other 147 existing cases set `AllowChildWf = FALSE`, so `StartChildWf` is disabled and their state graphs are unchanged.
