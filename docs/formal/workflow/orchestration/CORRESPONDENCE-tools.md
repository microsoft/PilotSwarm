# Workflow tool pause and readmission

The worker must not route a stale grant as a failed step. A retry must use an authorized grant and preserve the completed prefix.
The `tools` cases model the store boundary and parallel collection. The `ch4` cases cover the controller transition.

## Correspondence

The paths below start at `packages/sdk/src`. Each row identifies the operation in this change.

| Model action | Code | Boundary |
|---|---|---|
| `Close`, `Check`, `Finish` | `workflow/runtime.ts` — `runScript`, `workflow/store.ts` — `completeNode` | Release the visit's executor before publishing a result. A pending sibling can still call tools under the old grant. |
| `Cut`, `Drain`, `Open` | `session-manager.ts` — `openWorkflowToolExecutor`, `releaseWorkflowToolShare` | Only a confirmed replacement waits for a cut visit's lease. A new share reads its own binding record. |
| `LoseWrite`, `CompleteEffect` | `workflow/runtime.ts` — `runScript`, `recordEffectResult` | A failed write leaves a host refusal for the durable recorder. A lost reply cannot replace the winning decision. |
| `Refuse` | `workflow/store.ts` — `pauseForToolChange` | The pending visit, comparison, pause and remaining budget commit together. A losing completion cannot overwrite the result. |
| `Enqueue`, `Record` | `workflow/runtime.ts` — `notifyToolPause` | Send and acknowledgement are separate. A retry uses the same identity. A late send checks the audit before composing the message. |
| `Escalate`, `Approve` | `workflow/store.ts` — `applyToolReadmission` | Record a proposed revision or a portal request under the run lock. |
| `Probe`, `Crash` | `workflow/service.ts` — `readmitWorkflow` | Two callers can observe the same pause. They can lose their capture or see an outdated proposal. |
| `ParentChanged`, `Readmit` | `workflow/service.ts` — `readmitWorkflow`, `workflow/store.ts` — `applyToolReadmission` | Intersect tool identities with the immediate parent's grant. Compare that grant again under the parent row lock. |
| `OwnerChanged`, `Readmit` | `workflow/store.ts` — `applyToolReadmission` | Check ownership and request identity under lock. Replace the effective grant, append the audit and restore the clock together. |
| `Manual`, `Resume`, `Clock` | `workflow/store.ts` — `setRunPaused`, `expireRun` | A queued expiration cannot spend frozen time. Ordinary pauses keep their clock and cannot resume a tool pause. |
| `Route`, `Handoff`, `CAN` | `workflow/runtime.ts` — `collect`, `workflow/controller/index.ts` — `continueAsNew` | A frozen collector sees a pause. Wakes count toward its normal continuation. Only the live controller understands the retry. |
| `Retry`, `Enter` | `workflow/controller/index.ts` — `controlRun`, `workflow/runtime.ts` — `enterNodeActivity` | Keep predecessor and route. Reserve a new ordinal without charging the interrupted visit against either limit. |
| `Readmit`, `PausedCollect`, `PausedDeadlines` | `workflow/controller/index.ts` — `pausedPass` | `ToolSpec` disables ordinary resume and assumes the grant transaction supplies permission. A pending branch can still time out. |

## Bounds and negative controls

Two visits hold one executor share. Either can finish, lose its write or report a refusal.
The first refusal creates the pause. Its sibling can join it or finish without replay.
Two callers can capture two successive portal requests. Each visit has one retry and the run has two budget ticks.
Failed calls can stutter. A successful enqueue can lose its acknowledgement. A repeated delivery uses the recipient's message deduplication.
`End` includes cancellation or deletion. It can win before either database transaction.

| Fault | Promise broken |
|---|---|
| `old` | A frozen collector must not pass a refusal to the ordinary route selector. |
| `duplicate`, `drop` | Bind deliveries to the pause ID and acknowledge only an accepted message. |
| `drain`, `cut`, `cache` | Wait for pending users before replacing the grant. Wait for cut owners to release. Discard an old cached record. |
| `discard`, `cas` | Do not acknowledge an uncommitted result or let a late completion replace a refusal. |
| `parent`, `widen` | Reject a changed parent grant. A coordinator-only tool must stay out of a nested grant. |
| `clock` | Frozen run time |
| `consent` | Owner approval for changed behavior |
| `stale` | No refresh after ownership loss |
| `proposal` | Only the current portal request can commit |
| `audit` | Ordinary resume cannot release a tool pause without an audit. |
| `limit` | Count the previous interruption before applying the visit limit. |
| `mut.ch4-pinned` | The next controller understands retry |

`wit.tools-retry` reaches a notified, approved retry after both workers captured state. Its sibling succeeded.
`wit.tools-both` reaches two retries under one grant and a delayed notification.
`wit.ch4-moves` reaches a transition from a frozen controller.
The checks assume stable recipient deduplication for the delivery window. They do not prove delivery when the coordinator cannot act.
The model does not parse schemas, reason about changes in business meaning, or simulate tool side effects.
It does not decide which tools can trigger the pause. A changed or removed platform tool never pauses an agent step, because the grant of an agent step is read without them (`workflow/tool-policy.ts` — `withoutPlatformTools`).
`WfExecShare` covers same-grant serialization and cleanup. This model covers the grant boundary, not native cleanup internals or multiple successive upgrades.
The PostgreSQL and worker cases exercise those boundaries separately.

## Component model extensions

In addition to `WfToolReadmission`, two component models cover their own state spaces for the code in this change (`WfAgent` is unchanged; agent tool refusal is a known gap):

| Component model | Added actions | Code | Directed cases |
|---|---|---|---|
| `WfGraph` | `Admit` (monotone `nextOrd` separate from `steps`; reads run status before enforcing `Limit`), `Decide` (`tool_changed`, guarded by `~runDue`), `RunDeadline` (frozen while `toolPaused`, ordinary pause unchanged), `PausedWakes` (`not_due` while `toolPaused`), `Readmit` (guarded by `~stopReq`), `Collect` (`retry_tools`), `RetryTools` (`steps` refund) | `workflow/controller/index.ts:637-649, 916-926`, `workflow/runtime.ts:2898`, `workflow/store.ts:5612, 5619-5620, 5694, 9148` | `tools.graph-linear`, `tools.graph-par`, `tools.graph-catchf`, `tools.graph-no-refund`, `tools.graph-routes-error`, `tools.graph-clock-runs`, `tools.graph-readmit-stopped`, `tools.graph-limit-paused`, `wit.tools-graph-retry`, `wit.tools-graph-deadline-wake`, `wit.tools-graph-stop-before-readmit`, `wit.tools-graph-pause-at-limit`, `wit.tools-graph-par-retry` |
| `WfExecShare` | `Open` (`draining` wait on differing `shareKey`, records `drainWaited`), `DrainWake` (re-check barrier, re-read share, records `drainWoke`), `Leave` and `Shutdown` (`woken` signal), `Prop_DrainingServed` | `session-manager.ts:6552-6568, 6761, 5813` | `tools.exec-drain-safety`, `tools.exec-drain-two`, `tools.exec-drain-abort`, `tools.exec-drain-shutdown`, `tools.exec-no-drain`, `wit.tools-exec-replace`, `wit.tools-exec-shutdown` |
