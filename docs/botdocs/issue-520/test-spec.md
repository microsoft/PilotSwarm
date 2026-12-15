# Issue 520: Guard-Only Test Spec

**Status:** Bound to product commit `6951613a` on top of `main` (`498c7bf0`).

All 18 tests in `refused-resume-keeps-snapshot.test.js` pass on `6951613a`.
The five new classifier-isolation tests fail on `c5c9a625` specifically on the real orchestration classifier functions (`isAuthFailureError` or `isCopilotConnectionClosedError`).

## Real Code vs Test Doubles

All 18 tests use the real `FilesystemSessionStore`, and real `runTurnPreamble` / `runTurnCommit` wherever a snapshot is saved.
The 10 thrown-error guard tests call the real `isAuthFailureError` and `isCopilotConnectionClosedError` classifiers; the retry and typed-result tests do not call classifiers, and the two reset controls do not run `runTurn`.

| Test Group | Real Code Executed | Test Doubles |
|---|---|---|
| Guard refusal, classifier-isolation, and typed-error tests (14 tests) | Real `runTurn` activity, real `attemptStoreRecovery`, real outer catch, real classifiers. | Fake `SessionManager.getOrCreate` script (delegates `turnIndex: 0` to real `SessionManager`, never reached when guarded); fake Copilot SDK; `Proxy` store for injected probe/download faults. |
| Control: successful second open (1 test) | Real `runTurn`, real `attemptStoreRecovery`, real commit. | Fake `getOrCreate` refuses once then returns stub session; fake turn appends event line. |
| Control: nothing stored lossy replay (1 test) | Real `runTurn`, real `attemptStoreRecovery` returning `null`, real `session.lossy_handoff` recording. | Fake `getOrCreate` throws missing-state on turn 1 and builds a fresh layout on turn 0 (does not call real `SessionManager`). |
| Controls: first-turn reset and explicit reset (2 tests) | Real `SessionManager.getOrCreate(..., { turnIndex: 0 })` and real `SessionManager.resetSessionState`. | Fake Copilot SDK client (`createSession` / `resumeSession` return stub handles). |

## Guard Tests (`refused-resume-keeps-snapshot.test.js`)

| Test Case | Fails on `c5c9a625` | What It Proves |
|---|---|---|
| Resume refused twice fails with fixed guard message and keeps snapshot | Yes (message changed to fixed constant) | Two refusals throw `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE`, match no classifier, keep `cause`, skip lossy replay, keep version 1. |
| Retry of that turn runs on saved conversation and saves version 2 | No (already fixed on `c5c9a625`; fails on `main`) | Manual second activity call (`retryCount: 1`) resumes version 1 and commits version 2 with turns 1 and 2. |
| Failed recovery probe fails with fixed guard message | Yes (raw error on `c5c9a625`) | Thrown `probeSnapshot` throws fixed constant message with original error in `cause` and keeps version 1. |
| Failed recovery download fails with fixed guard message | Yes (raw error on `c5c9a625`) | Thrown `hydrateSnapshot` throws fixed constant message with original error in `cause` and keeps version 1. |
| Second open cause carrying `SESSION_STATE_MISSING_PREFIX` throws without prefix | Yes (message changed to fixed constant) | Thrown message omits `SESSION_STATE_MISSING_PREFIX`, matches no classifier, preserves `cause`, keeps version 1. |
| Stored version `401` matches no classifier and keeps cause | Yes (message changed to fixed constant) | Hydrated version `401` does not trip `isAuthFailureError` or `isCopilotConnectionClosedError`. |
| Classifier isolation: session ID `session-401` | Yes (`isAuthFailureError` returned `true`) | Session ID holding `401` does not trip `isAuthFailureError`. |
| Classifier isolation: second open fails with `Connection is closed` | Yes (`isCopilotConnectionClosedError` returned `true`) | Second open transport text does not enter the unbounded transport retry loop. |
| Classifier isolation: second open fails with `HTTP 401` text | Yes (`isAuthFailureError` returned `true`) | Second open `401` text does not trip `isAuthFailureError`. |
| Classifier isolation: recovery probe fails with `unauthorized` | Yes (`isAuthFailureError` returned `true`) | Raw storage auth error does not get misclassified as a Copilot credential failure. |
| Classifier isolation: recovery download fails with `Connection is closed` | Yes (`isCopilotConnectionClosedError` returned `true`) | Download transport text does not enter the unbounded transport retry loop. |
| Second open `PackageToolBindingError` keeps its type | No (already passed on `c5c9a625`; fails on `main`) | Outer catch returns `{ type: "error", retryable: false }` and keeps version 1. |
| Second open `BoundAgentPackageUnavailableError` keeps its type | No (already passed on `c5c9a625`; new coverage) | Outer catch returns `{ type: "error", retryable: false }` with message and keeps version 1. |
| Second open `SessionLockAcquireTimeoutError` keeps its type | No (already passed on `c5c9a625`; new coverage) | Outer catch records `session.error` (`session_lock_timeout`), returns `{ type: "error" }`, keeps version 1. |

## Control Tests

| Test Case | Fails on `c5c9a625` | What It Proves |
|---|---|---|
| Control: successful second open after store recovery | Control (passes on `main`, `c5c9a625`, `6951613a`) | Normal refused-resume recovery still runs turn 2 and commits version 2. |
| Control: nothing stored — lossy replay still runs | Control (passes on all) | Confirmed `!exists` probe still enters lossy replay and records `session.lossy_handoff`. |
| Control: first-turn open still resets and deletes stored snapshot | Control (passes on all) | Real `SessionManager.getOrCreate` with `turnIndex: 0` still deletes stored snapshot. |
| Control: explicit reset still deletes stored snapshot | Control (passes on all) | `SessionManager.resetSessionState` still removes folder and snapshot. |

## Existing Test Change (Owner Approval Required)

Only one existing test file differs from `main` (`498c7bf0`); zero existing test lines changed in this fix round.

| File | Old Line | New Line | Reason |
|---|---|---|---|
| `packages/sdk/test/local/turn-consistency-findings.test.js` | `it.fails("promise P1: the saved turn 1 is still in the store after turn 2", () => {` | `it("promise P1: the saved turn 1 is still in the store after turn 2", () => {` | Guard closes F11; F1, F2, and F3 remain `it.fails`. |

## Directed Formal Verification (`TurnConsistency.tla`)

`SnapshotStore.tla` is byte-for-byte identical to `main` (`364` cases, `SHA256SUMS OK`, 0 TLC runs).
`TurnConsistency.tla` (`193` cases, `SHA256SUMS OK`) ran directed TLC on all `22` new, edited, and `BRefuse > 0` cases (`22/22` as expected, `0` timeouts). This includes 3-attempt `wit.520-guard-gives-up` (`830` states) and shipped-settings `wit.520-stale-lossy-delete` (`246,336` states).

## Source References

| Item | Location | Commit |
|---|---|---|
| Guard and control tests | `packages/sdk/test/local/refused-resume-keeps-snapshot.test.js` | `6951613a` |
| Flipped F11 regression test | `packages/sdk/test/local/turn-consistency-findings.test.js:331` | `b48d49b6` |
| Directed model case generator | `docs/formal/session-consistency/gen-cases.py` | `098751f2` |
