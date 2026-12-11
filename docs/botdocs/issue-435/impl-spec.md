# Implementation Specification: Fail Closed on Pre-Send Status Read Errors (Issue #435)

**Status:** Planned  
**Issue:** `microsoft/PilotSwarm#435`  
**Base Commit:** `f7e250c36` (`origin/main`)

This plan changes one product file (`packages/sdk/src/client.ts`) and adds one unit test file (`packages/sdk/test/unit/client-sync-turn-cursors.test.mjs`). No existing tests, public signatures, database schemas, or orchestration versions change.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/client.ts` | Edit | Retry-then-throw in `_syncTurnCursors`, abort-aware delay helper, pass `opts?.signal` from `_startAndWait`, and fix comments in `resumeSession` and `_syncTurnCursors`. |
| `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` | Create | Regression and control tests covering transient recovery, persistent failure, `send`, `resumeSession`, abort, corrupt JSON, and `NotFound`. |

## Ordered Implementation Steps

### Step 1: Add Retry Constants and Abort-Aware Sleep Helper

In `packages/sdk/src/client.ts`, directly after `MAX_SESSION_LINEAGE_HOPS` and `throwIfAborted`:

1. Add `const SYNC_TURN_CURSORS_RETRY_DELAYS_MS = [50, 150] as const;`.
2. Add `sleepWithAbort(ms: number, signal: AbortSignal | undefined, message: string): Promise<void>`.
3. Inside `sleepWithAbort`, check `throwIfAborted(signal, message)` first.
4. Register a one-shot `abort` listener that clears the timer and rejects via `createAbortError`.
5. Remove the listener when the timer fires so no listener leaks.

```ts
const SYNC_TURN_CURSORS_RETRY_DELAYS_MS = [50, 150] as const;

function sleepWithAbort(ms: number, signal: AbortSignal | undefined, message: string): Promise<void> {
    throwIfAborted(signal, message);
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(message, signal?.reason));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
```

### Step 2: Update `resumeSession` Comments

In `PilotSwarmClient.resumeSession`:

1. Keep the `try / catch` block unchanged so pending sessions whose `getInstanceInfo` throws not-found still resume cleanly.
2. Replace the stale comments that say `resumeSession` may leave a stale response on first poll.
3. State that pre-seeding on resume is best-effort and every `send()` and `sendAndWait()` resyncs cursors strictly via `_syncTurnCursors()`.

### Step 3: Make `_syncTurnCursors` Retry Briefly Then Throw

In `PilotSwarmClient._syncTurnCursors(orchestrationId: string, signal?: AbortSignal)`:

1. Return early if `!this.duroxideClient || typeof this.duroxideClient.getStatus !== "function"`.
2. Call `throwIfAborted(signal, abortMessage)` before the first read.
3. Run a loop for attempts `0`, `1`, and `2` (`SYNC_TURN_CURSORS_RETRY_DELAYS_MS.length + 1` attempts total):
   - Re-read `this.duroxideClient`. If `stop()` cleared it mid-retry, throw an error immediately.
   - Call `await duroxideClient.getStatus(orchestrationId)`.
   - If the return value is null or not an object, throw `Invalid orchestration status for ${orchestrationId}`.
   - On error, check `throwIfAborted(signal, abortMessage)`.
   - If all retry delays are exhausted, rethrow the error.
   - Otherwise await `sleepWithAbort(SYNC_TURN_CURSORS_RETRY_DELAYS_MS[attempt], signal, abortMessage)`.
4. Outside the retry loop, parse `orchStatus.customStatus` when present as a string.
5. Update `lastSeenStatusVersion`, `lastSeenIteration`, and `lastSeenResponseVersion` together after parsing succeeds.
6. Replace the old comment with an accurate note explaining that `NotFound` returns zero counters without throwing.

```ts
private async _syncTurnCursors(orchestrationId: string, signal?: AbortSignal): Promise<void> {
    if (!this.duroxideClient || typeof this.duroxideClient.getStatus !== "function") return;
    const abortMessage = `PilotSwarmClient sync aborted (${orchestrationId})`;
    throwIfAborted(signal, abortMessage);

    // duroxide getStatus() returns { status: "NotFound", customStatusVersion: 0 }
    // for a new session without throwing, so zero cursors are recorded normally.
    // Thrown errors indicate real read failures: retry briefly, then rethrow
    // so send()/sendAndWait() fail before enqueueing the prompt.
    let orchStatus: any;
    for (let attempt = 0; ; attempt++) {
        const duroxideClient = this.duroxideClient;
        if (!duroxideClient || typeof duroxideClient.getStatus !== "function") {
            throwIfAborted(signal, abortMessage);
            throw new Error(`PilotSwarmClient stopped while syncing turn cursors (${orchestrationId})`);
        }
        try {
            orchStatus = await duroxideClient.getStatus(orchestrationId);
            if (!orchStatus || typeof orchStatus !== "object") {
                throw new Error(`Invalid orchestration status for ${orchestrationId}`);
            }
            break;
        } catch (err) {
            throwIfAborted(signal, abortMessage);
            if (attempt >= SYNC_TURN_CURSORS_RETRY_DELAYS_MS.length) {
                throw err;
            }
            await sleepWithAbort(SYNC_TURN_CURSORS_RETRY_DELAYS_MS[attempt], signal, abortMessage);
        }
    }

    throwIfAborted(signal, abortMessage);
    const customStatus = orchStatus.customStatus
        ? (typeof orchStatus.customStatus === "string" ? JSON.parse(orchStatus.customStatus) : orchStatus.customStatus)
        : null;
    this.lastSeenStatusVersion.set(orchestrationId, Number(orchStatus.customStatusVersion) || 0);
    this.lastSeenIteration.set(
        orchestrationId,
        typeof customStatus?.iteration === "number" ? customStatus.iteration : -1,
    );
    this.lastSeenResponseVersion.set(
        orchestrationId,
        Number(customStatus?.responseVersion) || 0,
    );
}
```

### Step 4: Forward `opts?.signal` from `_startAndWait`

In `PilotSwarmClient._startAndWait`:

1. Change `await this._syncTurnCursors(\`session-${sessionId}\`);` to `await this._syncTurnCursors(\`session-${sessionId}\`, opts?.signal);`.
2. Leave `_startTurn` calling `await this._syncTurnCursors(\`session-${sessionId}\`);` unchanged.

### Step 5: TDD Execution Order

1. Commit `design-spec.md`, `impl-spec.md`, and `test-spec.md` first.
2. Add `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` and confirm all regression tests fail on unpatched `dist/client.js`.
3. Apply Steps 1–4 in `packages/sdk/src/client.ts` and rebuild `pilotswarm-sdk`.
4. Run every command listed in `test-spec.md` until all pass with zero failures.

## Source References

| Target | Location | Commit |
|---|---|---|
| Helper placement in `client.ts` | `packages/sdk/src/client.ts:53-68` | `f7e250c36` |
| `resumeSession` cursor pre-seed | `packages/sdk/src/client.ts:568-599` | `f7e250c36` |
| `_syncTurnCursors` | `packages/sdk/src/client.ts:603-623` | `f7e250c36` |
| `_startAndWait` and `_startTurn` | `packages/sdk/src/client.ts:1170-1204` | `f7e250c36` |
