# Implementation Spec: A Refused Resume Keeps the Stored Snapshot

Issue 520. Design: [design-spec.md](design-spec.md). Tests: [test-spec.md](test-spec.md).

## Summary

Six product files change. `session-proxy.ts` holds the guard and calls the first-turn discard. `session-manager.ts` holds the reset rule. The discard itself is in `session-lifecycle.ts`, `snapshot-protocol.ts` and the two stores. The formal model moves the rules from "proposed fix" to "the code". No replayed orchestration code changes.

## Global Constraints

| Constraint | Value |
|---|---|
| Base | Branch `waldemort/issue-507-turn-consistency-model` at `43f1fe2d1` (PR 514). It is one commit above main `e72cfe00e`. |
| Worktree | `/workspace/tasks/pilotswarm-issue-520` on `pse-devws2`, branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay` |
| New primitives | None: no flag, environment variable, setting, tool or event type |
| Existing tests | Only the F2 and F11 promise tests of `turn-consistency-findings.test.js` change |
| `CHANGELOG.md` | Not edited. The entry goes in `implementation-report.md`. |
| Orchestration | `packages/sdk/src/orchestration*/` is not touched |
| Result shape of the attempt's start | `TurnPreambleOutcome` gets no new field. An existing test compares it exactly. |

## Step 1: Tests First

Do the steps of [test-spec.md](test-spec.md), section "New Regression Tests". Run them and confirm each RED test fails for its stated reason.

## Step 2: The Reset Keeps the Stored Snapshot

File `packages/sdk/src/session-manager.ts`.

| Item | Change |
|---|---|
| `_resetSessionState(sessionId)` | New signature `_resetSessionState(sessionId: string, options?: { keepStoredSnapshot?: boolean })`. The store delete runs only when `keepStoredSnapshot` is not true. All other steps stay. |
| `getOrCreate`, warm session at turn index 0 | Calls `_resetSessionState(sessionId, { keepStoredSnapshot: true })` |
| `getOrCreate`, folder or stored snapshot at turn index 0 | Calls `_resetSessionState(sessionId, { keepStoredSnapshot: true })`. The warning text says that the open deletes nothing in the store. |
| `resetSessionState(sessionId, options)` (public) | Unchanged. It calls `_resetSessionState(sessionId)` and still deletes the stored snapshot. |
| `// TLA+:` comment above the delete | Removed. No modelled step of the changed code runs that delete. |

The method keeps its name, so the existing spies on `_resetSessionState` still see every reset.

```ts
private async _resetSessionState(sessionId: string, options?: { keepStoredSnapshot?: boolean }): Promise<void> {
    // ... warm handle, SDK registration, client bindings, local folder: unchanged ...
    // Only the explicit reset (resetSessionState) deletes the stored snapshot here.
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
| New helper `buildStoredSnapshotResumeFailureMessage(sessionId, detail)` | Returns the error text of the design spec. It strips the missing-state marker from the detail. It takes no version. |
| `attemptStoreRecovery(lifecycle)` | Moves out of the `try`. An error of its probe or download leaves the activity. A trace line names it first. |
| Second `getOrCreate` | Keeps a `try`. Its `catch` rethrows three kinds of error as they are (table below). For every other error it throws a new `Error` with the helper's text and the caught error as `cause`. |
| The old `catch (storeRecoveryErr)` | Removed, with its "falling back to lossy replay" trace. |
| Lossy replay | Runs when the recovery returned `null`, or when the attempt has no lifecycle context. The code of the replay itself is unchanged. |
| Comments | The comment that calls the delete a no-op is replaced by the rules. |

| Error of the second open that passes through | Why |
|---|---|
| `PackageToolBindingError`, `BoundAgentPackageUnavailableError` | The activity's outer catch returns a final error for these types. A wrapped one would be retried 3 times. |
| A session lock timeout | The outer catch gives it its own message and retry. |

```ts
} catch (resumeErr: any) {
    if (resumeErr instanceof PackageToolBindingError
        || resumeErr instanceof BoundAgentPackageUnavailableError
        || isSessionLockAcquireTimeoutError(resumeErr)) throw resumeErr;
    const failure = buildStoredSnapshotResumeFailureMessage(input.sessionId, resumeErr?.message || String(resumeErr));
    trace(`session=${input.sessionId} snapshot v${recoveredVersion}: ${failure}`);
    throw new Error(failure, { cause: resumeErr });
}
```

The thrown text never holds the missing-state marker and no version number. The orchestration's catch therefore takes its ordinary retry.

## Step 4: The First-Turn Discard

| File | Change |
|---|---|
| `packages/sdk/src/snapshot-protocol.ts` | New type `StoredSnapshotRef { version, turnKey? }`. New function `isSameStoredSnapshot(probe, expected)`. New optional method `discardSnapshot(sessionId, expected, epoch?)` on `VersionedSnapshotStore`. |
| `packages/sdk/src/session-store.ts` | `FilesystemSessionStore.discardSnapshot`: under the store's commit lock, it probes, compares and removes the files. |
| `packages/sdk/src/blob-store.ts` | `SessionBlobStore.discardSnapshot`: a HEAD, the compare, then a delete with `If-Match` on the HEAD's ETag. Status 412 and "blob not found" return `false`. Other errors throw. |
| `packages/sdk/src/session-lifecycle.ts` | New optional field `foundSnapshot` on `TurnLifecycleContext`; `runTurnPreamble` writes it. New `discardSnapshotOfEarlierUse(ctx)` and `removeFolderOfEarlierUse(ctx)`. |
| `packages/sdk/src/session-proxy.ts` | The `runTurn` activity calls the discard before its first `getOrCreate`. |

`discardSnapshotOfEarlierUse(ctx)` in order:

| Order | Step |
|---|---|
| 1 | Read `ctx.foundSnapshot`: what the probe of the attempt's start reported, or what its restore downloaded. An old-format snapshot is version 0 with no key. |
| 2 | Return `false` when nothing was found, or when the store has no `discardSnapshot`. |
| 3 | Return `false` when the found turn key is this turn's key. |
| 4 | Call `store.discardSnapshot` with that version and key. Write a trace line. Return its answer. |

The call in the activity:

```ts
if (lifecycle?.foundSnapshot && input.turnIndex === 0) {
    await removeFolderOfEarlierUse(lifecycle);
    const row = catalog ? await cmsRetryCritical(/* label */, () => catalog!.getSession(input.sessionId), /* log */) : null;
    const laterTurnStarted = typeof row?.turnHigh === "number" && row.turnHigh > 0;
    const deleted = catalog != null && (!row || row.deletedAt != null);
    if (!laterTurnStarted && !deleted) await discardSnapshotOfEarlierUse(lifecycle);
}
```

The folder goes before the row read and the delete. An attempt that fails or dies there leaves no clean folder of the earlier use. The outcome of `runTurnPreamble` keeps its shape: the finding travels on the context object. The lossy replay is a later block of the same activity and does not pass this code.

## Step 5: Comments

| File | Change |
|---|---|
| `packages/sdk/src/session-lifecycle.ts` | The doc comment of `attemptStoreRecovery` no longer says that the replay's reset deletes the store. |
| `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-store.ts` | The `// TLA+: … Open` comment moves from `delete` to `discardSnapshot`. |

## Step 6: The Existing Promise Tests

File `packages/sdk/test/local/turn-consistency-findings.test.js`.

| Test | Change |
|---|---|
| F2, "promise P1: the turn that was reported as saved is still in the store" | `it.fails(` becomes `it(` |
| F11, "promise P1: the saved turn 1 is still in the store after turn 2" | `it.fails(` becomes `it(` |
| Header comment | Two lines say that issue 520 fixed F2 and F11 and that their promise tests are ordinary tests |

## Step 7: The Formal Model

Folder `docs/formal/session-consistency/`.

| File | Change |
|---|---|
| `TurnConsistency.tla` | New constants `F520a`, `F520b` and `Reuse0`. `"lossy-guard" \in Fix` becomes `F520a`. `"first-reset" \notin Fix` becomes `~F520b`. Both names leave `Fixes`. With `F520b`, `Open` and `OpenFail` take the conditional discard (`Discards`), and the new action `DiscardFail` is its failure. New check `Inv_NewSessionStartsFresh`, new fault `no-first-discard`, new witness check `W_NoFirstDiscard`. |
| `gen-cases.py` | `MAIN` gets `F520a=True, F520b=True, Reuse0=False`. Every `find.f2-*` and `find.f11-*` case expects a pass. Each gets an `old.520-*` twin with the flags off that expects the violation. New cases for the reused id, the fault and the witness. The left-out lists and the witnesses are derived again by runs. |
| `cases.json`, `cases.tsv`, `tlc-templates.json` | Generated by `gen-cases.py` |
| `README.md`, `TurnConsistency.plain.md`, `promises.md`, `REVIEW.md` | The bound code, the results table, findings F2, F11, F16 and F17, the proposed fixes, the known bugs and the step lists |
| `CORRESPONDENCE-e5785173.md` | Renamed to the commit of the code. The rows of `Open`, `OpenFail`, `DiscardFail`, `Recov`, `Lossy` and `LossyFail` describe the new code. Lines after the changed blocks move. |
| `SHA256SUMS` | Regenerated |

Then run all cases and compare each result with its expectation. Run `check-annotations.py`.

If a promise case fails after the move, read its counterexample. Record a real trace as a finding with its own case. The runs did this for findings F16 and F17 (design spec, "What the Fix Does Not Cover").

## Step 8: Commit Order

| Commit | Content |
|---|---|
| 1 | `docs/botdocs/issue-520/`: the three specs |
| 2 | The new test file and the code of the first review round |
| 3 | The formal model of the first review round |
| 4 | Corrections to the specs |
| 5 | Second review round: the code and tests of Step 3 and Step 4 |
| 6 | Second review round: the formal model and the specs |

Each commit uses the bot identity through `git -c user.name=… -c user.email=…`.

## Review Focus

| Risk | Where it is tested |
|---|---|
| The thrown error carries the missing-state marker and fails the session for good | New test R4 |
| The thrown error is read as a credential failure | New test R6 |
| The lossy replay no longer runs when nothing is stored | New control K1; existing `turn-control-run-turn.test.js` |
| The explicit reset stops deleting the stored snapshot | New control K2 |
| A stale lossy replay deletes the retry's snapshot | New test R5; model case `find.f11-stale-lossy-delete` |
| A reused session id resumes the earlier conversation | New test D1; model cases `tc.reuse`, `fault.no-first-discard` |
| A stale first attempt discards a newer save | New tests D2 and D3; model cases `find.f2-first-turn-reset`, `tc.stale-attempt-new-safe` |
| A failed discard leaves a clean folder of the earlier use | New tests D4 and D6 |
| The discard deletes a snapshot that it did not name | New tests S1 to S5 |
| A first turn over an old stored snapshot saves a wrong version | Existing live test "Turn 0 Resets Stale Stored Session" |

## Source References

| Claim | File and line at `43f1fe2d1` |
|---|---|
| The block of Step 3 | `packages/sdk/src/session-proxy.ts:3178-3290` |
| `buildLossyReplayMessage`, `stripMissingSessionStatePrefix` | `packages/sdk/src/session-proxy.ts:969-986` |
| The outer catch of the activity | `packages/sdk/src/session-proxy.ts:6402-6410` |
| `_resetSessionState` and its two callers in `getOrCreate` | `packages/sdk/src/session-manager.ts:2767-2796`, `:4366-4374`, `:4426-4437` |
| The public `resetSessionState` | `packages/sdk/src/session-manager.ts:5424-5429` |
| `attemptStoreRecovery` | `packages/sdk/src/session-lifecycle.ts:387-405` |
| The attempt's start and its result type | `packages/sdk/src/session-lifecycle.ts:278-380` |
| The marker of the folder | `packages/sdk/src/snapshot-protocol.ts:196-220` |
| The store's `delete` methods | `packages/sdk/src/blob-store.ts:543-566`, `packages/sdk/src/session-store.ts:1022-1032` |
| The test that compares the start's result exactly | `packages/sdk/test/local/orchestration-composition-rebuild.test.js` |
