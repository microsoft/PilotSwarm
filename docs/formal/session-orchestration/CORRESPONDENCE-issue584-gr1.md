# Correspondence: batch gr1, a refused turn in the owed-retry slot (issue #584)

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
