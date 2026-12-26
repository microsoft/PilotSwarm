# Correspondence: issue #584, the visit of a turn and the turn that a gate refuses

Binds `WfTurnVisit.tla` to the code of the pull request for issue #584 (session orchestration 1.0.89, CMS migration 0113).
Paths are under `packages/sdk/src/`.

## Actions

| Model | Code |
|---|---|
| `Admit`, `Decide` | `workflow/store.ts` `enterNode`, `completeAgentNode` (and the deadline). `WfContinuedSession` models them in detail. |
| `Send`, `SendAgain` | `workflow/agent-host.ts` sends the visit's prompt with its id. `Arrive` is `orchestration/queue.ts` `drain`: the waiting updates go into the arriving prompt (given-back ones do not), and a gate's wait of a refused turn ends. `copyKnown` is `duplicateClientMessageIds`: the ids of the owed turn and of every queued prompt are known. |
| `Arrive` at a full queue | `queue.ts` `reportUnstoredItems`; `workflow-turn-failure.ts` `oweWorkflowPromptLoss`. |
| `ReportLoss`, `ReportFails` | `workflow-turn-failure.ts` `settleWorkflowPromptLoss`, the activity `reportWorkflowAgentTurnFailure` with `undelivered`, and `queue.ts` `promptLossReportFirst`, `dequeueOrReportPromptLoss`: the report's own timer. `drain` compares it with every other deadline of the session: the armed timer, the reports' window and the intake's write. `reportDuePromptLoss` makes a due report before each pass of `drain` and before the sweep that precedes a prompt's dispatch. Each takes at most 50 messages. This is the fairness that `LiveSpec` gives `ReportLoss`. |
| `ReportDecides` | `workflow/agent-turn-failure.ts` `reportWorkflowAgentTurnFailure` with `undelivered`; `workflow/store.ts` `completeNode` with `unlessStartedIn`: the check and the decision under the session row's lock, which turn start takes too. |
| `Regenerate`, `pack` | `lifecycle.ts` `advanceRegenPipeline` (the flip) with any owed turn, refused or failed, and `state.epochBootstrap`; `turn.ts` sends it before the turn's own note until the epoch is proven. |
| `Report` | `orchestration/lifecycle.ts` `bufferChildUpdate`. Given-back updates stay apart from the new one. |
| `WaitEnds`, `TakeWait` | `orchestration/turn.ts` `processTimer`, `wait`. |
| `returned`, `Took`, `Begin` | `state.returnedChildDigest`; `lifecycle.ts` `returnChildDigest`, and `takeReturnedChildDigest`, called by `turn.ts` `processPrompt` for every turn that starts. |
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
| `tv.fix-safety` | PASS | PASS, 4,091,275 generated, 1,870,836 distinct states |
| `tv.fix-again` | PASS | PASS, 389,594 / 189,803 |
| `tv.fix-live` | PASS | PASS, 49,934 / 25,135 |
| `tv.fix-schedule` | PASS | PASS, 349,067 / 176,226 |
| `tv.fix-full-queue` | PASS | PASS, 172,131 / 73,463, with `Prop_TaskReachesModel` |
| `tv.fix-two-reports` | PASS | PASS, 577,521 / 305,153 |
| `tv.fix-regeneration` | PASS | PASS, 122,126 / 61,807 |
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
| `tv.fault-queued-leaves-returned`, `tv.fault-update-joins-returned` | safety | `Inv_RunningTurnTakesReports` violated |
| `tv.fault-late-ends-schedule` | safety | `Inv_LiveScheduleKept` violated |
| `tv.fault-silent-loss` | safety | `Inv_TaskNotLost` violated |
| `tv.fault-report-without-timer` | liveness | `Prop_TaskReachesModel` violated |
| `tv.fault-report-reads-first` | safety | `Inv_LossReportSparesStarted` violated |
| `tv.fault-copy-of-waiting` | safety | `Inv_OneCopyWaits` violated |
| `tv.fault-package-in-turn`, `tv.fault-package-refused-only` | safety | `Inv_PackageDelivered` violated |
| `tv.wit-hard-paths`, `-2`, `-3`, `tv.wit-slow-report` | reached | each witness reached |

31 of 31 as expected. The nine faults from `queued-leaves-returned` on, in this table, are behaviors of earlier versions of this change. The cases of `WfContinuedSession` and `WfBranchContinuedSession` were not run: their modules and settings did not change.

Not modelled: the lengths of the waits, the intake's write, and what a report says (its status, its length). A report is a token here: it is told or not. Tests cover them, in `test/local/workflow-refused-turn-session.test.js`: the earlier deadline, the settled status of an agent wait, the preview of a given-back result, and a result that comes twice.

The stored write itself, with stale, overlapping and repeated turn starts, is in `../../session-consistency/TurnConsistency.tla` (`TStart`, `Visit`).
