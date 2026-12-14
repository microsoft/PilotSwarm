# Issue 520: Guard-Only Test Spec

**Status:** Bound to product commit `b48d49b6` on top of `main` (`498c7bf0`).

Every guard test in `refused-resume-keeps-snapshot.test.js` fails on `main` (`498c7bf0`) and passes on `b48d49b6`.
Every control test passes on both `498c7bf0` and `b48d49b6`.

## New Guard Tests

All tests run the real `runTurn` activity, real `runTurnPreamble` and `runTurnCommit`, real `FilesystemSessionStore`, and real `SessionManager` turn-0 reset with a fake Copilot SDK.

| Test Case | Fails on `main` (`498c7bf0`) | What It Proves |
|---|---|---|
| A resume refused twice fails the attempt and keeps the stored snapshot | Yes | Two refusals throw the retryable guard error, skip lossy replay, and keep version 1 with turn 1 intact. |
| The retry of that turn runs on the saved conversation and saves the next version | Yes | After attempt 1 throws, attempt 2 (`retryCount: 1`) resumes version 1 and commits version 2 with turns 1 and 2. |
| A failed recovery probe fails the attempt and keeps the stored snapshot | Yes | A thrown `probeSnapshot` on recovery rethrows without lossy replay and keeps version 1 intact. |
| A failed recovery download fails the attempt and keeps the stored snapshot | Yes | A thrown `hydrateSnapshot` on recovery rethrows without lossy replay and keeps version 1 intact. |
| A second open that reports a missing state does not fail the session | Yes | `SESSION_STATE_MISSING_PREFIX` is stripped from the thrown message so the orchestration retries instead of permanently failing. |
| The attempt's error is retried whatever the stored version is, and keeps its cause | Yes | Stored version `401` does not trigger `isAuthFailureError` or `isCopilotConnectionClosedError`, and `error.cause` is preserved. |
| A second open that fails with a package-tool binding error keeps its type | Yes | `PackageToolBindingError` is not wrapped and returns `{ type: "error", retryable: false }` with version 1 intact. |

## Control Tests

| Test Case | Fails on `main` (`498c7bf0`) | What It Proves |
|---|---|---|
| Control: nothing stored — the lossy replay still runs | Control (passes on both) | When `probeSnapshot` answers `!exists`, lossy replay still runs and records `session.lossy_handoff`. |
| Control: a first-turn open still resets and deletes the stored snapshot as on main | Control (passes on both) | Real `SessionManager.getOrCreate` with `turnIndex: 0` still deletes the stored snapshot. |
| Control: the explicit reset still deletes the stored snapshot | Control (passes on both) | `SessionManager.resetSessionState` still removes both the local folder and the stored snapshot. |

## Existing Test Change (Owner Approval Required)

Only one existing test file differs from `main` (`498c7bf0`).

| File | Old Line | New Line | Reason |
|---|---|---|---|
| `packages/sdk/test/local/turn-consistency-findings.test.js` | `it.fails("promise P1: the saved turn 1 is still in the store after turn 2", () => {` | `it("promise P1: the saved turn 1 is still in the store after turn 2", () => {` | Finding F11 now passes with the guard; Vitest fails a passing `it.fails` test. F1, F2, and F3 stay `it.fails`. |

## Directed Formal Verification (`TurnConsistency.tla`)

`SnapshotStore.tla` (`docs/formal/session-orchestration/`) is identical to `main` and requires no TLC run.
`TurnConsistency.tla` (`docs/formal/session-consistency/`) ran TLC strictly on the `39` new, edited, or syntactically `Recov`-guard-reachable cases out of `192`.
The other `153` cases have identical `.cfg` files (except the unreached `F520 = TRUE`) and are syntactically unable to execute any `F520`-guarded branch.

| Directed Subset | Count | Result |
|---|---|---|
| Closed F11 promises (`find.f11-*`) + `tc.refuse-twice` | 7 | 7 PASS |
| Pre-520 comparison twins (`old.520-f11-*`, `F520 = FALSE`) | 6 | 6 expected violations |
| Guard witnesses (`wit.520-guard-throws`, `wit.520-guard-gives-up`) | 2 | 2 expected violations |
| Open findings (`find.f11-stale-lossy-delete`, `find.f4f-stale-failed-write`, `find.f15-*`) | 4 | 4 expected violations |
| Other edited/reachable promises, fixes, faults, witnesses, and `tc.live` | 20 | 20 as expected |
| **Total directed cases** | **39** | **39 of 39 as expected, 0 timeouts** |

## Source References

| Item | Location | Commit |
|---|---|---|
| Guard and control tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js` | `b48d49b6` |
| Flipped F11 regression test | `packages/sdk/test/local/turn-consistency-findings.test.js:331` | `b48d49b6` |
| Directed model case generator | `docs/formal/session-consistency/gen-cases.py` | `8814645a` |
