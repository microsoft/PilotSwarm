# Implementation Plan: Issue 478 Watchdog Probe and Loss-Time Shell Teardown

**Repo:** `microsoft/PilotSwarm`. **Base:** `c0770356`. **Branch:** `waldemort/issue-478-inactivity-watchdog-turninactivitytimeou`. All product changes live in one file: `packages/sdk/src/managed-session.ts`. Tests live in `packages/sdk/test/local/turn-inactivity-watchdog.test.js`. No orchestration, schema, or wire change; no version bump.

## Step Order

| Step | File | Change |
| --- | --- | --- |
| 1 | `test/local/turn-inactivity-watchdog.test.js` | Add the issue-478 regression tests (see test-spec.md); run them; confirm the expected failures on base |
| 2 | `src/managed-session.ts` | Add constants `WATCHDOG_PROBE_TIMEOUT_MS = 5_000`, `TURN_LOSS_SHELL_CANCEL_MS = 15_000` and `TURN_LOSS_KILL_RESERVE_MS = 3_000` next to the other exported turn constants |
| 3 | `src/managed-session.ts` | Add private `probeLiveBackgroundWork()` near `activeBackgroundTasks()` |
| 4 | `src/managed-session.ts` | Rework the watchdog arm callback in `runTurn()` to probe before rejecting |
| 5 | `src/managed-session.ts` | Extract the pid-kill pruning from `killShellsOfLostRuntime()` into private `killListedKnownShells()` |
| 6 | `src/managed-session.ts` | Add private `endTurnShellsAfterLoss()`; call it from the inactivity and timeout error branches |
| 7 | — | Build, lint, and run the targeted tests until green |

## Step 3 — `probeLiveBackgroundWork()`

One bounded probe; never throws; returns `true` only for a responsive CLI with live work:

```ts
private async probeLiveBackgroundWork(): Promise<boolean> {
    if (this.runtimeWatch?.exit()) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), WATCHDOG_PROBE_TIMEOUT_MS);
        (timer as any).unref?.();
    });
    try {
        const tasks = await Promise.race([this.activeBackgroundTasks(), timeout]);
        return tasks !== null && tasks.length > 0 && !this.runtimeWatch?.exit();
    } catch {
        return false;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
```

## Step 4 — Watchdog rework in `runTurn()`

Replace the body of the armed timer callback. Keep the message text, the marker, and `closeSteerGate()` on fire. Add a `turnSettled` flag set in the `finally` block beside the existing `clearTimeout` calls:

```ts
inactivityTimer = setTimeout(() => {
    const idleMs = Date.now() - lastEventAt;
    if (idleMs < INACTIVITY_TIMEOUT) { arm(INACTIVITY_TIMEOUT - idleMs); return; }
    void this.probeLiveBackgroundWork().then((alive) => {
        if (turnSettled) return;
        if (alive) { lastEventAt = Date.now(); arm(INACTIVITY_TIMEOUT); return; }
        const quietMs = Date.now() - lastEventAt;
        if (quietMs < INACTIVITY_TIMEOUT) { arm(INACTIVITY_TIMEOUT - quietMs); return; }
        this.closeSteerGate();
        reject(new Error(`No events from the Copilot CLI subprocess for ${Math.round(quietMs / 1000)}s — `
            + `${TURN_INACTIVITY_ERROR_MARKER}; treating the turn as lost.`));
    });
}, delayMs);
```

Conditions, in order: events arrived before the threshold re-arm for the remainder; a live probe re-arms a full window; events during a dead probe re-arm for the remainder; otherwise fire.

## Step 5 — `killListedKnownShells()`

Extract these lines of `killShellsOfLostRuntime()` so the loss path reuses them without the `runtimeLost` gate. The helper returns the shells it targeted and their kill results, so `killShellsOfLostRuntime()` keeps its stats:

```ts
private killListedKnownShells(opts: Pick<ListedShellsKillOptions, "deadline" | "retryLater">): { shells: ListedShell[]; results: ListedShellKill[] } {
    const shells = this.knownShells;
    const results = killListedShellsEach(shells, { host: this.processHost, ...opts });
    this.knownShells = shells.flatMap((shell, i) => {
        if (results[i].confirmed) return [];
        const { pending: _, ...kept } = shell;
        return [results[i].pending ? { ...kept, pending: results[i].pending } : kept];
    });
    return { shells, results };
}
```

`killShellsOfLostRuntime()` keeps its gate, stats, and `lostShellsLeft` reset, and delegates the kill and the pruning to this helper. Import `ListedShellKill` from `./process-tree.js` if not already imported.

## Step 6 — `endTurnShellsAfterLoss()` and call sites

```ts
private async endTurnShellsAfterLoss(): Promise<void> {
    const host = this.processHost ?? defaultProcessHost();
    const deadline = host.now() + TURN_LOSS_SHELL_CANCEL_MS;
    try {
        await this.cancelBackgroundTasks({ rounds: 3, deadline: deadline - TURN_LOSS_KILL_RESERVE_MS });
        this.shellsCancelled();
        return;
    } catch { /* the CLI could not confirm the cancel: kill by pid below */ }
    try { this.killListedKnownShells({ deadline, retryLater: this.stopListingShells !== null }); } catch {}
}
```

The cancel never gets the kill's reserve (review r1 blocker). A hung RPC holds the cancel's list until the cancel's deadline; a kill that starts past the full deadline reads no table and signals nothing.

Call sites in the `runTurn()` catch block:

| Branch | Before | After |
| --- | --- | --- |
| `errMsg.includes(TURN_INACTIVITY_ERROR_MARKER)` | `abort()` only | `abort()`, then `await this.endTurnShellsAfterLoss()` |
| `errMsg.includes("timed out")` | `abort()`, then cancel only `if (this.config.workspaceAttach)` | `abort()`, then `await this.endTurnShellsAfterLoss()` unconditionally |

The runtime-exit branch above them is unchanged: the exit watch already kills those shells by pid.

## Step 7 — Verification Commands

Run on the dev builder pod worktree with Node `24.22.1` first on `PATH` and `PG*`/`AZURE_*` unset. Exact commands and expected outcomes are in `test-spec.md`.

## Source References

| Item | Reference |
| --- | --- |
| Current watchdog block replaced in step 4 | `packages/sdk/src/managed-session.ts:4952-4977` at `c0770356` |
| Error branches changed in step 6 | `packages/sdk/src/managed-session.ts:5394-5417` at `c0770356` |
| Pruning extracted in step 5 | `packages/sdk/src/managed-session.ts:2038-2066` at `c0770356` |
| Constants block | `packages/sdk/src/managed-session.ts:795-856` at `c0770356` |
