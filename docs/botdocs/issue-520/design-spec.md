# Issue 520: Refused Resume Lossy-Replay Guard (Design Spec)

**Status:** Guard-only scope, bound to product commit `b48d49b6` on top of `main` (`498c7bf0`).

When the Copilot SDK refuses to resume a saved session, the worker tries to restore the stored snapshot and resume again.
Before this change, any failure during recovery or the second open fell into a lossy replay that deleted the intact stored snapshot.
This change guards the lossy replay so it runs only when the recovery probe answers "nothing stored."

## Consequence for Users

When the SDK keeps refusing to resume a session with a stored snapshot, the turn fails instead of answering from an empty conversation.
The orchestration retries the turn under the same turn key, up to 3 attempts. After attempt 3 fails, the session parks in state `error` with its saved conversation intact.

| Stage | Delay | Worker Handoff | Session State and User View |
|---|---|---|---|
| Attempt 1 fails | 15 s | Releases worker affinity when blob storage is enabled | Status `error`: `<cause> (retry 1/3 in 15s)`. Stored snapshot stays intact. |
| Attempt 2 fails | 30 s | Releases worker affinity when blob storage is enabled | Status `error`: `<cause> (retry 2/3 in 30s)`. Stored snapshot stays intact. |
| Attempt 3 fails | None (exhausted) | None | State `error` with `retriesExhausted: true`. CMS row moves to `error` and closes controls. Records one `session.error` event. Failed prompt is not re-queued. |
| Next accepted prompt | Immediate | Runs normally | Clears the blocked error and starts a fresh 3-attempt retry budget (`retryCount = 0`). |

## Background

A PilotSwarm worker runs one session turn inside the `runTurn` activity.
When the Copilot SDK refuses to resume a session, `runTurn` tries one store recovery before falling back to a fresh conversation.

| Term | Meaning |
|---|---|
| `runTurn` | The worker activity that opens the session, runs the model, and commits the next snapshot version. |
| `attemptStoreRecovery` | Last-resort recovery helper. Probes the store, restores the committed snapshot if one exists, or returns `null` when nothing is stored. |
| Lossy replay | Fallback that opens the session with `turnIndex: 0`, resets stored state, and runs the turn on an empty conversation. |
| Versioned snapshot protocol | Path used when the worker has a versioned `SessionStateStore` and the turn payload carries snapshot coordinates (`lifecycle != null`). |
| `SESSION_STATE_MISSING_PREFIX` | Error prefix that tells the orchestration to fail the session permanently without retrying. |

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
The caller sees a reply that forgets turn 1, and turn 1 is gone from the store.

## Why It Happens

In `runTurn`, a single `try / catch` wraps both `attemptStoreRecovery` and the second `getOrCreate` call.
The `catch` block clears `session` and lets control continue to the lossy-replay block below.
Because `attemptStoreRecovery` returns `null` only when the probe reports `!probe.exists`, throwing an error is not "nothing stored."
A stale code comment claimed that the lossy replay was reachable only when the store was empty, but the `catch` broke that invariant.

## The Fix on the Same Repro

Remove the swallowing `try / catch` around `attemptStoreRecovery` and the second `getOrCreate`.
Let probe or download errors fail the attempt, and wrap non-typed second-open errors with a retryable message that keeps the cause.

| Step | What Happens | Stored Snapshot |
|---|---|---|
| 1 | Worker B restores version 1 and calls `getOrCreate` for turn 2. | Version 1 (turn 1) |
| 2 | The Copilot SDK refuses the resume (`Session not found: S1`). | Version 1 (turn 1) |
| 3 | `runTurn` calls `attemptStoreRecovery`, which restores version 1 again. | Version 1 (turn 1) |
| 4 | `runTurn` calls `getOrCreate` a second time. The SDK refuses again. | Version 1 (turn 1) |
| 5 | **Changed:** `runTurn` throws a retryable error naming `S1` and the stripped cause. No lossy replay runs. | Version 1 (turn 1) |
| 6 | **Changed:** The orchestration retries turn 2 after 15 s (releasing worker affinity on blob-backed stamps). | Version 1 (turn 1) |
| 7 | **Changed:** On retry, the SDK resumes version 1, runs turn 2 with turn 1 intact, and commits version 2. | Version 2 (turns 1 and 2 — right) |

Second path (persistent refusal): if attempts 2 and 3 also fail, the orchestration stops retrying after attempt 3.
The session parks in state `error`, and version 1 stays intact in the store for later inspection or a future prompt.

## Error Classification Rules

The orchestration classifies thrown activity errors by message text and by typed activity results.
The guard preserves both contracts on the second `getOrCreate` failure.

| Failure Kind | Guard Action | Orchestration Result |
|---|---|---|
| `PackageToolBindingError`, `BoundAgentPackageUnavailableError`, or lock-acquire timeout | Rethrow unchanged so `runTurn`'s outer catch returns a typed non-retryable or lock result. | Keeps exact main behavior. |
| Second open message carries `SESSION_STATE_MISSING_PREFIX` | Strip the prefix inside `buildStoredSnapshotResumeFailureMessage` and attach `{ cause }`. | Retried up to 3 times instead of failing the session permanently. |
| Stored snapshot version is `401` (or another HTTP code) | Omit the snapshot version number from the thrown message text (log it in trace only). | Never misclassified by `isAuthFailureError` as an HTTP 401 credential failure. |
| Cause itself is a credential or connection-closed failure | Keep the cause text verbatim after `Cause: `. | Existing auth and connection-closed classifiers still match the cause. |
| Recovery probe or download throws | Trace and rethrow the store error unchanged. | Retried up to 3 times; stored snapshot stays intact. |

## What the Fix Does Not Cover

This PR scopes to the pre-open refused-resume guard on the versioned snapshot protocol.
Three cases remain unchanged from `main`.

| Uncovered Case | Example |
|---|---|
| Stale first attempt after a lost lock (F2 and `find.f11-stale-lossy-delete`) | Worker A starts turn 1 and loses its activity lock. Worker B retries and saves version 1. Worker A then runs turn-0 reset and deletes version 1. Same as `main`. |
| Reused session ID | A caller starts a new turn-0 session using an ID that still has a stored snapshot from an earlier use. The turn-0 reset deletes that snapshot. Same as `main`. |
| Non-versioned stores or payloads without snapshot coordinates | A custom `SessionStateStore` without versioned methods, or a turn payload with no `snapshot` field, has `lifecycle == null` and runs the `main` path unchanged. |

## Moved to a Follow-Up

Earlier revisions of PR 525 (up to commit `8ff341b1`) also changed the first-turn reset and added a conditional `discardSnapshot` method on both stores.
Three independent review rounds found zero defects in the guard and five remaining blockers in the conditional delete and reset change.
The owner moved the conditional delete and reset redesign to a separate follow-up issue.
The full earlier design and storage model remain preserved in this PR's git history up to commit `8ff341b1`.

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
| Internal helper | Private function `buildStoredSnapshotResumeFailureMessage` in `session-proxy.ts` |

## Alternatives Considered

| Alternative | Why Not Chosen |
|---|---|
| Keep the conditional `discardSnapshot` and reset change in PR 525 | Six open design points remained after three review rounds; shipping the guard now closes the high-impact F11 data loss cleanly. |
| Return a non-retryable fatal error on a second refused resume | A transient worker or SDK refusal would permanently kill the session instead of recovering on another worker after affinity release. |
| Include the snapshot version in the thrown error message | Version `401` or `403` would trip `isAuthFailureError` and suppress retries. |

## Compatibility

No orchestration version bump, CMS migration, wire format change, or store interface change is introduced.
Existing workers and new workers interoperate with no rollout constraint beyond the rest of the release.

## Factory Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local test suite on final head | Parent-owned | Scaled-out all-providers and full local suite run by parent after push; targeted SDK unit, API, and 17 local suites pass on `pse-devws8`. |
| F2 No existing test changed without approval | Met | Only one `it.fails` flipped to `it` in `turn-consistency-findings.test.js` (F11); listed for owner approval. |
| F3 No workaround | Met | Direct removal of the swallowing `catch` and exact error-classification preservation. |
| F4 Component model updated | Met | `TurnConsistency.tla` updated (`F520`), 39/39 directed TLC cases pass, 118/118 annotations match; `SnapshotStore` restored byte-for-byte to `main`. |
| F5 Cross-family adversarial review on final diff | Parent-owned | Independent review runs on the pushed guard-only head. |
| F6 Explicit list of what the PR adds | Met | Documented in "What This Adds" above (no new public surface). |
| F7 No personal email address anywhere | Met | Verified with `scripts/check-repository-privacy.mjs`. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| Guarded `attemptStoreRecovery` and second `getOrCreate` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:3270-3314` | `b48d49b6` |
| `buildStoredSnapshotResumeFailureMessage` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:1015-1025` | `b48d49b6` |
| `attemptStoreRecovery` return contract comment | `microsoft/PilotSwarm` | `packages/sdk/src/session-lifecycle.ts:392-400` | `b48d49b6` |
| Retry limit (`MAX_RETRIES = 3`) | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/state.ts:594` | `498c7bf0` |
| Retry backoff (15 s, 30 s), affinity release, exhaustion to `error` | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/turn.ts:1388-1455` | `498c7bf0` |
| Next accepted prompt clears `blockedError` | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/queue.ts:1180` | `498c7bf0` |
| Guard model (`F520`, `Recov`, witnesses) | `microsoft/PilotSwarm` | `docs/formal/session-consistency/TurnConsistency.tla` | `8814645a` |
