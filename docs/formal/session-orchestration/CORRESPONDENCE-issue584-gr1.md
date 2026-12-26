# Correspondence: batch gr1, a refused turn and a turn that is not run (issue #584)

Six models of this folder cover code that the change touches: `OwnedRetry`, `OpeningPrompt`, `DigestWindow`, `ChildDelivery`, `DeliveryIdentity` and `CarriedGiveBack`.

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

New constants `MaxSkip` (`DigestWindow`) and `NotRun` (`ChildDelivery`). The earlier cases have `0` and `"none"`. Both models have one sub-agent. Two sub-agents, and an update that comes between the give-back and the next turn, are in `WfTurnVisit.tla`.

| Model | Code |
|---|---|
| `SkipPrompt`, `SkipDigestTurn`, `SkipDigest` | `turn.ts`, the `stopped` result with `notRun`: `lifecycle.ts` `returnChildDigest`. |
| `ret`, `returned` | `state.returnedChildDigest`, apart from `pendingChildDigest`: it opens no window, starts no turn, and no update joins it. |
| `Dispatch`, `DigestTurn`, `OtherTurn`, `NextTurn` | `lifecycle.ts` `takeReturnedChildDigest`, for every turn that starts. `Told` is its `untold` list. |

| Case | Expected | Result |
|---|---|---|
| `dw.not-run` | PASS | 238,020 generated, 87,390 distinct states |
| `fault.dw-returned-opens-window` | safety | `Inv_ReturnedStartsNoTurn` violated |
| `fault.dw-queued-leaves-returned` | safety | `Inv_RunningTurnTakesReturned` violated |
| `wit.dw-returned-taken` | reached | reached |
| `child.not-run-prompt` | PASS | 44 / 29 |
| `child.not-run-digest` | PASS | 26 / 21, with `SentReachesModel` |
| `comparison.child-not-run-prompt-drop`, `comparison.child-not-run-digest-drop` | safety | `DigestAccounted` violated: the code before |
| `wit.child-returned-turn` | reached | reached |

## DeliveryIdentity: a copy of a prompt that still waits

New constant `Queue`, and the action `Run`. The earlier cases have `"none"`.

| Model | Code |
|---|---|
| `duplicate` with `Queue = "waiting-known"` | `queue.ts` `duplicateClientMessageIds`: the recent ids, the ids of the owed turn, and the ids of every queued prompt. |
| `waiting`, `Run` | An admitted prompt waits in the queue or in `ownedRetry` for any time, then runs. |

| Case | Expected | Result |
|---|---|---|
| `delivery.waiting-known` | PASS | 527 generated, 297 distinct states, `NoCopyBehindWaiting` with 20 other ids between |
| `comparison.delivery-recent-only` | safety | `NoCopyBehindWaiting` violated: 1.0.88 |
| `wit.delivery-rerun` | reached | The known limit stays: an id that has run and left the window is admitted again. |

## CarriedGiveBack: a digest with no room on its prompt

New constant `SideKey` and the variable `side`. The earlier cases have `FALSE`: the marker is dropped (`cg.marker-size`).

| Model | Code |
|---|---|
| `DrainPrompt` with `SideKey` | `queue.ts` `markCarriedWork`: `state.queuedChildDigests` under the item's `carriedChildDigestKey`. |
| `Md` | `queue.ts` `queuedChildDigestOf`. |
| `DropSide` in `Dispatch`, `LateCancel`, `PassCancel` | `queue.ts` `takeQueuedChildDigest`, at dispatch and merge, at a late cancel, and at a give-back in the same pass. |
| `ContinueAsNew` keeps `side` | `lifecycle.ts` `buildContinueInput`. |

| Case | Expected | Result |
|---|---|---|
| `cg.side-key` | PASS | 206,367 / 59,222: nothing lost, told twice or left behind |
| `cg.side-key-same-pass` | PASS | 224,981 / 60,302 |
| `fault.cg-can-drops-side` | safety | `Inv_SideFound` violated |
| `fault.cg-dispatch-leaves-side` | safety | `Inv_SideHasPrompt` violated |
| `wit.cg-side-after-can` | reached | A kept digest crosses a continue-as-new, and a cancel gives it back. |

A rehydration notice with no room is still dropped, as before (`cg.marker-size-notice`).

The earlier cases of the five models after `OwnedRetry` were run on both commits. Each case that passes has the state count that it had before.
