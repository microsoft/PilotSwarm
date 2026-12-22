# Correspondence: issue #584, the visit of a turn and the turn that a gate refuses

Binds `WfTurnVisit.tla` to the code of the pull request for issue #584 (session orchestration 1.0.89, CMS migration 0113).
Paths are under `packages/sdk/src/`.

## Actions

| Model | Code |
|---|---|
| `Admit`, `Decide` | `workflow/store.ts` `enterNode`, `completeAgentNode` (and the deadline). `WfContinuedSession` models them in detail. |
| `Send`, `SendAgain` | `workflow/agent-host.ts` sends the visit's prompt with its id. `Arrive` is `orchestration/queue.ts` `drain`: the waiting updates go into the arriving prompt, and a gate's wait of a refused turn ends. |
| `Report` | `orchestration/lifecycle.ts` `bufferChildUpdate`. A parked digest becomes a live one with the new update. |
| `WaitEnds`, `TakeWait` | `orchestration/turn.ts` `processTimer`, `wait`. |
| `TakeOwed` | `orchestration/queue.ts` `decide`, the dispatch of `ownedRetry`. |
| `TakeQueued` | `orchestration/queue.ts` `decide`, a FIFO prompt and `collectMergeablePrompts`. |
| `TakeReports` | `orchestration/queue.ts` `processPendingChildDigest`. |
| `gated`, `GateOpens` | `orchestration/state.ts` `gateHoldsTurn`; `queue.ts` `fireActiveTimer` and the provider wake in `drain`; `lifecycle.ts` `endWorkspaceWait` and the model switch. |
| `Refuse` | `session-proxy.ts` `withWorkflowStep`; `orchestration/turn.ts` `keepRefusedTurn`. |
| `Start` | `session-proxy.ts` `runTurn`, turn start; `cms.ts` `turnStart`; migration 0113 `cms_turn_start`. One transaction. |
| `Bind`, `NotRun` | `workflow/store.ts` `readTurnVisit`; `session-proxy.ts` `decidedAtAdmission`; `orchestration/turn.ts`, the `stopped` result with `notRun`. |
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
| `tv.fix-safety` | PASS | PASS, 4,321,149 generated, 1,944,390 distinct states |
| `tv.fix-again` | PASS | PASS, 505,437 / 229,979 |
| `tv.fix-live` | PASS | PASS, 51,753 / 26,201 |
| `tv.old-report-behind-prompt` | safety | `Inv_LiveCycleTurnRuns` violated: the defect of the issue |
| `tv.old-known-id` | safety | `Inv_LiveCycleTurnRuns` violated: path (b) of the issue |
| `tv.old-gate-task` | safety | `Inv_TaskNotLost` violated: path (a) of the issue |
| `tv.old-gate-report` | safety | `Inv_ReportOnce` violated |
| `tv.limit-older-worker` | safety | `Inv_LiveCycleTurnRuns` violated: an older worker during a roll-out |
| `tv.fault-store-last`, `tv.fault-store-after` | safety | `Inv_LiveCycleTurnRuns` violated |
| `tv.fault-join` | safety | `Inv_NoExpiredTask` violated |
| `tv.fault-drop-reports` | safety | `Inv_ReportOnce` violated |
| `tv.fault-restart-reports` | safety | `Inv_NoSpin` violated |
| `tv.wit-hard-paths` | reached | `W_HardPaths` reached |

14 of 14 as expected. The cases of `WfContinuedSession` and `WfBranchContinuedSession` were not run: their modules and settings did not change, and this change does not touch the code that they model.
