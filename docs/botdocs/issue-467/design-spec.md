# Design Specification: Background Commands Holding Turns Open (#467, #625)

**Status:** Proposed · **Base:** `origin/main` (`25f8b38983`) · **Issues:** #467, #625

## Summary

A turn cannot suspend while an attached background command or a running native task is active.
Today, a wait call during such work locks out tools, blocks Stop, and hijacks completion, while a forgotten command holds the turn open silently.
This fix refuses waits during turn-holding work, drops stale waits on new steps, keeps the row running, reminds once at 15 minutes, and bounds abort.

## Background

A single session turn runs one model loop inside the Copilot runtime and ends when that runtime emits `session.idle`.
The worker tracks pending turn-ending actions in memory and updates the session row in the catalog database.

| Name | Meaning |
|---|---|
| Turn-holding task | An attached `shell` task (`status: "running"`, not detached) or a native `agent` task (`status: "running"`). |
| `pendingActions` | Per-turn queue of turn-ending actions (`wait`, `signal_wait`, `wait_for_agents`, `input_required`) applied at `session.idle`. |
| `assistant.idle` | Runtime event sent when the model stops calling tools, even if an attached background command still runs. |
| `session.idle` | Runtime event sent only after both the model and every attached background command have finished. |
| Inactivity check | Worker timer (default 5 minutes) that probes the runtime task list during silence to detect a wedged runtime. |

## Repro

### Scenario A: Wait called while an attached command runs (#467)

A user asks the agent to run a 35-second build with default `initial_wait` (30 seconds).
The user observes a stuck session where Stop fails, later control tools fail, and the final answer is replaced by an unwanted 60-second wait.

| Step | What happens | State after step |
|---|---|---|
| 1 | The agent runs `bash` (`sleep 35`, `initial_wait: 30`). At 30 seconds, the command moves to the background (`shell 0`, attached, `running`). | Turn open; `shell 0` holds `session.idle` back. |
| 2 | The agent calls `wait_on_worker` for 60 seconds. The handler stores `{ type: "wait", seconds: 60 }` and emits `session.wait_started`. | `pendingActions` holds `wait`; the session row changes to `waiting` and clears `active_turn_index`. |
| 3 | The agent writes a short line and stops. The runtime emits `assistant.idle` without `session.idle`. | Turn stays open; Stop and steer are refused with `no_turn`. |
| 4 | At 35 seconds, `shell 0` finishes. The runtime wakes the model inside the same turn. | `pendingActions` still holds the stale `wait`. |
| 5 | The agent calls `send_session_message` or `check_agents`. The guard refuses each call because `pendingActions` holds a terminal boundary. | Control and custom tools stay locked out; refusal returns a plain string (`success: true`). |
| 6 | The agent writes its final answer. The runtime emits `session.idle`. | `runTurn` pops the stale `wait` instead of returning `completed` (wrong). |

### Scenario B: Forgotten command holds a finished turn open (#625)

The agent starts a background command without calling any wait tool and forgets it after finishing its answer.
The user sees the final answer in chat, but the session stays busy for hours until the turn limit kills it as an error.

| Step | What happens | State after step |
|---|---|---|
| 1 | The agent starts `bash` (`find /`), which moves to the background as attached `shell 0`. | `shell 0` runs in the background. |
| 2 | The agent finishes other work and writes its final answer. The runtime emits `assistant.idle`, not `session.idle`. | Turn stays open; no reminder is sent. |
| 3 | Every 5 minutes, the inactivity check lists tasks, finds `shell 0`, and re-arms silently. | Zero log lines; new user messages wait in queue. |
| 4 | At `turnTimeoutMs`, the turn limit aborts the runtime without a timeout on `abort()` and cancels shells silently. | Turn fails with a timeout error; logs never name `shell 0` (wrong). |

## Why it happens

1. **No task check before storing a wait.** The six turn-ending wait tools (`wait`, `wait_on_worker`, `wait_for_signal`, `wait_for_any`, `wait_for_agents`, `ask_user`) push onto `pendingActions` without asking the runtime whether attached work holds `session.idle` back.
2. **Stale waits survive a new model step.** When `assistant.idle` arrives without `session.idle` and the runtime wakes the model for a new step, `pendingActions` still holds the old wait.
3. **Premature row state update.** The event callback writes `state: "waiting"` or `state: "input_required"` to the catalog row when the tool runs, before the turn ends. The catalog update clears `active_turn_index` for any state other than `running`, so Stop and steer find no active turn.
4. **Broad task filter in the inactivity check.** `backgroundTaskRuns` counts detached shells (`attachmentMode: "detached"`) and finished native tasks (`status: "idle"`), even though neither holds `session.idle` back.
5. **Silent wait and unbounded abort on guard expiry.** The inactivity check logs nothing when live work keeps a turn open and sends no reminder after `assistant.idle`. Guard teardown also awaits `copilotSession.abort()` with no deadline and logs no ended shell names.

## The fix

### Rule

Before storing a turn-ending wait, probe the runtime task list (5-second bound) and refuse with a failure result if any turn-holding task runs.
Drop stored wait actions if a new model step starts after `assistant.idle`.
Keep the catalog session row `running` until turn end.
Count only turn-holding tasks in the inactivity check and log each live check. Send one reminder 15 minutes after `assistant.idle`, bound `abort()` at 5 seconds, and log every ended command.

### Scenario A with the fix (#467)

| Step | What happens | State after step |
|---|---|---|
| 1 | The agent runs `bash` (`sleep 35`, `initial_wait: 30`). At 30 seconds, `shell 0` moves to the background. | Turn open; `shell 0` is attached and `running`. |
| 2 | **Changed:** The agent calls `wait_on_worker(60)`. The handler probes `rpc.tasks.list()` and finds `shell 0`. It refuses with `resultType: "failure"`, naming `shell 0`, its description, and run time. | Nothing is stored in `pendingActions`; no `session.wait_started` event is emitted; the session row stays `running` with `active_turn_index` intact. |
| 3 | The agent ends its step with a brief status line. Stop and steer still reach the turn because `active_turn_index` stays set. | Runtime emits `assistant.idle`; turn stays responsive. |
| 4 | At 35 seconds, `shell 0` finishes and wakes the model. | `pendingActions` is empty; all control and custom tools work. |
| 5 | The agent writes its final answer. The runtime emits `session.idle`. | `runTurn` returns `{ type: "completed" }` with the final answer (right). |

### Second path: task probe times out during a wait call

| Step | What happens | State after step |
|---|---|---|
| 1 | `shell 0` runs in the background. The agent calls `wait(60)`. | Turn open. |
| 2 | **Changed:** `rpc.tasks.list()` does not answer within 5 seconds. The worker logs a trace line and accepts the wait as today. | `pendingActions` holds `wait`; session row stays `running` so Stop still works. |
| 3 | The model finishes its step and `assistant.idle` fires. Later `shell 0` ends and the runtime emits `assistant.turn_start`. | **Changed:** The new step after `assistant.idle` drops the stale `wait` from `pendingActions` and logs the drop. |
| 4 | All tools work again. The agent writes its final answer and `session.idle` fires. | `runTurn` returns `{ type: "completed" }` (right). |

### Scenario B with the fix (#625)

| Step | What happens | State after step |
|---|---|---|
| 1 | The agent starts `bash` (`find /`), which moves to the background as attached `shell 0`. | `shell 0` runs in the background. |
| 2 | The agent writes its final answer. The runtime emits `assistant.idle`. | **Changed:** A 15-minute reminder timer is armed for this idle period. |
| 3 | At 5 and 10 minutes, the inactivity check finds `shell 0` running. | **Changed:** Each check writes one log line with id, description, and run time; no kill. |
| 4 | **Changed:** At 15 minutes after `assistant.idle`, the worker probes tasks, finds `shell 0` unreminded, records `shell 0` as reminded, and sends one `mode: "immediate"` message naming `shell 0`. | Agent wakes once to stop `shell 0` or leave it running. |
| 5a | If `shell 0` ends later by itself (or the agent calls `stop_bash`), `session.idle` fires. | `runTurn` returns `{ type: "completed" }` normally (right). |
| 5b | If the agent leaves `shell 0` running, no second reminder is sent for `shell 0`. At `turnTimeoutMs`, `abort()` is bounded to 5 seconds and teardown logs `shell 0` as ended. | Turn ends at the turn limit with `shell 0` named in the log (right). |

## What the fix does not cover

| Item | Reason and follow-up |
|---|---|
| Portal indicator for "waiting on background command" | Out of scope per owner brief (C.6). Track as a follow-up UI item. |
| Portal `TURN_CONTROL_ELIGIBILITY_END_EVENTS` disabling Stop/Steer buttons on live `session.wait_started` / `session.input_required_started` | Removing those events from `controller.js` breaks an existing unit test (`turn-control-controller.test.mjs`). Track as a follow-up with test update approval. |
| Converting `blockedAfterTurnBoundary` on all other tools to `resultType: "failure"` | An existing test (`non-canvas-control-tool-refusals.test.js`) explicitly asserts `typeof result === "string"` for `blockedAfterTurnBoundary`. New wait refusals return `resultType: "failure"`; converting `blockedAfterTurnBoundary` is a follow-up. |
| Stopping `session.wait_started` emission during the turn | Existing tests (`runtime-paths-real-model.test.js`, `wait-content-leak.test.js`) read both the tool-time and orchestration-time `session.wait_started` events. Event emission stays unchanged; only the premature catalog row update is removed. |
| Commands started outside the Copilot CLI task table | Only tasks reported by `rpc.tasks.list()` are visible to the worker. Example: a process forked by a custom worker tool outside `bash`. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Settle `runTurn` early on `assistant.idle` when `pendingActions` holds a wait | The Copilot runtime still owns the attached shell. When that shell exits, the runtime wakes the model in the same session and corrupts the next turn. |
| Kill background commands automatically after 15 or 30 minutes | Long builds and test suites routinely run past 15 minutes (preserved by #478). Only `turnTimeoutMs` is a hard limit. |
| Filter detached shells and idle tasks inside `backgroundTaskRuns` | `WORKSPACE_BUSY` (`set_session_workspace`, `load_agent`/`load_skill`) and teardown (`cancelBackgroundTasks`) must still see detached shells and idle tasks so folder changes and retries never race them. |
| Check the 15-minute reminder only inside the inactivity watchdog | A noisy command emitting `tool.shell_output` keeps resetting `lastEventAt`, so the inactivity watchdog would never fire and the reminder would never be sent. |

## Compatibility and risks

### Readers of `session.wait_started` and `session.input_required_started` during a turn

Removing only the mid-turn `catalog.updateSession` call in `session-proxy.ts` preserves every existing event. The catalog row stays `running` with `active_turn_index` intact until `completeTurnWriteback` runs at turn end.

| Surface | What it reads | What it shows now during a turn and at turn end |
|---|---|---|
| Portal (`packages/app/ui/core`) | Live `session.wait_started` and `session.input_required_started` events | Renders `[wait]` / `[input]` activity lines and sets `pendingQuestion` synchronously on `input_required_started`. Locally clears `acceptsTurnControl` on those events (follow-up). Reconciles to authoritative status at turn end. |
| Status (`listSessions` / `getSession`) | CMS `sessions` row and orchestration `customStatus` | Both show `running` while the turn is open, keeping `active_turn_index` intact so Stop and steer work. They change to `waiting` or `input_required` at turn end. |
| MCP (`packages/app/mcp`) | `ManagementClient` (`listSessions`, `getSession`, `stop_turn`, `steer_session_turn`) | Shows `running` during the turn and `waiting` / `input_required` at turn end. `stop_turn` and `steer_session_turn` now reach a turn held open after a wait call. |
| Workflow steps (`packages/sdk/src/workflow`) | Orchestration turn results and workflow store (not `wait_started` events; `ask_user` is refused in workflow subtrees) | Unchanged; transitions occur only after the child turn finishes. |

### Risks and mitigations

- **Reminder races and settlement:** Each reminder uses a per-run `SteerTurnState` (`reminderState`) with message-ID confirmation and event ordering. `session.idle` settles only after both `steer` and `reminderState` finish.
- **Parallel wait calls and Stop:** Every wait tool rechecks `hasTerminalTurnBoundary` and turn cancellation synchronously after its final `await`, preventing double boundaries or late events.
- **Unsettled abort handling:** A timed-out, rejected, or non-idle guard `abort()` marks `unsettledRun = true`. `session-proxy.ts` drops the warm session before snapshotting or reusing it.
- **Unchanged public API:** `ManagedSession` method signatures, public fields, tool schemas, events, SQL migrations, and orchestration versions stay unchanged.

### Component formal model (`TurnConsistency.tla`)

`TurnConsistency.tla` now models the premature mid-turn wait write as `RunMidWait(w)` gated on `~F467` (`F467 = TRUE` in shipped code).
Only the 8 cases below can reach `F467` / `RunMidWait` or exercise Stop/calm runs; the other 189 cases keep `F467 = TRUE` where `RunMidWait` is disabled.

| Case | Mode | Expected | TLC result | Distinct states |
|---|---|---|---|---|
| `old.467-mid-wait-clears-active` | `F467=FALSE` | Violation (`Inv_CmsShowsRunningTurn`) | Violated (exit 12) | 14 |
| `old.467-mid-wait-blocks-stop` | `F467=FALSE` | Witness (`W_NoMidWaitStopBlocked`) | Violated (exit 12) | 34 |
| `fix.467-mid-wait-removed` | `F467=TRUE` | PASS (all 25 checks) | PASS (exit 0) | 1,299 |
| `wit.467-stop-reaches-run` | `F467=TRUE` | Witness (`W_NoStoppedTurn`) | Violated (exit 12) | 66 |
| `tc.stop` | `F467=TRUE` | PASS (all 25 checks) | PASS (exit 0) | 1,299 |
| `tc.stop-new` | `F467=TRUE` | PASS (all 25 checks) | PASS (exit 0) | 18,918 |
| `tc.calm-warm` | `F467=TRUE` | PASS (all 25 checks) | PASS (exit 0) | 64 |
| `tc.calm-new` | `F467=TRUE` | PASS (all 25 checks) | PASS (exit 0) | 63 |

## What this adds

| Kind | Name | Purpose and when active |
|---|---|---|
| Exported constant | `WAIT_TASK_PROBE_TIMEOUT_MS` | 5-second bound on `rpc.tasks.list()` before storing a wait tool. |
| Exported constant | `DEFAULT_BACKGROUND_TASK_REMINDER_MS` | 15-minute threshold after `assistant.idle` before sending one reminder. |
| Exported constant | `TURN_LOSS_ABORT_TIMEOUT_MS` | 5-second bound on `copilotSession.abort()` on inactivity or turn timeout. |
| Extra `rpc.tasks.list` read | Wait-tool guard (`probeTurnHoldingTasks`) | Runs before storing `wait`, `wait_on_worker`, `wait_for_signal`, `wait_for_any`, `wait_for_agents`, or `ask_user`. |
| Extra `rpc.tasks.list` read | Post-idle reminder probe | Runs once 15 minutes after `assistant.idle` if no new step or turn end arrived. |
| Extra `rpc.tasks.list` read | Turn-timeout pre-abort snapshot | Runs once (2s bound) before `abort()` on turn timeout so tasks cleared by `abort()` are still logged. |
| New immediate model message | Background reminder (`mode: "immediate"`) | Sent at most once per task id 15 minutes after `assistant.idle` naming unreminded turn-holding tasks. |
| Private session state | `knownShellLabels` map, `cancelTaskHooks` | Bounded `listedShellTask -> { id, description }` map (pruned with `knownShells`, no raw commands) and private teardown hook slot preserving `.call(plainObj)` compatibility. |
| Private per-run state | `sawAssistantIdleInRun`, `pendingWaitStaleAfterIdle`, `assistantIdleGeneration`, `runEndedOrGuarded`, `remindedTaskIds`, `reminderState`, `backgroundReminderTimer` | Tracks stale-wait drop across unsettled idles, reminder generation invalidation, and message-ID confirmation. |
| Private helpers | `backgroundTaskHoldsTurn`, `probeTurnHoldingTasks`, `abortBounded`, `unwindAfterGuardLoss`, `SteerTurnState.recordSent`/`isSettled` | Internal implementation helpers plus catch-path `takeUnsettledRun` eviction in `session-proxy.ts`; exported `ManagedSession` method signatures stay unchanged, except that `endTurnShellsAfterLoss` takes an optional second argument for the log. |
| Formal model update | `F467`, `RunMidWait`, `W_NoMidWaitStopBlocked`, 4 cases | Added to `TurnConsistency.tla`, `gen-cases.py`, `CORRESPONDENCE-6951613a.md`, and `SHA256SUMS`. |

## Rules relaxed for this change

None.

## Source References

| Claim | Repo and file | Commit |
|---|---|---|
| `backgroundTaskRuns` and `TERMINAL_TURN_BOUNDARY_ACTIONS` | `pilotswarm` `packages/sdk/src/managed-session.ts:655-662` | `25f8b38983` |
| `failureToolResult` helper | `pilotswarm` `packages/sdk/src/managed-session.ts:961-969` | `25f8b38983` |
| `wait`, `wait_on_worker`, `wait_for_signal`, `wait_for_any` handlers | `pilotswarm` `packages/sdk/src/managed-session.ts:2609-2771` | `25f8b38983` |
| `ask_user` handler | `pilotswarm` `packages/sdk/src/managed-session.ts:3053-3076` | `25f8b38983` |
| `wait_for_agents` handler | `pilotswarm` `packages/sdk/src/managed-session.ts:3866-3886` | `25f8b38983` |
| `assistant.idle`, `session.idle`, inactivity watchdog | `pilotswarm` `packages/sdk/src/managed-session.ts:5345-5455` | `25f8b38983` |
| Guard `abort()` and `endTurnShellsAfterLoss` calls | `pilotswarm` `packages/sdk/src/managed-session.ts:5941-5962` | `25f8b38983` |
| `activeBackgroundTasks`, `probeLiveBackgroundWork`, `cancelBackgroundTasks` | `pilotswarm` `packages/sdk/src/managed-session.ts:6218-6520` | `25f8b38983` |
| Mid-turn `updateSession` on `wait_started` / `input_required_started` | `pilotswarm` `packages/sdk/src/session-proxy.ts:5627-5649` | `25f8b38983` |
| End-of-turn `completeTurnWriteback` status mapping | `pilotswarm` `packages/sdk/src/session-proxy.ts:6629-6705` | `25f8b38983` |
| `cms_update_session` clearing `active_turn_index` when state is not `running` | `pilotswarm` `packages/sdk/src/cms-migrations.ts:13091` | `25f8b38983` |
| Portal `TURN_CONTROL_ELIGIBILITY_END_EVENTS` and `pendingQuestion` | `pilotswarm` `packages/app/ui/core/src/controller.js:634-639,8914-8934` | `25f8b38983` |
| Existing `blockedAfterTurnBoundary` string test | `pilotswarm` `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js:302-309` | `25f8b38983` |
| Existing `session.wait_started` dual-event test | `pilotswarm` `packages/sdk/test/local/runtime-paths-real-model.test.js:129-131` | `25f8b38983` |
