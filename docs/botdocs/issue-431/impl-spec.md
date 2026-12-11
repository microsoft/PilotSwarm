# Implementation Plan: Issue 431 Immediate Background Task Cancel on Cut

**Repo:** `microsoft/PilotSwarm`. **Base:** `f7e250c3`. **Branch:** `waldemort/issue-431-a-lost-lock-cut-leaves-the-session-s-bac`. Product changes span three SDK files (`managed-session.ts`, `session-manager.ts`, `session-proxy.ts`) with no orchestration, schema, or public API change.

## Step Order

| Step | File | Change |
| --- | --- | --- |
| 1 | `packages/sdk/test/local/lost-lock-shell-cancel.test.js` | Add the issue-431 regression test suite (see `test-spec.md`) and verify the red-first tests fail before the fix |
| 2 | `packages/sdk/src/managed-session.ts` | Expose `endTurnShellsAfterLoss({ deadlineMs, rounds })` as `@internal` with optional budget parameters and a direct `runtimeLost` branch |
| 3 | `packages/sdk/src/session-manager.ts` | Export `WORKSPACE_RELEASE_DEADLINE_MS` so `session-proxy.ts` shares the exact teardown deadline constant |
| 4 | `packages/sdk/src/session-proxy.ts` | Track `activeSession`, add `isDrainOrShutdown()` and `cancelCutSessionTasks()`, abort before cancel in `latchCancelled(alreadyAborted)` and `cancelPoll`, and await `cutTaskCancel` inside `withRunTurnLock`'s `finally` |
| 5 | — | Build, lint, run privacy check, and run all targeted tests until green |

## Step 2 — `ManagedSession.endTurnShellsAfterLoss()`

Make `endTurnShellsAfterLoss` callable (`@internal`) in `packages/sdk/src/managed-session.ts` with default values that preserve existing callers from issue \#478:

```ts
/**
 * Issue 478 / 431: end the session's background tasks after a turn loss (watchdog, wall-clock cap, lost activity
 * lock, or terminal cancel) so no shell survives into a retry on another worker or on a warm session without a
 * session store. Cancels through the CLI under `deadlineMs` (reserving `TURN_LOSS_KILL_RESERVE_MS` for the
 * fallback); when the runtime already exited or the CLI cannot confirm (hung RPC, deadline passed, or runtime exit
 * mid-cancel), kills the shells last listed while the runtime ran by pid and process scope. Never throws.
 * @internal
 */
async endTurnShellsAfterLoss({ deadlineMs = TURN_LOSS_SHELL_CANCEL_MS, rounds = 3 }: { deadlineMs?: number; rounds?: number } = {}): Promise<void> {
    const host = this.processHost ?? defaultProcessHost();
    const deadline = host.now() + deadlineMs;
    const reserveMs = Math.min(TURN_LOSS_KILL_RESERVE_MS, Math.floor(deadlineMs / 4));
    const fallbackKill = (): void => {
        try {
            if (this.runtimeLost) {
                this.killShellsOfLostRuntime({ deadline, retryLater: this.stopListingShells !== null });
            } else {
                this.killListedKnownShells({ deadline, retryLater: this.stopListingShells !== null });
            }
        } catch { /* the retryable/cancelled error still returns; a later teardown kills again */ }
    };
    if (this.runtimeLost) {
        fallbackKill();
        return;
    }
    try {
        const cancelMs = Math.max(0, deadlineMs - reserveMs);
        const cancelWaitMs = Math.min(TASK_CANCEL_WAIT_MS, Math.floor(cancelMs / 2));
        await this.cancelBackgroundTasks({ rounds, cancelWaitMs, deadline: deadline - reserveMs });
        this.shellsCancelled();
        return;
    } catch { /* the CLI could not confirm the cancel: kill by pid below */ }
    fallbackKill();
}
```

## Step 3 — Export `WORKSPACE_RELEASE_DEADLINE_MS`

In `packages/sdk/src/session-manager.ts`, change:

```ts
export const WORKSPACE_RELEASE_DEADLINE_MS = 20_000;
```

No external package export changes (`packages/sdk/src/index.ts` exports only `SessionManager` from `session-manager.ts`).

## Step 4 — `packages/sdk/src/session-proxy.ts`

### 4a. Imports

Import `WORKSPACE_RELEASE_DEADLINE_MS` from `./session-manager.js`. Keep `import type { ManagedSession } from "./managed-session.js"`.

### 4b. Helpers beside `latchCancelled()`

Declare `activeSession`, `cutTaskCancel`, `isDrainOrShutdown()`, and `cancelCutSessionTasks(target)` inside `runTurnImpl`:

```ts
let activeSession: any = null;
let cutTaskCancel: Promise<void> | null = null;
const isDrainOrShutdown = (): boolean =>
    Boolean(sessionManager.isDraining?.(turnGeneration))
    || (sessionManager.shutdownCount?.() ?? 0) !== shutdownsAtStart;
const cancelCutSessionTasks = async (target: any): Promise<void> => {
    try {
        if (typeof target.endTurnShellsAfterLoss === "function") {
            await target.endTurnShellsAfterLoss({ deadlineMs: WORKSPACE_RELEASE_DEADLINE_MS, rounds: 5 });
            return;
        }
        if (typeof target.cancelBackgroundTasks === "function") {
            const cancelledCount = await cancelBackgroundTasksWithin(target, "cut-turn task cancel");
            if (typeof target.shellsCancelled === "function") target.shellsCancelled();
            if (cancelledCount > 0) {
                activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: cancelled ${cancelledCount} background task(s) after a cut turn`);
            }
        }
    } catch (err: any) {
        traceWarn(`[runTurn] session=${input.sessionId}: background tasks not cancelled after a cut turn: ${err?.message ?? err}`);
    }
};
```

### 4c. `latchCancelled()` and `cancelPoll`

Update `latchCancelled(alreadyAborted = false)` to abort `target` before cancelling tasks when latched outside `cancelPoll`:

```ts
const latchCancelled = (alreadyAborted = false) => {
    if (cancelled) return;
    cancelled = true;
    if (turnSaved) return;
    sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
    if (!isDrainOrShutdown() && !cutTaskCancel) {
        const target = activeSession ?? sessionManager.get?.(input.sessionId) ?? null;
        if (target) {
            if (!alreadyAborted) {
                try { target.abort?.(); } catch {}
            }
            cutTaskCancel = cancelCutSessionTasks(target);
        }
    }
};
```

In `cancelPoll`, call `session?.abort?.()` before `latchCancelled(true)` and clear `cancelPoll` to `null`:

```ts
cancelPoll = setInterval(() => {
    if (activityCtx.isCancelled()) {
        traceWarn(`[runTurn] activity cancelled for ${input.sessionId} turn ${input.turnIndex ?? 0} (its lock was lost, or the session was cancelled or deleted); aborting the turn`);
        faultPoint("turn.control.cancel-observed");
        try { session?.abort?.(); } catch {}
        latchCancelled(true);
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
| `ManagedSession.endTurnShellsAfterLoss` and `killListedKnownShells` | `packages/sdk/src/managed-session.ts:2059-2090,5729-5742` at `f7e250c3` |
| `WORKSPACE_RELEASE_DEADLINE_MS` and `cancelBackgroundTasksWithin` | `packages/sdk/src/session-manager.ts:917,945-954` at `f7e250c3` |
| `latchCancelled`, `cancelPoll`, `session` assignments, and `withRunTurnLock` | `packages/sdk/src/session-proxy.ts:2198-2213,2466,3097-3186,4852-4860,5674-5848,6260` at `f7e250c3` |
