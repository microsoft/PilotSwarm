# Correspondence of batch es1 (issue #594, orchestration 1.0.89)

Batch `es1` extends `OwnedRetry.tla` with the end of a session that was told to
end (done, cancel or delete) and waits for its children. It extends `TurnLoop.tla`
with what that command does to the queue. The base is main
`30def7c3`. Orchestration 1.0.89 is changed in place: no release tag holds it.

Before, the model had a shutdown that never ended and that nothing changed. So it
could not show the defect: a message ends the agent wait and leaves the flag, the
owed retry is skipped, and the next failed turn meets it at a continue-as-new.

## Model to code

Code is in `packages/sdk/src/orchestration/`. The table names functions, because the code carries `TLA+:` comments.

| Model action | Code | `TLA+:` comment |
|---|---|---|
| `BeginShutdown` (`OwnedRetry`) | `agents.ts` `beginGracefulShutdown`: the poll replaces the armed timer; with no live child the session ends at once. `queue.ts` `dropQueuedMessages`: a queued message leaves the queue and is reported | `dropQueuedMessages` |
| `EndCommand` (`TurnLoop`) | `queue.ts` `dropQueuedMessages`, right after the command and at the start of a pass. Withdrawn inputs are recorded as cancelled, the others are reported, and other items stay | `dropQueuedMessages` |
| `Drain` while `ending` (`TurnLoop`) | `queue.ts` `drain` and the sweep: a withdrawn arrival is recorded as cancelled, any other one is reported | as `MessageDropped` |
| `MessageDropped` | `queue.ts` `drain` and `sweepMessagesBeforePromptDispatch`: `reportUnstoredItems` with the reason `session-ending` | at the four calls |
| `TakesMessage` | `queue.ts` `shutdownPollGoesFirst`, before each dequeue of `drain` and of the sweep: with a due poll, or with no poll timer, the pass ends | `shutdownPollGoesFirst` |
| `ShutdownPoll` | `queue.ts` `shutdownPollGoesFirst`, `decide`, and `turn.ts` `processTimer`, case `agent-poll`: the session ends, or the next poll is armed | `drain`, `decide` |
| `ShutdownDeadline` | `turn.ts` `processTimer`: `finalizePendingShutdown` at the deadline | `processTimer` |
| `LastUpdate` | `queue.ts` `drain` and the sweep: `maybeResolveAgentWaitCompletion` ends the session, and the pass returns | at both returns |
| `StaleStart` | `runtime.ts` `runLoop`, before the loop | `runLoop` |
| `TurnMayStart` | `queue.ts` `decide`: the return while `pendingShutdown` is set, also after the pre-dispatch sweep | `decide` (as `ShutdownPoll`) |
| `MessageQueued`, `ModelSwitch` | Any number of queued messages and switches. `lifecycle.ts` `captureModelSwitchInterruptedTimer`, case `agent-poll`: the timer goes, the wait stays | none (not changed) |
| `DeadlinePasses` | The clock. The poll is due then at the latest: `turn.ts` arms it so, and `runtime.ts` `restoreActiveTimer` restores it so | `restoreActiveTimer` |
| `PollFires`, `KidsEnd` | The poll's timer, a child session | none (environment) |
| `OtherFails` | `turn.ts` `handleGenericRetry`; `lost` is the `IntakeInvariantError` of `versionedContinueAsNew` | none (not changed) |
| `PromptArrives`, `ShutdownRule = "before"` | `drain` at `30def7c3` and in `orchestration_1_0_88/`: the agent wait ends, the flag stays | none (earlier code) |
| `InitStale` | The input that 1.0.88 hands over: `pendingShutdown` without its agent wait, or with it and no poll timer | none (start state) |

## Promises

| Name | Promise |
|---|---|
| `Inv_NeverLost`, `Inv_InterruptedKeepsSession` | A failed turn never costs the session its life |
| `Inv_NoTurnInShutdown` | A session that was told to end starts no turn |
| `Inv_EndsAsAsked` | It ends as asked, never as failed |
| `Inv_EndedStays` | A session that said it has ended does not go on |
| `Inv_NothingTakenLate` | After the deadline it takes no more message |
| `Inv_DropReported` | A sender always learns that a message was not delivered |
| `Inv_NoneLeftQueued` | No message is left in the queue of a session that waits to end |
| `InputAccounting` (`TurnLoop`) | Each input has exactly one outcome, also when the command finds it in the queue |
| `TimerAccounting` (`TurnLoop`) | The command removes no timer item |
| `NoneQueuedAtEnd`, `WithdrawnNotRefused` (`TurnLoop`) | No input waits for a turn any more, and a withdrawn one is not reported as undelivered |
| `SettledOrEnding` (`TurnLoop`) | Every input gets its outcome |
| `Prop_ShutdownEnds` | A session that took the command ends |
| `Prop_RetryOrEnd` | An owed retry is sent, or the session ends |

## Result

SANY and TLC 2.19 (`tla2tools.jar` v1.7.4, OpenJDK 21, `-workers 2`, `-Xmx2g`) on 2026-12-24 and 2026-12-25.
All 60 `OwnedRetry` cases ran, because each case has the new constants: 60 of 60 as expected.
All 12 `TurnLoop` cases ran, for the same reason: 12 of 12 as expected.
No other module of the folder changed, so its cases did not run.

| Group | Cases | Result |
|---|---|---|
| Earlier cases (`so3`, `tf1`, `ex1`) | 35 | As expected |
| `or.end-safety-wait`, `-safety-agent`, `-live-wait`, `-live-agent`, `-stale` | 5 | PASS: 4,604, 4,604, 4,216, 4,216 and 1,172 distinct states |
| `comparison.or-594-two-retries` | 1 | Safety, the issue's sequence: a turn fails, the command comes, a message interrupts, another turn runs and fails, the session is lost |
| `comparison.or-594-two-retries-queued`, `-deadline-fails`, `-revived` | 3 | Safety: the same loss from a prompt queued before the command; a failed end; a session that goes on after its end |
| `comparison.or-594-stranded`, `-unsettled`, `-stale` | 3 | Liveness: the retry is never sent; the shutdown never ends; the same from a start state of 1.0.88 |
| `fault.or-*` of this batch | 10 | Each breaks its own promise. `fault.or-switch-before-poll` and `fault.or-message-before-due-poll` are earlier versions of this fix: a stream of model switches, or of any messages, holds the deadline back. `fault.or-poll-after-deadline` is a poll that a slow continue-as-new moved |
| `wit.or-end-with-retry` | 1 | The session ends at its deadline with a retry owed, a message dropped, a model switch, and a child that still runs |
| `wit.or-stale-retry-sent`, `wit.or-live-start-ends` | 2 | Both start states of 1.0.88 reach their end |
| Earlier `TurnLoop` cases | 5 | As expected, with the state counts of the unchanged behavior: 3,470, 4,130 and 848 for the three PASS cases |
| `loop.end-mixed`, `loop.end-bootstrap` | 2 | PASS: 4,956 and 5,676 distinct states |
| `fault.end-lost`, `-twice`, `-timer`, `-kept` | 4 | Each breaks its own promise: an input is lost, has two outcomes, stays in the queue, or a timer goes |
| `wit.end-mixed` | 1 | The command finds a withdrawn input, another input and a timer in the queue |

The 35 earlier `OwnedRetry` cases use the fixed rule, but for the two that compare with 1.0.82 and 1.0.87.

## Not modelled

- Time. The model says that the deadline comes, not when. A regression test checks 60 to 66 seconds.
- A second command, its answer, and the text of any answer. Regression tests check them.
- A message that is queued when the session ends at once. A regression test checks it.
- How many writes the records take, and how long. A regression test has twelve withdrawn prompts and a slow store.
- The regeneration pipeline, and the timer of a failing Workflow intake write. Regression tests check that they do not hold the poll back. The model has the messages that are taken while such a write waits.
- The delete of the session and its descendants. As in batch `ex1`, no model covers `cancelSession`.
- More than two failed turns in one run.
