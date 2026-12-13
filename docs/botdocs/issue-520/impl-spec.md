# Implementation Spec: A Refused Resume Keeps the Stored Snapshot

Issue 520. Design: [design-spec.md](design-spec.md). Tests: [test-spec.md](test-spec.md).

## Summary

Two product files change behavior: `session-proxy.ts` (the guard) and `session-manager.ts` (the reset). Three more product files change comments only. The formal model moves both rules from "proposed fix" to "the code". No replayed orchestration code changes.

## Global Constraints

| Constraint | Value |
|---|---|
| Base | Branch `waldemort/issue-507-turn-consistency-model` at `43f1fe2d1` (PR 514). It is one commit above main `e72cfe00e`. |
| Worktree | `/workspace/tasks/pilotswarm-issue-520` on `pse-devws2`, branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay` |
| New primitives | None: no flag, environment variable, setting, tool or event type |
| Existing tests | Only the F2 and F11 promise tests of `turn-consistency-findings.test.js` change |
| `CHANGELOG.md` | Not edited. The entry goes in `implementation-report.md`. |
| Orchestration | `packages/sdk/src/orchestration*/` is not touched |

## Step 1: Tests First

Do the steps of [test-spec.md](test-spec.md), section "New Regression Tests". Run them and confirm each RED test fails for its stated reason.

## Step 2: The Reset Keeps the Stored Snapshot

File `packages/sdk/src/session-manager.ts`.

| Item | Change |
|---|---|
| `_resetSessionState(sessionId)` | New signature `_resetSessionState(sessionId: string, options?: { keepStoredSnapshot?: boolean })`. The store delete runs only when `keepStoredSnapshot` is not true. All other steps stay. |
| `getOrCreate`, warm session at turn index 0 | Calls `_resetSessionState(sessionId, { keepStoredSnapshot: true })` |
| `getOrCreate`, folder or stored snapshot at turn index 0 | Calls `_resetSessionState(sessionId, { keepStoredSnapshot: true })`. The warning text says that the stored snapshot stays until the turn's save. |
| `resetSessionState(sessionId, options)` (public) | Unchanged. It calls `_resetSessionState(sessionId)` and still deletes the stored snapshot. |
| `// TLA+:` comment above the delete | Removed. No modelled step of the changed code deletes the stored snapshot. |

The method keeps its name, so the existing spies on `_resetSessionState` still see every reset.

```ts
private async _resetSessionState(sessionId: string, options?: { keepStoredSnapshot?: boolean }): Promise<void> {
    // ... warm handle, SDK registration, client bindings, local folder: unchanged ...
    // Only the explicit reset (resetSessionState) deletes the stored snapshot. An open as a first turn keeps it:
    // the snapshot can be a save of this same turn, and the turn's own save replaces it under the store's version check.
    if (this.sessionStore && !options?.keepStoredSnapshot) {
        try {
            await this.sessionStore.delete(sessionId);
        } catch {}
    }
}
```

## Step 3: The Guard Before the Lossy Replay

File `packages/sdk/src/session-proxy.ts`, the `runTurn` activity, the `catch` of the first `getOrCreate`.

| Item | Change |
|---|---|
| New helper `buildStoredSnapshotResumeFailureMessage(sessionId, version, detail)` | Returns the error text of the design spec. It sits beside `buildLossyReplayMessage`. |
| `attemptStoreRecovery(lifecycle)` | Moves out of the `try`. An error of its probe or download leaves the activity. A trace line names it first. |
| Second `getOrCreate` | Keeps a `try`. Its `catch` throws a new `Error` with the helper's text. The detail is the cause's message without the missing-state marker. |
| The old `catch (storeRecoveryErr)` | Removed, with its "falling back to lossy replay" trace. |
| Lossy replay | Runs when the recovery returned `null`, or when the attempt has no lifecycle context. The code of the replay itself is unchanged. |
| Comments | The comment that calls the delete a no-op is replaced by the two rules. |

```ts
if (lifecycle) {
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Recov
    const recoveredVersion = await attemptStoreRecovery(lifecycle).catch((storeRecoveryErr: any) => {
        trace(`session=${input.sessionId} snapshot-store recovery failed: ${storeRecoveryErr?.message ?? storeRecoveryErr}; ` +
            "failing the attempt (no lossy replay over a snapshot that may be stored)");
        throw storeRecoveryErr;
    });
    if (recoveredVersion != null) {
        try {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Recov
            session = await sessionManager.getOrCreate(/* as today */);
        } catch (resumeErr: any) {
            throw new Error(buildStoredSnapshotResumeFailureMessage(
                input.sessionId, recoveredVersion, stripMissingSessionStatePrefix(resumeErr?.message || String(resumeErr))));
        }
        // ... as today ...
    }
}
```

The thrown text never holds the missing-state marker. The orchestration's catch therefore takes its ordinary retry and does not fail the session.

## Step 4: Comments in Three More Files

| File | Change |
|---|---|
| `packages/sdk/src/session-lifecycle.ts` | The doc comment of `attemptStoreRecovery` no longer says that the replay's reset deletes the store. |
| `packages/sdk/src/blob-store.ts` | The `// TLA+: … Open` comment above `delete` is removed. |
| `packages/sdk/src/session-store.ts` | The `// TLA+: … Open` comment above `delete` is removed. |

## Step 5: The Existing Promise Tests

File `packages/sdk/test/local/turn-consistency-findings.test.js`.

| Test | Change |
|---|---|
| F2, "promise P1: the turn that was reported as saved is still in the store" | `it.fails(` becomes `it(` |
| F11, "promise P1: the saved turn 1 is still in the store after turn 2" | `it.fails(` becomes `it(` |
| Header comment | Two lines say that issue 520 fixed F2 and F11 and that their promise tests are ordinary tests |

## Step 6: The Formal Model

Folder `docs/formal/session-consistency/`.

| File | Change |
|---|---|
| `TurnConsistency.tla` | New constants `F520a` and `F520b`. `"lossy-guard" \in Fix` becomes `F520a`. `"first-reset" \notin Fix` becomes `~F520b`. Both names leave `Fixes`. The header describes the flags. |
| `gen-cases.py` | `MAIN` gets `F520a=True, F520b=True`. Every `find.f2-*` and `find.f11-*` case expects a pass. Each gets an `old.520-*` twin with the flags off that expects the violation. The left-out lists and the witnesses are derived again by runs. |
| `cases.json`, `cases.tsv`, `tlc-templates.json` | Generated by `gen-cases.py` |
| `README.md`, `TurnConsistency.plain.md`, `promises.md`, `REVIEW.md` | The bound code, the results table, findings F2 and F11, the proposed fixes, the known bugs and the step lists |
| `CORRESPONDENCE-e5785173.md` | Renamed to the commit of Step 2 to Step 5. The rows of `Open`, `OpenFail`, `Recov`, `Lossy` and `LossyFail` describe the new code. Lines after the two changed blocks move. |
| `SHA256SUMS` | Regenerated |

Then run all cases and compare each result with its expectation. Run `check-annotations.py`.

If a promise case fails after the move, read its counterexample. Record a real trace as a finding with its own case, and leave the check out of that promise case with a `.breaks.` case. The first full run did this for finding F16 (design spec, "What the Fix Does Not Cover").

## Step 7: Commit Order

| Commit | Content |
|---|---|
| 1 | `docs/botdocs/issue-520/`: the three specs |
| 2 | The new test file and the code of Step 2 to Step 5 |
| 3 | The formal model of Step 6 |
| 4 | Corrections to the specs, if the work found any |

Each commit uses the bot identity through `git -c user.name=… -c user.email=…`.

## Review Focus

| Risk | Where it is tested |
|---|---|
| The thrown error carries the missing-state marker and fails the session for good | New test R4 |
| The lossy replay no longer runs when nothing is stored | New control K1; existing `turn-control-run-turn.test.js` |
| The explicit reset stops deleting the stored snapshot | New control K2 |
| A stale lossy replay deletes the retry's snapshot | New test R5; model case `fix.f11-guard-and-reset` |
| A first turn over an old stored snapshot saves a wrong version | Existing live test "Turn 0 Resets Stale Stored Session" |

## Source References

| Claim | File and line at `43f1fe2d1` |
|---|---|
| The block of Step 3 | `packages/sdk/src/session-proxy.ts:3178-3290` |
| `buildLossyReplayMessage`, `stripMissingSessionStatePrefix` | `packages/sdk/src/session-proxy.ts:969-986` |
| `_resetSessionState` and its two callers in `getOrCreate` | `packages/sdk/src/session-manager.ts:2767-2796`, `:4366-4374`, `:4426-4437` |
| The public `resetSessionState` | `packages/sdk/src/session-manager.ts:5424-5429` |
| `attemptStoreRecovery` | `packages/sdk/src/session-lifecycle.ts:387-405` |
| The store's `delete` methods | `packages/sdk/src/blob-store.ts:543-566`, `packages/sdk/src/session-store.ts:1022-1032` |
