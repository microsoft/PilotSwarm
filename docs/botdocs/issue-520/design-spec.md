# Issue 520: Refused Resume Lossy-Replay Guard (Design Spec)

**Status:** Guard-only scope, bound to product commit `6951613a` on top of `main` (`498c7bf0`).

When the Copilot SDK refuses to resume a saved session, the worker tries one store recovery and a second open.
Before this change, any failure during recovery or the second open entered a lossy replay that deleted the intact snapshot.
This change guards that fallback so it deletes nothing and runs lossy replay only when the recovery probe answers "nothing stored."

## Consequence for Users

Every non-typed guard failure throws one fixed constant sentence containing no session ID, version, digits, cause text, or classifier tokens.
Every guard failure therefore enters the orchestration's generic bounded retry path.
When the underlying cause is a real credential or connection failure, the user sees the generic failure text for that turn; the original error stays in `error.cause` and worker trace.

| Stage (Current Orchestration `1.0.88`) | Delay | Worker Handoff | Session State and User View |
|---|---|---|---|
| Attempt 1 fails | 15 s | Releases worker affinity when durable storage is enabled | Status `error`: `Could not recover session state. No fresh replay was attempted. (retry 1/3 in 15s)`. Deletes nothing. |
| Attempt 2 fails | 30 s | Releases worker affinity when durable storage is enabled | Status `error`: `Could not recover session state. No fresh replay was attempted. (retry 2/3 in 30s)`. Deletes nothing. |
| Attempt 3 fails | None (exhausted) | None | Sets `blockedError`, writes `latestResponse` (`error`), updates CMS to `error` (`closeControls: true`), records one `session.error`. Clears steers and key, resets `retryCount = 0`, notifies parent. Failed prompt is not re-queued. |
| Next accepted prompt | Immediate | Runs normally | Clears `blockedError` and starts a fresh 3-attempt budget (`retryCount = 0`). |

Sessions still replaying on older frozen orchestration versions run the same `runTurn` activity and use their own exhaustion handler.
On frozen `1.0.82`, generic exhaustion publishes transient `error` status and writes CMS `error` (`closeControls: true`). It does not set `blockedError`, write `latestResponse`, record `session.error`, or notify a parent.

## Background

A worker runs one session turn inside the `runTurn` activity.
When the Copilot SDK refuses to resume a session, `runTurn` runs one store recovery before considering a fresh conversation.

| Term | Meaning |
|---|---|
| `runTurn` | Worker activity that opens the session, runs the model, and commits the next snapshot version. |
| `attemptStoreRecovery` | Last-resort recovery helper. Probes the store, restores the snapshot if one exists, or returns `null` when nothing is stored. |
| Lossy replay | Fallback that opens the session with `turnIndex: 0`, resets stored state, and runs the turn on an empty conversation. |
| Versioned snapshot protocol | Path active when the worker holds a versioned `SessionStateStore` and the payload carries snapshot coordinates (`lifecycle != null`). |
| `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` | Private constant (`Could not recover session state. No fresh replay was attempted.`) thrown for every non-typed guard failure. |

## Repro

Session `S1` saved turn 1 as version 1 in the snapshot store.
Worker B picks up turn 2.

| Step | What Happens | Stored Snapshot |
|---|---|---|
| 1 | Worker B restores version 1 and calls `getOrCreate` for turn 2. | Version 1 (turn 1) |
| 2 | The Copilot SDK refuses the resume (`Session not found: S1`). | Version 1 (turn 1) |
| 3 | `runTurn` calls `attemptStoreRecovery`, which restores version 1 again. | Version 1 (turn 1) |
| 4 | `runTurn` calls `getOrCreate` a second time. The SDK refuses again. | Version 1 (turn 1) |
| 5 | The surrounding `try / catch` swallows the error and falls through to lossy replay. | Version 1 (turn 1) |
| 6 | Lossy replay calls `getOrCreate` with `turnIndex: 0`. Its reset deletes version 1. | Deleted (empty) |
| 7 | Turn 2 runs on an empty conversation and commits version 2 without turn 1. | Version 2 (turn 2 only — wrong) |

The same loss occurs in step 3 if the recovery probe throws or the snapshot download fails.

## Why It Happens

In `runTurn`, one `try / catch` wrapped both `attemptStoreRecovery` and the second `getOrCreate` call.
Its `catch` cleared `session` and fell through to the lossy-replay block below.
Because `attemptStoreRecovery` returns `null` only when `!probe.exists`, a thrown probe, download, or second-open error is not "nothing stored."

## The Fix on the Same Repro

Remove the swallowing `try / catch`.
Throw `new Error(STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE, { cause })` on any probe, download, or non-typed second-open failure, and write the session ID and cause to worker trace only.

| Step | What Happens | Stored Snapshot |
|---|---|---|
| 1 | Worker B restores version 1 and calls `getOrCreate` for turn 2. | Version 1 (turn 1) |
| 2 | The Copilot SDK refuses the resume (`Session not found: S1`). | Version 1 (turn 1) |
| 3 | `runTurn` calls `attemptStoreRecovery`, which restores version 1 again. | Version 1 (turn 1) |
| 4 | `runTurn` calls `getOrCreate` a second time. The SDK refuses again. | Version 1 (turn 1) |
| 5 | **Changed:** `runTurn` logs the session ID and cause in trace and throws `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }`. No lossy replay runs. | Version 1 (turn 1) |
| 6 | **Changed:** The orchestration retries turn 2 after 15 s (releasing worker affinity when durable storage is enabled). | Version 1 (turn 1) |
| 7 | **Changed:** On retry, the SDK resumes version 1, runs turn 2 with turn 1 intact, and commits version 2. | Version 2 (turns 1 and 2 — right) |

Second path (persistent refusal): attempts 2 and 3 fail with the same constant message, and the orchestration parks in `error` after attempt 3.
This guarded fallback deletes nothing, so version 1 remains intact unless an unrelated earlier or concurrent reset deletes it.

## Guard Failure Outcomes

The orchestration classifies thrown activity errors by message text.
Using one constant sentence guarantees no guard throw matches missing-state, credential (`isAuthFailureError`), or transport (`isCopilotConnectionClosedError`) classifiers.

| Failure in Guard | Guard Behavior | Outer Catch / Orchestration Outcome |
|---|---|---|
| Recovery probe or download throws | Trace session ID and cause; throw `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }`. | Generic bounded retry (3 attempts, then `error`). |
| Second `getOrCreate` throws `PackageToolBindingError` or `BoundAgentPackageUnavailableError` | Rethrow unchanged (on `main`, the inner catch swallowed these into lossy replay). | `runTurn` outer catch returns `{ type: "error", retryable: false }`. |
| Second `getOrCreate` throws `SessionLockAcquireTimeoutError` | Rethrow unchanged (on `main`, the inner catch swallowed it into lossy replay). | `runTurn` outer catch records `session.error` (`session_lock_timeout`), updates CMS `error`, returns `{ type: "error" }`. |
| Second `getOrCreate` throws any other error | Trace session ID, version, and cause; throw `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` with `{ cause }`. | Generic bounded retry (3 attempts, then `error`). |

## What the Fix Does Not Cover

"The snapshot is kept" means only that this guarded fallback deletes nothing.
Seven paths remain unchanged from `main`.

| Uncovered Path | Example |
|---|---|
| F2: stale first attempt's turn-0 reset | Worker A starts turn 1 and loses its lock. Worker B retries and saves version 1. Worker A then runs turn-0 reset and deletes version 1. |
| Stale lossy delete on a later turn after an absent probe | A session with no saved turn has a failed CMS record on turn 2. Worker A loses its lock after its recovery probe saw nothing stored. Worker B saves turn 2, and Worker A's lossy replay deletes it (`wit.520-stale-lossy-delete`). |
| Reused session ID | A caller starts a new turn-0 session using an ID that still holds a stored snapshot from an earlier use. The turn-0 reset deletes that snapshot. |
| Paths outside the versioned snapshot protocol | A custom `SessionStateStore` without versioned methods, or a payload without snapshot coordinates (`lifecycle == null`), runs the unchanged `main` path. |
| Live transcript-corruption reset | During a model run, a tool-call transcript corruption error triggers `resetSessionState` and a fresh replay in `runTurn`. |
| Epoch-start reset | Opening the first turn of a fresh transcript epoch runs `_resetSessionStateForEpoch` to clear local state and create a fresh SDK session. |
| Transcript epoch omitted on the second open | The recovery's second `getOrCreate` call does not pass `transcriptEpoch`, unchanged from `main`. |

## Moved to a Follow-Up

Earlier revisions of PR 525 (up to `8ff341b1`) also changed the first-turn reset and added conditional `discardSnapshot` on both session stores.
Three independent review rounds found zero defects in the guard and five remaining blockers in the conditional delete and reset change.
The owner moved the conditional delete and reset redesign to a separate follow-up issue.
The full earlier design remains in this PR's git history up to commit `8ff341b1`.

| Open Point Moved to Follow-Up | Summary |
|---|---|
| Delete before the open | Deleting before `getOrCreate` succeeds can discard an earlier snapshot even when the new open fails. |
| Public store option | Avoiding a new option on `getOrCreate` while supporting custom stores without conditional delete needed a wider design. |
| Reuse freshness after a refused delete | A reused session ID must not resume an earlier conversation if the conditional delete is refused. |
| Stale save base | A failed recovery or reset can leave `lifecycleBaseVersion` pointing at a stale base version. |
| Old fixed-name format | Legacy fixed-name filesystem archives (`<id>.tar.gz` without `tarFile`) still had a two-file delete window. |
| Reaped filesystem lock | Another writer can replace a snapshot after a stale filesystem commit lock is reaped. |

## What This Adds

| Surface | Change |
|---|---|
| New public exports, fields, flags, settings, or options | None |
| New event types, stored columns, or migrations | None |
| New store interface methods or extra store reads | None |
| Internal constant | Private `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` in `session-proxy.ts` |

## Alternatives Considered

| Alternative | Why Not Chosen |
|---|---|
| Interpolate session ID or cause text into the thrown message | Session ID `session-401` or cause text (`Connection is closed`, `unauthorized`) trips orchestration text classifiers, causing misclassified credential stops or unbounded transport hand-off loops. |
| Keep conditional `discardSnapshot` and reset changes in PR 525 | Six open design points remained after three review rounds; shipping the guard closes F11 without a lost lock now. |
| Add a new error class or orchestration classifier branch | Unnecessary across the durable activity boundary; one constant message achieves bounded generic retry with zero wire changes. |

## Compatibility

No orchestration version bump, CMS migration, wire format change, or store interface change is introduced.
Existing durable histories replay through the same definitions.

## Factory Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local test suite on final head | Parent-owned | Scaled-out all-providers suite run by parent after push; build, lint, SDK unit, API, and targeted local tests pass on `pse-devws8`. |
| F2 No existing test changed without approval | Met | Only F11 in `turn-consistency-findings.test.js` flipped from `it.fails` to `it`; listed for owner approval. |
| F3 No workaround | Met | Direct removal of the swallowing `catch` and one fixed constant guard message. |
| F4 Component model updated | Met | `TurnConsistency.tla` bound to `6951613a` (`193` cases, `22/22` directed TLC pass, `118/118` annotations match); `SnapshotStore` identical to `main`. |
| F5 Cross-family adversarial review on final diff | Parent-owned | Independent review runs on the pushed head. |
| F6 Explicit list of what the PR adds | Met | Documented in "What This Adds" above (no new public surface). |
| F7 No personal email address anywhere | Met | Verified with `scripts/check-repository-privacy.mjs`. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:1015-1024` | `6951613a` |
| Guarded `attemptStoreRecovery` and second `getOrCreate` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:3270-3316` | `6951613a` |
| `runTurn` outer catch typed errors | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:6548-6585` | `6951613a` |
| `attemptStoreRecovery` contract comment | `microsoft/PilotSwarm` | `packages/sdk/src/session-lifecycle.ts:392-400` | `6951613a` |
| Text classifiers (`isAuthFailureError`, `isCopilotConnectionClosedError`) | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/utils.ts:298-311` | `498c7bf0` |
| Current `1.0.88` retry catch and `handleGenericRetry` | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/turn.ts:342-405,715-765` | `498c7bf0` |
| Frozen `1.0.82` generic exhaustion handler | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration_1_0_82/turn.ts:310-333` | `498c7bf0` |
| Live transcript-corruption reset | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:6056-6075` | `498c7bf0` |
| Epoch-start reset | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:4540-4560` | `498c7bf0` |
| Next accepted prompt clears `blockedError` | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/queue.ts:1180` | `498c7bf0` |
| Guard model (`F520`, `Recov`, witnesses) | `microsoft/PilotSwarm` | `docs/formal/session-consistency/TurnConsistency.tla` | `098751f2` |
