# Implementation Specification: Background Commands Holding Turns Open (#467, #625)

**Base:** `origin/main` (`25f8b38983`) · **Files modified:** 2 product files (`managed-session.ts`, `session-proxy.ts`)

## Overview

All product changes stay local to `ManagedSession` and `session-proxy.ts` with no renames, no moved code, no SQL migrations, and no orchestration version bump.
Product diff stays under 400 total changed lines (295 additions, 101 deletions, 194 net).

| File | Responsibility |
|---|---|
| `packages/sdk/src/managed-session.ts` | Turn-holding task filter, wait-tool guard, stale-wait drop on new step, inactivity live-task logging, 15-minute post-`assistant.idle` reminder, bounded `abort()`, and ended-task teardown logging. |
| `packages/sdk/src/session-proxy.ts` | Remove premature mid-turn `catalog.updateSession` calls on `session.wait_started` and `session.input_required_started`. |

## Ordered Implementation Steps

### Step 1: Turn-holding task filter and formatting helpers (`managed-session.ts`)

Add three constants and four pure helpers near `backgroundTaskRuns` and `WATCHDOG_PROBE_TIMEOUT_MS`:

1. Export `WAIT_TASK_PROBE_TIMEOUT_MS = 5_000`, `DEFAULT_BACKGROUND_TASK_REMINDER_MS = 15 * 60_000`, and `TURN_LOSS_ABORT_TIMEOUT_MS = 5_000`.
2. Add `DROPPABLE_STALE_WAIT_ACTIONS = new Set(["wait", "signal_wait", "wait_for_agents", "input_required"])`.
3. Define `TurnHoldingTask = { id: string; type: "shell" | "agent"; description: string; startedAt?: string | number }`.
4. Add `backgroundTaskHoldsTurn(task, host, deadline)`:
   - Return `false` unless `task.status === "running"`.
   - For `task.type === "shell"`: return `false` if `task.attachmentMode === "detached"` or `task.detached === true`; if `typeof task.pid === "number"`, return `taskProcessAlive(task.pid, task.startedAt, host, deadline)`; otherwise return `true`.
   - For `task.type === "agent"`: return `true`.
   - Otherwise return `false`.
5. Keep `backgroundTaskRuns` and `activeBackgroundTasks()` untouched so `WORKSPACE_BUSY` behaves identically.
6. Add `summarizeBackgroundTask(task)` (using `description` or `displayName`, never raw `command`), `formatTaskElapsed`, `formatTurnHoldingTasks`, `buildWaitBackgroundRefusal`, and `buildBackgroundReminderText`.

### Step 2: Bounded turn-holding task probe (`managed-session.ts`)

Replace `probeLiveBackgroundWork()` with one sync-throw-safe `private async probeTurnHoldingTasks(timeoutMs, onFail?)`:

1. Return `null` if `this.runtimeWatch?.exit()` is set; return `[]` if `typeof this.copilotSession?.rpc?.tasks?.list !== "function"`.
2. Inside `try`, call `Promise.resolve().then(() => this.copilotSession.rpc.tasks.list())`, filter with `backgroundTaskHoldsTurn`, and race against a `.unref?.()`-ed `setTimeout(timeoutMs)`.
3. Clear the timer in `finally`, returning `TurnHoldingTask[]` on answer or `null` on timeout, throw, or runtime exit.
4. Call `this.probeTurnHoldingTasks(WATCHDOG_PROBE_TIMEOUT_MS)` directly from the inactivity watchdog.

### Step 3: Guard the six turn-ending wait tools (`managed-session.ts`)

Inside `runTurn()`, define `refuseIfBackgroundTaskHoldsTurn(toolName)`:

1. Probe `this.probeTurnHoldingTasks(WAIT_TASK_PROBE_TIMEOUT_MS, (reason) => opts?.trace?.(...))`.
2. If `tasks && tasks.length > 0`, return `failureToolResult(buildWaitBackgroundRefusal(toolName, tasks, now))`.
3. If `tasks === null` (timeout or error) or `tasks.length === 0`, return `null` so the tool proceeds as today.

After `await refuseIfBackgroundTaskHoldsTurn(toolName)` (and after `resolveWaitForAgents`), call `boundaryBlockedAfterAwait(toolName)` synchronously before emitting events or storing `pendingActions` in:

| Tool | Placement |
|---|---|
| `wait` | After `args.seconds <= turnState.waitThreshold` inline wait; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_on_worker` | After `args.seconds <= turnState.waitThreshold` inline wait; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_for_signal` and `wait_for_any` | In `handleSignalWaitCall`: before `pendingActions.push` for `action === "cancel"`, and after validation + `workflowScheduleRefusal` for `action === "wait"`. |
| `ask_user` | After `workflowAgentSubtree` check; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_for_agents` | After `hasTerminalTurnBoundary`; before `controlBridge.resolveWaitForAgents` and `pendingActions.push`. |

### Step 4: Drop stale stored waits on a new step after `assistant.idle` (`managed-session.ts`)

Inside `runTurn()`:

1. Track `sawAssistantIdleInRun` (reminder eligibility) separately from `pendingWaitStaleAfterIdle` (cleared only on actual settlement or the next step).
2. In the top-level `assistant.idle` handler: if `!turnSettled && !this.stopRequest && event.data?.aborted !== true`, set `sawAssistantIdleInRun = true` and arm the 15-minute reminder timer (Step 5).
3. In the top-level `assistant.turn_start` branch of the catch-all handler:
   - Cancel any pending background-reminder timer.
   - If `sawAssistantIdleInRun` is `true`, set `sawAssistantIdleInRun = false`.
   - Find any entries in `turnState.pendingActions` whose `type` is in `DROPPABLE_STALE_WAIT_ACTIONS`.
   - Remove them in place and log one line via `opts?.trace?.(...)`.
4. Reset `sawAssistantIdleInRun = false` on `session.idle`, in `runCorrection`, and in `finally`.

### Step 5: Inactivity check logging and one-time 15-minute reminder (`managed-session.ts`)

1. In `runTurn()`, track `remindedTaskIds`, `assistantIdleGeneration`, `runEndedOrGuarded`, `reminderState = new SteerTurnState()`, and `backgroundReminderTimer`.
2. In the inactivity watchdog callback, log one line via `opts?.trace?.(...)` naming id, description, and run time of each live task and re-arm.
3. Invalidate the reminder (`runEndedOrGuarded = true`, bump generation, clear timer, close `reminderState.gate`) immediately on guard expiry, `catch`, Stop, `session.idle`, and `finally`.
4. On `assistant.idle`, bump `assistantIdleGeneration` and arm a 15-minute timer (`DEFAULT_BACKGROUND_TASK_REMINDER_MS`).
5. When the timer fires, probe `probeTurnHoldingTasks`, verify generation and eligibility, mark unreminded ids, log one line, and send `mode: "immediate"`. Register confirmation via `reminderState.recordSent(id)` on success, and call `reminderState.trySettle()` on failure too.
6. Settle `session.idle` only when both `this.steer` (if present) and `reminderState` report `isSettled()`.

### Step 6: Bounded `abort()`, unsettled-run drop, and ended-command logging (`managed-session.ts`)

1. Add `abortBounded(timeoutMs = TURN_LOSS_ABORT_TIMEOUT_MS)` returning `{ status: "ok" | "rejected" | "timeout", error? }`.
2. Add `unwindAfterGuardLoss` for both guard catch blocks: capture pre-abort tasks, listen for idle, run `abortBounded()`, and run `endTurnShellsAfterLossInternal`. Set `this.unsettledRun = true` if abort fails, times out, or never idles.
3. Keep `cancelBackgroundTasks` in place with a private `cancelTaskHooks` slot (preserving `.call(plainObj)` compatibility), and delegate `endTurnShellsAfterLoss` to private `endTurnShellsAfterLossInternal`.
4. Record ended tasks from pre-abort tasks cleared by `abort()`, confirmed cancellations, and per-shell fallback `results[i].killed === true` (marking `partial` when `!confirmed`).
5. Key private `knownShellLabels` by `listedShellTask(shell)` and prune it whenever `knownShells` updates or clears.

### Step 7: Keep session row `running` until turn end (`session-proxy.ts`)

1. In `onEvent`, remove the two `catalog.updateSession` blocks for `session.wait_started` and `session.input_required_started`.
2. Keep event persistence (`recordEvents`) and `completeTurnWriteback` at turn end untouched.

## Source References

| Symbol | File and line | Commit |
|---|---|---|
| `backgroundTaskRuns` | `packages/sdk/src/managed-session.ts:655` | `25f8b38983` |
| `runTurn` wait tool handlers | `packages/sdk/src/managed-session.ts:2609-3886` | `25f8b38983` |
| `assistant.idle` and inactivity watchdog | `packages/sdk/src/managed-session.ts:5345-5455` | `25f8b38983` |
| Guard catch blocks | `packages/sdk/src/managed-session.ts:5941-5962` | `25f8b38983` |
| `probeLiveBackgroundWork`, `endTurnShellsAfterLoss`, `cancelBackgroundTasks` | `packages/sdk/src/managed-session.ts:6231-6520` | `25f8b38983` |
| Premature mid-turn `updateSession` | `packages/sdk/src/session-proxy.ts:5627-5649` | `25f8b38983` |
