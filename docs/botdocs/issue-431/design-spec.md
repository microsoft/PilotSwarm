# Design: Cancel Background Tasks Immediately on a Lost-Lock Cut

**Status:** Ready for implementation. **Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`v0.8.24+`). **Issue:** [#431](https://github.com/microsoft/PilotSwarm/issues/431).

When a turn loses its activity lock or gets a terminal cancel, the cancel poll aborts the model run. Background shells and agents stay alive. On another worker or without a session store, those shells keep changing the workspace for up to 35 minutes or indefinitely. This change aborts the run and cancels background tasks at once in `latchCancelled` for non-drain cuts and waits for the bounded cancel before returning.

## Problem: Before vs After

| Scenario | Before (`f7e250c3`) | After |
| --- | --- | --- |
| Lock lost mid-turn, retry on another worker | Shells survive until the 35-minute idle eviction sweep | Shells and process groups end before `runTurn` returns |
| Lock lost mid-turn, no session store | No eviction sweep runs; shells survive on the warm session | Shells and process groups end before `runTurn` returns |
| Lock lost mid-run, caught by `mayStillSend`/`lockCut` | `lockCut()` marks cut only; run stays live until poll | `latchCancelled()` aborts the run first, then cancels shells |
| Lock lost after `runTurn` returns, before poll fires | `lockCut()` marks cut only; shells keep running | `latchCancelled()` starts cancel; `withRunTurnLock` awaits it |
| Terminal cancel or delete | Shells keep running until destroy or eviction sweep | Shells and process groups end before `runTurn` returns |
| Worker drain or shutdown cut | `markTurnCut` skips early release; shutdown kills shells after stop | Unchanged: drain cut skips early task cancel |
| Lock lost after snapshot commit (`turnSaved`) | No cut mark; turn returns committed result | Unchanged: committed turn keeps its tasks |

## Glossary

| Term | Meaning |
| --- | --- |
| Activity lock loss | Duroxide drops this worker's activity lease, so `activityCtx.isCancelled()` flips to `true` while a retry may start elsewhere |
| Cut turn | A `runTurn` attempt cancelled before its snapshot commits (`turnSaved` is `false`), marked via `sessionManager.markTurnCut` |
| Drain cut | A cut during worker drain or shutdown (`isDraining(turnGeneration)` is `true` or `shutdownCount()` changed) |
| Non-drain cut | A cut caused by a lost activity lock or a terminal session cancel or delete on a live worker |
| Process scope | A shell's POSIX session or process group captured by `bindShellProcess` and swept by `killShellProcessScopes` |
| Known shells | Background shell records cached by `ManagedSession` from `session.background_tasks_changed` for pid-kill fallback |

## Current Behavior Anchors

| Fact | Anchor (base commit `f7e250c3`) |
| --- | --- |
| `latchCancelled` only sets `cancelled` and calls `markTurnCut` | `packages/sdk/src/session-proxy.ts:2198-2202` |
| `lockCut` reads `activityCtx.isCancelled()` and calls `latchCancelled` | `packages/sdk/src/session-proxy.ts:2206-2213` |
| `cancelPoll` calls `latchCancelled()` and `session?.abort?.()` only | `packages/sdk/src/session-proxy.ts:4852-4860` |
| `withRunTurnLock` wraps the turn body, commit, and turn-control end | `packages/sdk/src/session-proxy.ts:2466,6260` |
| `turnSaved` flips to `true` after a published or adopted commit | `packages/sdk/src/session-proxy.ts:6140-6146` |
| `evictAfterMs` defaults to 35 minutes and requires `this.sessionStore` | `packages/sdk/src/worker.ts:1362-1365` |
| `cancelBackgroundTasksWithin` bounds `cancelBackgroundTasks` at 20 s | `packages/sdk/src/session-manager.ts:917,945-954` |
| `cancelBackgroundTasks` cancels tasks, kills trees, and kills scopes | `packages/sdk/src/managed-session.ts:5842-5945` |
| `endTurnShellsAfterLoss` cancels under deadline with a 3 s pid-kill reserve | `packages/sdk/src/managed-session.ts:5729-5742` |
| Worker shutdown lists shells before stop and kills them after stop | `packages/sdk/src/session-manager.ts:5115-5155` |

## Chosen Design

### Single Cut Entry Point

`latchCancelled(alreadyAborted = false)` stays the single place that latches a cancellation for an attempt. When `latchCancelled` runs for the first time on an attempt:

```text
latchCancelled(alreadyAborted = false):
  if cancelled -> return
  cancelled = true
  if turnSaved -> return
  sessionManager.markTurnCut(sessionId, turnGeneration)
  if isDrainOrShutdown() -> return   // drain keeps shutdown's list-stop-kill path
  target = activeSession ?? sessionManager.get(sessionId)
  if target:
    if !alreadyAborted -> try { target.abort?.() } catch {}
    cutTaskCancel = cancelCutSessionTasks(target)
```

In `cancelPoll`, call `session?.abort?.()` (guarded in `try/catch`) before `latchCancelled(true)`. When `lockCut()` latches a non-drain cut mid-run (for example through `mayStillSend` on steer delivery), `latchCancelled(false)` aborts `target` before cancelling tasks. Sending abort first stops the model turn before tasks die, so the model cannot advance to a new tool step after a shell exits.

### Shared Bounded Teardown With Process-Group Kill and Pid Fallback

`cancelCutSessionTasks(target)` delegates directly to `ManagedSession.endTurnShellsAfterLoss({ deadlineMs: WORKSPACE_RELEASE_DEADLINE_MS, rounds: 5 })` (falling back to `cancelBackgroundTasksWithin` only for test fakes lacking `endTurnShellsAfterLoss`). This reuses the single teardown path from issue \#478 and issue \#331:

| Phase | Budget | Action |
| --- | --- | --- |
| Already lost runtime (`this.runtimeLost`) | `WORKSPACE_RELEASE_DEADLINE_MS` (20 s) | Call `killShellsOfLostRuntime({ deadline, retryLater })` directly |
| Live runtime CLI cancel | `20 s - TURN_LOSS_KILL_RESERVE_MS` (17 s) | Call `cancelBackgroundTasks({ rounds: 5, cancelWaitMs: 2_000, deadline: deadline - 3_000 })` |
| Confirm cleanup | — | On success, call `shellsCancelled()` |
| Fallback on cancel failure or hung RPC | Remaining 3 s to `deadline` | Call `killShellsOfLostRuntime` if runtime exited, else `killListedKnownShells` |

Inside `ManagedSession.cancelBackgroundTasks`, `bindShellProcess` binds each shell before cancellation. The method calls `rpc.tasks.cancel` and kills the process tree if the CLI answers `{ cancelled: false }` after `abort()`. It then sweeps each shell's session or process group via `killShellProcessScopes` on POSIX hosts.

### Awaiting Before Lock Release and Activity Return

Wrap the callback inside `sessionManager.withRunTurnLock` in `try { ... } finally { ... }`:

1. Clear `cancelPoll` so no poll fires after the session lock releases.
2. If `cutTaskCancel` is non-null, `await cutTaskCancel`.

Because `endTurnShellsAfterLoss` and `cancelCutSessionTasks` catch all errors and respect their deadline, the `finally` block never throws and never hangs. Every non-drain cut finishes its task cancel before the session lock releases and before `runTurn` returns.

### Active Session Tracking

Track `activeSession` at `runTurnImpl` scope beside `latchCancelled`. Update `activeSession = session` after every `getOrCreate`, and clear `activeSession = null` whenever `session` is invalidated or reset during recovery. If `latchCancelled()` runs before `getOrCreate` assigns `activeSession`, fall back to `sessionManager.get?.(input.sessionId)`.

### Example Trace: Lost Lock Mid-Turn

1. Turn 2 runs on worker A while a background shell holds pid 7431 in process group 7431.
2. Worker A loses its activity lock; worker B starts retrying turn 2.
3. Worker A's `cancelPoll` (or `mayStillSend` -> `lockCut`) observes `activityCtx.isCancelled() === true`.
4. The cut path aborts `session` first and then starts `cutTaskCancel` because `turnSaved` is `false` and the worker is not draining.
5. `endTurnShellsAfterLoss` cancels the task via RPC and kills process group 7431.
6. `runTurn` unwinds, skips snapshot commit (`session.snapshot_unpublished`), awaits `cutTaskCancel` inside `withRunTurnLock`'s `finally`, and returns `{ type: "cancelled" }`.

## Rejected Alternatives

| Alternative | Why rejected |
| --- | --- |
| Cancel shells only after `runBody()` returns | An attached background shell can keep `session.idle` from firing after `abort()`, delaying unwind until `turnTimeoutMs` |
| Cancel shells during drain cuts too | Cancelling a tool shell before `CopilotClient.stop()` lets the model take another step; shutdown already lists and kills shells after stop |
| Duplicate `endTurnShellsAfterLoss` in `session-proxy.ts` | Splits lost-turn shell teardown across two files and requires an extra wrapper method on `ManagedSession` |
| Drop the warm handle on every lost lock | Unnecessary for sessions without a store and redundant with `runTurnPreamble`, which already drops the handle on a same-worker retry |
| Add a new timeout knob | Unrequested surface; `WORKSPACE_RELEASE_DEADLINE_MS` and `TURN_LOSS_KILL_RESERVE_MS` already govern teardown budgets |

## Compatibility and Risks

| Concern | Assessment |
| --- | --- |
| Public SDK, Web, MCP, CLI, event, and DB surfaces | Unchanged; only internal `@internal ManagedSession.endTurnShellsAfterLoss` visibility and internal export `WORKSPACE_RELEASE_DEADLINE_MS` are added |
| Orchestration version and SQL migrations | None required; all edits stay worker-side |
| Existing post-commit lock-loss test | Preserved: `cancelPoll` stays active until `withRunTurnLock` exits, and `latchCancelled` exits early when `turnSaved` is `true` |
| Drain cut behavior | Preserved: `isDrainOrShutdown()` returns `true` when `isDraining(turnGeneration)` or `shutdownCount()` changed, skipping early shell cancel |
| Hung CLI RPC on a cut turn | Bounded by 20 s total deadline with 3 s reserved for pid-kill fallback; no timer remains armed on exit |
| `CHANGELOG.md` wording | The 35-minute idle wording and no-store sentence already landed in commit `1544a67e`; lines 175–177 still describe eviction-time task cancel, which this fix supersedes for non-drain cuts; per batch policy `CHANGELOG.md` stays untouched, and the later publish step writes the proposed changelog note in `implementation-report.md` |

## Open Decisions

| Id | Question | Default taken |
| --- | --- | --- |
| OD-1 | Teardown deadline for cut-turn task cancel | Reuse `WORKSPACE_RELEASE_DEADLINE_MS` (20 s) and `rounds: 5` via `ManagedSession.endTurnShellsAfterLoss` with its 3 s pid-kill reserve |
| OD-2 | Abort before task cancel on every non-drain cut path | Yes: `cancelPoll` aborts before `latchCancelled(true)`, and `latchCancelled(false)` aborts `target` before starting `cutTaskCancel` |

## Source References

| Item | Reference |
| --- | --- |
| Issue \#431 problem, proposed fix, and test cases | GitHub issue `microsoft/PilotSwarm#431` |
| Lost-lock fix and `CHANGELOG.md` wording | Commit `1544a67e` (`CHANGELOG.md:147-182`, `packages/sdk/src/session-proxy.ts:2198-2213,4852-4860`) |
| Teardown cancel and process-group kill (#331) | `packages/sdk/src/session-manager.ts:917,945-954,4230-4270`, `packages/sdk/src/managed-session.ts:5842-5945` at `f7e250c3` |
| `endTurnShellsAfterLoss` and pid-kill reserve (#478) | `packages/sdk/src/managed-session.ts:812-819,2081-2090,5729-5742` at `f7e250c3` |
| Worker idle eviction sweep condition | `packages/sdk/src/worker.ts:1362-1370` at `f7e250c3` |
