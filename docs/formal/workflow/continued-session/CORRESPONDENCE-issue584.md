# Correspondence: issue #584, the visit of a turn and the turn that a gate refuses

Binds `WfTurnVisit.tla` to the code of the pull request for issue #584 (session orchestration 1.0.89, CMS migration 0113).
Paths are under `packages/sdk/src/`.

## Actions

| Model | Code |
|---|---|
| `Admit`, `Decide` | `workflow/store.ts` `enterNode`, `completeAgentNode` (and the deadline). `WfContinuedSession` models them in detail. |
| `Send`, `SendAgain` | `workflow/agent-host.ts` sends the visit's prompt with its id. `Arrive` is `orchestration/queue.ts` `drain`: the waiting updates go into the arriving prompt (parked ones do not), and a gate's wait of a refused turn ends. `copyKnown` is `duplicateClientMessageIds`: the ids of the owed turn and of every queued prompt are known. |
| `Arrive` at a full queue, `ReportLoss` | `queue.ts` `reportUnstoredItems`; `workflow-turn-failure.ts` `oweWorkflowPromptLoss`, `settleWorkflowTurnFailure`; `workflow/agent-turn-failure.ts` with `undelivered` (`v \in begun` is `readStoredTurnVisit`). |
| `Regenerate`, `pack` | `lifecycle.ts` `advanceRegenPipeline` (the flip), `state.epochBootstrap`; `turn.ts` sends it before the turn's own note until the epoch is proven. |
| `Report` | `orchestration/lifecycle.ts` `bufferChildUpdate`. A parked digest becomes a live one with the new update. |
| `WaitEnds`, `TakeWait` | `orchestration/turn.ts` `processTimer`, `wait`. |
| `Takes`, `Unpark`, `With` | `lifecycle.ts` `takeParkedChildDigest`, called by `turn.ts` `processPrompt` for every turn that starts. |
| `TakeOwed` | `orchestration/queue.ts` `decide`, the dispatch of `ownedRetry`. |
| `TakeQueued` | `orchestration/queue.ts` `decide`, a FIFO prompt and `collectMergeablePrompts`. |
| `TakeReports` | `orchestration/queue.ts` `processPendingChildDigest`. |
| `gated`, `GateOpens` | `orchestration/state.ts` `gateHoldsTurn`; `queue.ts` `fireActiveTimer` and the provider wake in `drain`; `lifecycle.ts` `endWorkspaceWait` and the model switch. |
| `Refuse` | `session-proxy.ts` `withWorkflowStep`; `orchestration/turn.ts` `keepRefusedTurn`. |
| `Start` | `session-proxy.ts` `runTurn`, turn start; `cms.ts` `turnStart`; migration 0113 `cms_turn_start`. One transaction. |
| `Bind`, `NotRun` | `workflow/store.ts` `readTurnVisit`; `session-proxy.ts` `decidedAtAdmission`; `orchestration/turn.ts`, the `stopped` result with `notRun`. |
| `LateTurn`, `sched` | `session-proxy.ts` `readLaterVisitStarted`, `resetsWorkflowSchedule`: a stopped turn adds the schedule cancel only when no later visit has started. |
| `Finish`, `Fail` | The turn's commit; a thrown or returned error and `ownedRetryOverrides` (`OwnedRetry.tla`). |

## Values

| Model | Code |
|---|---|
| `stored` | `sessions.workflow_turn_visit` |
| The order of visits (a number) | `cms_workflow_newest_visit`: the outer parallel ordinal, then the visit's ordinal |
| `Split` | `orchestration/utils.ts` `extractPromptSystemContext` takes a prompt that starts with `[SYSTEM:` and ends with `]` for a note |
| `Workers = "old"` | `readTurnVisit` before this change: the newest `user.message` or `system.message` record that names a visit |
| `Hold = "drop"` | `stashBudgetRefusedPrompt` before this change, for a prompt that starts with `[SYSTEM:` |

## Results (TLC 2.19, JDK 21, two workers, 2026-12-22)

| Case | Expected | Result |
|---|---|---|
| `tv.fix-safety` | PASS | PASS, 3,812,533 generated, 1,711,599 distinct states |
| `tv.fix-again` | PASS | PASS, 384,157 / 187,112 |
| `tv.fix-live` | PASS | PASS, 49,196 / 24,734 |
| `tv.fix-schedule` | PASS | PASS, 349,067 / 176,226 |
| `tv.fix-full-queue` | PASS | PASS, 121,120 / 59,506, with `Prop_TaskReachesModel` |
| `tv.fix-regeneration` | PASS | PASS, 120,112 / 60,921 |
| `tv.old-report-behind-prompt` | safety | `Inv_LiveCycleTurnRuns` violated: the defect of the issue |
| `tv.old-known-id` | safety | `Inv_LiveCycleTurnRuns` violated: path (b) of the issue |
| `tv.old-gate-task` | safety | `Inv_TaskNotLost` violated: path (a) of the issue |
| `tv.old-gate-report` | safety | `Inv_ReportOnce` violated |
| `tv.limit-older-worker` | safety | `Inv_LiveCycleTurnRuns` violated: an older worker during a roll-out |
| `tv.limit-older-worker-after` | reached | `W_NewWorkerDrops` reached: a new worker drops a turn of a cycle that an older worker started |
| `tv.fault-store-last`, `tv.fault-store-after` | safety | `Inv_LiveCycleTurnRuns` violated |
| `tv.fault-join` | safety | `Inv_NoExpiredTask` violated |
| `tv.fault-drop-reports` | safety | `Inv_ReportOnce` violated |
| `tv.fault-restart-reports` | safety | `Inv_NoSpin` violated |
| `tv.fault-queued-leaves-parked` | safety | `Inv_RunningTurnTakesReports` violated |
| `tv.fault-late-ends-schedule` | safety | `Inv_LiveScheduleKept` violated |
| `tv.fault-silent-loss` | safety | `Inv_TaskNotLost` violated |
| `tv.fault-copy-of-waiting` | safety | `Inv_OneCopyWaits` violated |
| `tv.fault-package-in-turn` | safety | `Inv_PackageDelivered` violated |
| `tv.wit-hard-paths`, `-2`, `-3` | reached | `W_HardPaths`, `W_HardPaths2`, `W_HardPaths3` reached |

25 of 25 as expected. The five faults from `queued-leaves-parked` to `package-in-turn` are the behavior of this change's first version. The cases of `WfContinuedSession` and `WfBranchContinuedSession` were not run: their modules and settings did not change.

The stored write itself, with stale, overlapping and repeated turn starts, is in `../../session-consistency/TurnConsistency.tla` (`TStart`, `Visit`).
