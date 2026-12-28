# Implementation Specification: Background Commands Holding Turns Open (#467, #625)

**Base:** `origin/main` (`25f8b38983`) · **Files modified:** 2 product files (`managed-session.ts`, `session-proxy.ts`)

## Overview

All product changes stay local to `ManagedSession` and `session-proxy.ts` with no renames, no moved code, no SQL migrations, and no orchestration version bump.
Expected product diff is under 220 added lines.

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
6. Add `describeTask(task)`, `formatTaskElapsed(startedAt, nowMs)`, `formatTurnHoldingTasks(tasks, nowMs)`, `buildWaitBackgroundRefusal(toolName, tasks, nowMs)`, and `buildBackgroundReminderText(tasks, nowMs)`.

### Step 2: Bounded turn-holding task probe (`managed-session.ts`)

Add two methods on `ManagedSession` near `activeBackgroundTasks` and `probeLiveBackgroundWork`:

1. `private async turnHoldingBackgroundTasks()`:
   - Return `[]` if `typeof this.copilotSession?.rpc?.tasks?.list !== "function"`.
   - Call `this.copilotSession.rpc.tasks.list()` and filter with `backgroundTaskHoldsTurn(task, this.processHost)`.
   - Map each row to `TurnHoldingTask`.
2. `private async probeTurnHoldingTasks(timeoutMs, onTimeoutOrError?)`:
   - Return `null` if `this.runtimeWatch?.exit()` is set.
   - If `typeof this.copilotSession?.rpc?.tasks?.list !== "function"`, return `[]`.
   - Race `this.turnHoldingBackgroundTasks()` against a `.unref?.()`-ed `setTimeout(timeoutMs)`.
   - Clear the timer in `finally`.
   - Return `TurnHoldingTask[]` on answer, or `null` on timeout, throw, or runtime exit (calling `onTimeoutOrError` when provided).
3. Update `probeLiveBackgroundWork()` to call `probeTurnHoldingTasks(WATCHDOG_PROBE_TIMEOUT_MS)` and return `TurnHoldingTask[] | null`.

### Step 3: Guard the six turn-ending wait tools (`managed-session.ts`)

Inside `runTurn()`, define `refuseIfBackgroundTaskHoldsTurn(toolName)`:

1. Probe `this.probeTurnHoldingTasks(WAIT_TASK_PROBE_TIMEOUT_MS, (reason) => opts?.trace?.(...))`.
2. If `tasks && tasks.length > 0`, return `failureToolResult(buildWaitBackgroundRefusal(toolName, tasks, now))`.
3. If `tasks === null` (timeout or error) or `tasks.length === 0`, return `null` so the tool proceeds as today.

Call `const bgRefusal = await refuseIfBackgroundTaskHoldsTurn(toolName); if (bgRefusal) return bgRefusal;` before storing `pendingActions` or emitting `session.wait_started` / `session.input_required_started` in:

| Tool | Placement |
|---|---|
| `wait` | After `args.seconds <= turnState.waitThreshold` inline wait; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_on_worker` | After `args.seconds <= turnState.waitThreshold` inline wait; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_for_signal` and `wait_for_any` | In `handleSignalWaitCall`: before `pendingActions.push` for `action === "cancel"`, and after validation + `workflowScheduleRefusal` for `action === "wait"`. |
| `ask_user` | After `workflowAgentSubtree` check; before `opts?.onEvent` and `pendingActions.push`. |
| `wait_for_agents` | After `hasTerminalTurnBoundary`; before `controlBridge.resolveWaitForAgents` and `pendingActions.push`. |

### Step 4: Drop stale stored waits on a new step after `assistant.idle` (`managed-session.ts`)

Inside `runTurn()`:

1. Track `let sawAssistantIdleInRun = false;`.
2. In the top-level `assistant.idle` handler: if `!turnSettled && !this.stopRequest && event.data?.aborted !== true`, set `sawAssistantIdleInRun = true` and arm the 15-minute reminder timer (Step 5).
3. In the top-level `assistant.turn_start` branch of the catch-all handler:
   - Cancel any pending background-reminder timer.
   - If `sawAssistantIdleInRun` is `true`, set `sawAssistantIdleInRun = false`.
   - Find any entries in `turnState.pendingActions` whose `type` is in `DROPPABLE_STALE_WAIT_ACTIONS`.
   - Remove them in place and log one line via `opts?.trace?.(...)`.
4. Reset `sawAssistantIdleInRun = false` on `session.idle`, in `runCorrection`, and in `finally`.

### Step 5: Inactivity check logging and one-time 15-minute reminder (`managed-session.ts`)

1. Add `/** @internal */ backgroundTaskReminderMs?: number;` on `ManagedSession`.
2. In `runTurn()`, track `const remindedTaskIds = new Set<string>()` and `let backgroundReminderTimer: ReturnType<typeof setTimeout> | null = null`.
3. In the inactivity watchdog callback:
   - `const liveTasks = await this.probeLiveBackgroundWork();`
   - When `liveTasks && liveTasks.length > 0`, log one line via `opts?.trace?.(...)` naming id, description, and run time of each task, refresh `lastEventAt`, and re-arm.
4. Add `clearBackgroundReminderTimer()` and `armBackgroundReminderTimer()`:
   - Clear any previous timer and arm a `.unref?.()`-ed `setTimeout` for `this.backgroundTaskReminderMs ?? DEFAULT_BACKGROUND_TASK_REMINDER_MS`.
   - When the timer fires, check `!turnSettled && !this.stopRequest && this.runInterrupt?.reason == null && opts?.mayStillSend?.() !== false && sawAssistantIdleInRun`.
   - Probe `const liveTasks = await this.probeTurnHoldingTasks(WATCHDOG_PROBE_TIMEOUT_MS)`.
   - Re-check the same guards and `(!this.steer || this.steer.gate === "open")`.
   - Compute `const unreminded = (liveTasks ?? []).filter((t) => !remindedTaskIds.has(t.id))`.
   - If `unreminded.length === 0`, return.
   - Add each id to `remindedTaskIds` and log one line via `opts?.trace?.(...)`. Send `buildBackgroundReminderText(unreminded, now)` via `this.copilotSession.send({ prompt, mode: "immediate" })`, tracking `this.steer.inFlight` when present and logging any send error.
5. Clear `backgroundReminderTimer` in `assistant.turn_start`, `session.idle`, `runCorrection`, `requestStop`/`closeSteerGate` paths (via `turnSettled` / `stopRequest`), and `finally`.

### Step 6: Bounded `abort()` and ended-command logging (`managed-session.ts`)

1. Add `private async abortBounded(timeoutMs = TURN_LOSS_ABORT_TIMEOUT_MS): Promise<boolean>` using `Promise.race` with a `.unref?.()`-ed timer cleared in `finally`.
2. Replace `try { await this.copilotSession.abort(); } catch {}` in the two guard catch blocks (`TURN_INACTIVITY_ERROR_MARKER` and `"timed out"`) with `await this.abortBounded()`, logging via `opts?.trace?.(...)` if it timed out.
3. Extend `ListedShell` with optional `id?: string; description?: string` populated in `listBackgroundShells`.
4. Extend `cancelBackgroundTasks` with optional `onEnded?: (task: TurnHoldingTask) => void`, invoking it when a task is confirmed cancelled or killed by pid.
5. Extend `endTurnShellsAfterLoss` with optional `trace?: (message: string) => void` and `reason?: string`. Collect deduplicated ended tasks from `cancelBackgroundTasks` or fallback pid kills and log one line via `trace` naming each ended task (id, description, run time).

### Step 7: Keep session row `running` until turn end (`session-proxy.ts`)

1. In `onEvent`, remove the two `catalog.updateSession` blocks for `session.wait_started` and `session.input_required_started`.
2. Keep event persistence (`recordEvents`) and `completeTurnWriteback` at turn end untouched.

## Source References

| Symbol | File and line | Commit |
|---|---|---|
| `backgroundTaskRuns` | `packages/sdk/src/managed-session.ts:655` | `25f8b38983` |
| `ListedShell` interface | `packages/sdk/src/managed-session.ts:911` | `25f8b38983` |
| `runTurn` wait tool handlers | `packages/sdk/src/managed-session.ts:2609-3886` | `25f8b38983` |
| `assistant.idle` and inactivity watchdog | `packages/sdk/src/managed-session.ts:5345-5455` | `25f8b38983` |
| Guard catch blocks | `packages/sdk/src/managed-session.ts:5941-5962` | `25f8b38983` |
| `probeLiveBackgroundWork`, `endTurnShellsAfterLoss`, `cancelBackgroundTasks` | `packages/sdk/src/managed-session.ts:6231-6520` | `25f8b38983` |
| Premature mid-turn `updateSession` | `packages/sdk/src/session-proxy.ts:5627-5649` | `25f8b38983` |
