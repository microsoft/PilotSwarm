# Implementation Plan: Issue 431 Immediate Background Task Cancel on Cut

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c3`. **Branch:** `waldemort/issue-431-a-lost-lock-cut-leaves-the-session-s-bac`. Product changes span three SDK files (`managed-session.ts`, `session-manager.ts`, `session-proxy.ts`) with no orchestration, schema, or public API change.

## Step Order

| Step | File | Change |
| --- | --- | --- |
| 1 | `packages/sdk/test/local/lost-lock-shell-cancel.test.js` | Add the issue-431 regression test suite (see `test-spec.md`) and verify the red-first tests fail on base `f7e250c3` |
| 2 | `packages/sdk/src/managed-session.ts` | Add internal method `killListedShells({ deadline })` wrapping `killListedKnownShells` for failed-cancel fallback |
| 3 | `packages/sdk/src/session-manager.ts` | Export `WORKSPACE_RELEASE_DEADLINE_MS` so `session-proxy.ts` shares the exact teardown deadline constant |
| 4 | `packages/sdk/src/session-proxy.ts` | Track `activeSession`, add `isDrainOrShutdown()` and `cancelCutSessionTasks()`, wire `latchCancelled()`, reorder `abort()` before `latchCancelled()` in `cancelPoll`, and await `cutTaskCancel` inside `withRunTurnLock`'s `finally` |
| 5 | — | Build, lint, run privacy check, and run all targeted tests until green |

## Step 2 — `ManagedSession.killListedShells()`

Add one `@internal` method right after `killShellsOfLostRuntime()` in `packages/sdk/src/managed-session.ts`:

```ts
/**
 * Issue 431: SIGKILL the shells last listed while the runtime ran when a cancel could not confirm them
 * (for example, a hung CLI RPC on a lost-lock cut), pruning confirmed kills. Nothing is read or signalled
 * after `deadline`.
 * @internal
 */
killListedShells({ deadline }: { deadline?: number } = {}): { tracked: number; ended: number; unconfirmed: number } {
    const { shells, results } = this.killListedKnownShells({ deadline, retryLater: this.stopListingShells !== null });
    return {
        tracked: shells.length,
        ended: results.filter((result) => result.killed).length,
        unconfirmed: this.knownShells.length,
    };
}
```

## Step 3 — Export `WORKSPACE_RELEASE_DEADLINE_MS`

In `packages/sdk/src/session-manager.ts`, change:

```ts
export const WORKSPACE_RELEASE_DEADLINE_MS = 20_000;
```

No caller or external package export changes (`packages/sdk/src/index.ts` exports only `SessionManager` from `session-manager.ts`).

## Step 4 — `packages/sdk/src/session-proxy.ts`

### 4a. Imports

Import `WORKSPACE_RELEASE_DEADLINE_MS` from `./session-manager.js` and `TURN_LOSS_KILL_RESERVE_MS` from `./managed-session.js`.

### 4b. Helpers beside `latchCancelled()`

Declare `activeSession`, `cutTaskCancel`, `isDrainOrShutdown()`, and `cancelCutSessionTasks(target)` inside `runTurnImpl`:

```ts
let activeSession: any = null;
let cutTaskCancel: Promise<void> | null = null;
const isDrainOrShutdown = (): boolean =>
    Boolean(sessionManager.isDraining?.(turnGeneration))
    || (sessionManager.shutdownCount?.() ?? 0) !== shutdownsAtStart;
const cancelCutSessionTasks = async (target: any): Promise<void> => {
    if (!target) return;
    const deadlineMs = WORKSPACE_RELEASE_DEADLINE_MS;
    const reserveMs = Math.min(TURN_LOSS_KILL_RESERVE_MS, Math.floor(deadlineMs / 4));
    const deadline = Date.now() + deadlineMs;
    const fallbackKill = (why: string): void => {
        try {
            if (target.runtimeLost === true && typeof target.killShellsOfLostRuntime === "function") {
                const killed = target.killShellsOfLostRuntime({ deadline });
                if (killed && killed.ended > 0) {
                    activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: killed ${killed.ended} background shell(s) of lost runtime after ${why}`);
                }
                return;
            }
            if (typeof target.killListedShells === "function") {
                const killed = target.killListedShells({ deadline });
                if (killed && killed.ended > 0) {
                    activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: killed ${killed.ended} listed background shell(s) by pid after ${why}`);
                }
            }
        } catch (killErr: any) {
            traceWarn(`[runTurn] session=${input.sessionId}: fallback shell kill after ${why} failed: ${killErr?.message ?? killErr}`);
        }
    };
    if (target.runtimeLost === true) {
        fallbackKill("a cut turn (runtime lost)");
        return;
    }
    if (typeof target.cancelBackgroundTasks !== "function") return;
    try {
        const cancelledCount = await cancelBackgroundTasksWithin(target, "cut-turn task cancel", Math.max(0, deadlineMs - reserveMs));
        if (typeof target.shellsCancelled === "function") target.shellsCancelled();
        if (cancelledCount > 0) {
            activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: cancelled ${cancelledCount} background task(s) after a cut turn`);
        }
    } catch (err: any) {
        traceWarn(`[runTurn] session=${input.sessionId}: background tasks not cancelled after a cut turn: ${err?.message ?? err}`);
        fallbackKill("a cut turn");
    }
};
```

### 4c. `latchCancelled()` and `cancelPoll`

Update `latchCancelled()` to start `cutTaskCancel` for non-drain cuts when `!turnSaved`:

```ts
const latchCancelled = () => {
    if (cancelled) return;
    cancelled = true;
    if (turnSaved) return;
    sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
    if (!isDrainOrShutdown() && !cutTaskCancel) {
        const target = activeSession ?? sessionManager.get?.(input.sessionId) ?? null;
        if (target) cutTaskCancel = cancelCutSessionTasks(target);
    }
};
```

In `cancelPoll`, call `session?.abort?.()` before `latchCancelled()` and clear `cancelPoll` to `null`:

```ts
cancelPoll = setInterval(() => {
    if (activityCtx.isCancelled()) {
        traceWarn(`[runTurn] activity cancelled for ${input.sessionId} turn ${input.turnIndex ?? 0} (its lock was lost, or the session was cancelled or deleted); aborting the turn`);
        faultPoint("turn.control.cancel-observed");
        try { session?.abort?.(); } catch {}
        latchCancelled();
        if (cancelPoll) { clearInterval(cancelPoll); cancelPoll = null; }
    }
}, 2_000);
```

### 4d. Sync `activeSession` and await `cutTaskCancel`

| Location in `session-proxy.ts` | Action |
| --- | --- |
| Every `session = await ...getOrCreate(...)` | Assign `activeSession = session;` |
| `session = null;` and every `invalidateWarmSession` or `resetSessionState` | Assign `activeSession = null;` |
| Body of `sessionManager.withRunTurnLock(...)` | Wrap in `try { ... } finally { if (cancelPoll) { clearInterval(cancelPoll); cancelPoll = null; } if (cutTaskCancel) await cutTaskCancel; }` |

## Source References

| Item | Reference |
| --- | --- |
| `ManagedSession.killShellsOfLostRuntime` and `killListedKnownShells` | `packages/sdk/src/managed-session.ts:2059-2090` at `f7e250c3` |
| `WORKSPACE_RELEASE_DEADLINE_MS` and `cancelBackgroundTasksWithin` | `packages/sdk/src/session-manager.ts:917,945-954` at `f7e250c3` |
| `latchCancelled`, `cancelPoll`, `session` assignments, and `withRunTurnLock` | `packages/sdk/src/session-proxy.ts:2198-2213,2466,3097-3186,4852-4860,5674-5848,6260` at `f7e250c3` |
