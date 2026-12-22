# Correspondence: batch gr1, a refused turn and a turn that is not run (issue #584)

Four models of this folder cover code that the change touches: `OwnedRetry`, `OpeningPrompt`, `DigestWindow` and `ChildDelivery`.

## OwnedRetry: the slot

`OwnedRetry.tla` gains the constant `Gate` and two actions. Paths are under `packages/sdk/src/orchestration/` (1.0.89).

| Model | Code |
|---|---|
| `GateRefuses`, `Gate = "keep"` | `turn.ts` `keepRefusedTurn` sets `state.ownedRetry` with `refused: true`, from what the attempt started with (`runtime.turnAttempt`). `holdForWorkspace` or the `wait` case then arms the gate's timer. |
| `GateRefuses`, `Gate = "drop"` | The code before: `stashBudgetRefusedPrompt` drops a prompt that starts with `[SYSTEM:`. |
| `gated` | `state.ts` `gateHoldsTurn`: the owed turn is a refused one and a gate's timer is armed. |
| `GateWaitEnds` | `queue.ts` `fireActiveTimer`, an arriving prompt or provider wake in `drain`; `lifecycle.ts` `endWorkspaceWait`, `captureModelSwitchInterruptedTimer`. |
| `DrainForRetry`, `DispatchRetry` need `~gated` | `queue.ts` `drain` (the owed-retry branch) and `decide` (`gateHoldsTurn` returns before every dispatch but a queued tool action). |
| `ContinueAsNew` keeps `owed` and `gated` | `lifecycle.ts` `versionedContinueAsNew` carries `ownedRetry` and `activeTimerState` with its gate. |

| Case | Expected | Result (TLC 2.19) |
|---|---|---|
| `or.gate-safety-wait` | PASS | 15,999 generated, 4,488 distinct states |
| `or.gate-safety-agent` | PASS | 16,023 / 4,496 |
| `or.gate-live-wait` | PASS | 848 / 394 (`Prop_RetryDispatched`, `Prop_WaitResumes`) |
| `comparison.or-gate-1-0-88` | safety | `Inv_RetryNotLost` violated |
| `fault.or-gate-other-first` | safety | `Inv_RetryFirst` violated |
| `wit.or-gate-refused-retry` | reached | `W_NoGatedCan` reached |

Not modelled: a graceful shutdown that starts while a turn is refused (nothing is dispatched during it), and a queued tool action, which runs no turn.

A second provider wake while the refused turn is owed starts no turn (`queue.ts` `drain`). It is not a separate step here: it changes nothing after the first.

## OpeningPrompt: the record of a refused opening prompt

New constants `Keep` and `MaxKeep`, and the action `KeepRefused`. The earlier cases have `Keep = FALSE`.

| Model | Code |
|---|---|
| `KeepRefused` | `turn.ts` `keepRefusedTurn`: no record is written, the turn is owed with its bootstrap flag, and `promptRecorded` is kept or set from the refusal's result (`session-proxy.ts` `withOpeningRecord`). |
| `Attempt` after it | `queue.ts` `decide` starts the owed turn; its turn start records the prompt unless the bit is set. |

| Case | Expected | Result |
|---|---|---|
| `op.keep` | PASS | 79,400 generated, 40,517 distinct states |
| `fault.op-keep-forgets-bit` | safety | `AtMostOnce` violated |
| `fault.op-keep-records` | safety | `AtMostOnce` violated |
| `wit.op-kept-records`, `wit.op-kept-skips` | reached | reached |

## DigestWindow and ChildDelivery: an update that is given back

New constants `MaxSkip` (`DigestWindow`) and `NotRun` (`ChildDelivery`). The earlier cases have `0` and `"none"`.

| Model | Code |
|---|---|
| `SkipPrompt`, `SkipDigestTurn`, `SkipDigest` | `turn.ts`, the `stopped` result with `notRun`: `restorePendingChildDigest(…, parked: true)`. |
| `parked` | `state.pendingChildDigest.parked`. `queue.ts` `childDigestWindowOpen` and `nextTimerCandidate` leave it out. |
| `Update`, `Receive` clear `parked` | `lifecycle.ts` `bufferChildUpdate`. |
| `Prompt`, `Attach` leave a parked entry | `queue.ts` `drain`: a prompt that arrives takes only a live digest. |
| `Dispatch`, `OtherTurn`, `NextTurn` | `lifecycle.ts` `takeParkedChildDigest`, for every turn that starts. `Told` is its `untold` list. |

| Case | Expected | Result |
|---|---|---|
| `dw.not-run` | PASS | 247,726 generated, 93,541 distinct states |
| `fault.dw-park-opens-window` | safety | `Inv_ParkedStartsNoTurn` violated |
| `fault.dw-queued-leaves-parked` | safety | `Inv_RunningTurnTakesParked` violated |
| `wit.dw-parked-taken` | reached | reached |
| `child.not-run-prompt` | PASS | 43 / 29 |
| `child.not-run-digest` | PASS | 25 / 21, with `SentReachesModel` |
| `comparison.child-not-run-prompt-drop`, `comparison.child-not-run-digest-drop` | safety | `DigestAccounted` violated: the code before |
| `wit.child-parked-turn` | reached | reached |

The earlier cases of the three models were run again on both commits: 37 of 37 as expected, and each case that passes has the state count that it had before.
