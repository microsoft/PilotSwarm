# Design Spec: A Refused Resume Keeps the Stored Snapshot

Status: **PROPOSED** (2026-12-12 PST). Issue 520. Stacked on PR 514, branch `waldemort/issue-507-turn-consistency-model`, commit `43f1fe2d1`. Main is `e72cfe00e`.

## Summary

A session can lose its whole saved conversation when the Copilot SDK refuses to resume it. The worker then starts the session again from nothing and deletes the saved copy, although that copy is intact.

With this change, a fallback path never deletes the saved copy. When the saved copy exists and the session cannot resume, the attempt fails and is retried.

## Background

A worker runs each prompt of a session as one attempt. Before the model runs, the attempt opens the session: it resumes the Copilot SDK session from the session folder on the worker's disk. After the model runs, the attempt saves the folder to the snapshot store as the next version.

| Name | Meaning |
|---|---|
| Stored snapshot | The saved copy of the session folder in the snapshot store. It has a version number. |
| Refused resume | The Copilot SDK answers `Session not found` when the worker asks it to resume the session. |
| Store recovery | After a refused resume, the attempt restores the stored snapshot to disk and resumes one more time. |
| Lossy replay | The last fallback. The attempt opens the session as a first turn, with an empty conversation, and runs the prompt on it. |
| First-turn reset | What an open as a first turn does to old state. Today it removes the folder and deletes the stored snapshot. |

## Repro

Session `S1` has four saved turns. The store holds version 4. The user sends prompt 5: "Summarize what we decided."

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A worker takes prompt 5. Its folder matches version 4. | Version 4: turns 1 to 4 |
| 2 | The worker asks the SDK to resume `S1`. The SDK answers `Session not found: S1`. | Version 4 |
| 3 | Store recovery restores version 4 to disk and resumes again. The SDK refuses again. | Version 4 |
| 4 | The lossy replay opens `S1` as a first turn. The first-turn reset deletes the stored snapshot. | Nothing |
| 5 | The model runs prompt 5 on an empty conversation. | Nothing |
| 6 | The attempt saves the folder as version 5. | Version 5: only prompt 5 |

The user gets a reply that knows nothing of turns 1 to 4. The transcript shows a "replaying this turn" notice and no error. Turns 1 to 4 are gone from the session's memory for good.

Step 3 has two more forms with the same end. The recovery's own store call fails, or the second open fails for another reason.

## Why It Happens

The code treats every failure of the store recovery as "nothing is stored". That is false in step 3: the store holds version 4. The lossy replay is safe only when nothing is stored, because its first-turn reset deletes whatever the store holds.

| Evidence | Where |
|---|---|
| One `try` covers the recovery and the second open. Its `catch` goes to the lossy replay for every error. | `runTurn` activity |
| A comment there says the replay's delete is a no-op because the store is empty. No code checks that. | `runTurn` activity |
| The replay opens the session with turn index 0. | `runTurn` activity |
| An open with turn index 0 resets when a folder or a stored snapshot exists. | `getOrCreate` |
| The reset deletes the stored snapshot with no condition and drops the delete's error. | `_resetSessionState` |

The Source References table at the end gives the file and line of each row.

## The Fix

Two rules.

1. **Guard.** The lossy replay starts only when the recovery's probe answered "nothing stored". If the recovery fails, or the second open fails, the attempt fails. The orchestration then retries it.
2. **Reset.** An open as a first turn keeps the stored snapshot. It still removes the warm session, the SDK's record of the session and the folder. This covers a real first turn and the lossy replay.

### The Same Repro With the Fix

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A worker takes prompt 5. Its folder matches version 4. | Version 4: turns 1 to 4 |
| 2 | The SDK refuses the resume. | Version 4 |
| 3 | Store recovery restores version 4 and resumes again. The SDK refuses again. | Version 4 |
| 4 | **The attempt fails. No lossy replay runs.** The error names the kept snapshot. | Version 4 |
| 5 | The orchestration waits 15 seconds and retries prompt 5, on any worker, with the same turn key. | Version 4 |
| 6 | The SDK resumes `S1`. The model runs prompt 5 on turns 1 to 4. | Version 4 |
| 7 | The attempt saves the folder as version 5. | Version 5: turns 1 to 4 and prompt 5 |

The user gets a reply that uses turns 1 to 4. While step 5 waits, the session shows the error and "retry 1/3 in 15s".

The error text of step 4 is:

```text
Could not resume session S1 from its stored snapshot (version 4). The stored snapshot was kept and this turn was not run. Cause: Session not found: S1
```

### Second Trace: The SDK Refuses Every Time

The existing retry rule of the orchestration stops the retries. This change adds no new limit.

| Step | What happens | Store after the step |
|---|---|---|
| 1 to 4 | Attempt 1 fails as above. | Version 4 |
| 5 | After 15 seconds, attempt 2 restores version 4. The SDK refuses twice. Attempt 2 fails. | Version 4 |
| 6 | After 30 more seconds, attempt 3 fails the same way. | Version 4 |
| 7 | The orchestration stops after 3 attempts. It writes the session's state `error`. | Version 4 |

The user sees the session in state `error`. Its text starts with "Failed after 3 attempts: Could not resume session S1 from its stored snapshot (version 4)". Prompt 5 did not run and is not queued again. The stored snapshot is intact. The session stays open: the next prompt the user sends gets three new attempts.

### The Reset Rule on a New Session

The guard alone leaves one path open. It needs a lost activity lock.

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A new session. Attempt 1 takes the first prompt. Its probe finds nothing stored. | Nothing |
| 2 | Attempt 1 loses its lock before it opens the session. Attempt 2 takes the prompt on another worker. | Nothing |
| 3 | Attempt 2 runs the prompt and saves version 1. The user gets the reply. | Version 1: prompt 1 |
| 4 | Attempt 1 goes on. It opens the session as a first turn and finds a stored snapshot. | Today: nothing. **With the fix: version 1.** |
| 5 | Attempt 1 runs the prompt and tries to save. The store already holds this turn. Attempt 1 adopts version 1. | Version 1 |

The same holds when the stale attempt is a lossy replay. Its recovery probe found nothing, the retry saved the turn, and the replay's reset then keeps that snapshot.

## What the Fix Does Not Cover

| Case | Example | What happens |
|---|---|---|
| The stored snapshot can never resume | The session was bound to another SDK version, and the SDK refuses that snapshot on every worker | Every prompt ends in state `error` after 3 attempts. The snapshot stays. No path starts the session fresh by itself. |
| The explicit reset after a corrupted transcript | The model run fails with "tool_calls must be followed by tool messages" | That recovery still deletes the stored snapshot and replays. It is a different path with its own cause. |
| A lost session during the model run | The run itself returns `Session not found` | Unchanged. The activity resumes once more. If that fails, it fails the session. |
| A snapshot that exists before the first turn, when the first turn saves nothing | A client reuses a session id whose old snapshot is still stored, and the user stops the first prompt | The old snapshot stays. The next turn resumes it. Today the first turn deletes it. A first turn that saves replaces it, as today. |
| A first prompt that saved its turn and then gave up | The first prompt's save lands, its reply is lost, later store calls fail, and the orchestration gives up. The next prompt has turn index 0 again. | It starts fresh, as today. Its save then replaces the first prompt's snapshot. Today the open deletes that snapshot. The loss is the same; the model records it as finding F16. |
| A session without a snapshot store | A worker with no blob store | Unchanged. Nothing is stored, so the lossy replay runs as before. |
| The other findings of the turn consistency model | F1, F3 to F10, F12 to F15 | Unchanged. |

## Rejected Alternatives

| Alternative | Why not |
|---|---|
| The guard only | A stale attempt's lossy replay still deletes the snapshot that the retry saved. The model case `old.520-guard-only-stale-lossy-delete` shows it. |
| The reset rule only | The lossy replay still runs on an empty conversation. Its save replaces version 4 with a version 5 that holds less. |
| A conditional delete in the reset | It needs a new store call. It would still delete an intact snapshot that the probe saw. |
| Return an error result instead of failing the attempt | A returned error moves the turn index and the turn key. Nothing ran, so the retry must be the same turn. |
| Fail the session for good | The snapshot is intact. A retry on another worker restores it into an empty folder and can resume. |
| A retry loop inside the activity | The orchestration already retries with a delay, a limit and a worker handoff. |
| A setting that allows the lossy replay over a stored snapshot | The owner asked for no new flag, setting, tool or event type. |

## Compatibility and Risks

| Item | Effect |
|---|---|
| Public surfaces | None changes: no SDK export, route, tool, flag, setting, event type or stored field. |
| Orchestration code | Not changed. The activity already throws for other open failures, and the same catch handles this one. |
| Visible behavior, refused resume with a stored snapshot | Before: the session went on without its history, with a notice. After: the prompt fails and is retried; after 3 attempts the session shows `error`. |
| `session.lossy_handoff` event | No longer recorded in that case, because no lossy replay runs. It is still recorded when nothing is stored. |
| First turn with a stored snapshot | The snapshot is no longer deleted at the open. The turn's save replaces it, with the version check of the store. |
| Fatal classification | The new error never carries the missing-state marker. So the orchestration retries it and does not fail the session. |
| Risk: a session that cannot resume stays in `error` | Accepted. The data is kept, and the first row of "What the Fix Does Not Cover" names it as a follow-up. |

## Rules Relaxed for This Change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | PR 514 wrote the promise tests of F2 and F11 with `it.fails`. They fail once the promise holds. | File `packages/sdk/test/local/turn-consistency-findings.test.js`, two tests. F2: "promise P1: the turn that was reported as saved is still in the store". F11: "promise P1: the saved turn 1 is still in the store after turn 2". Each changes from `it.fails(` to `it(`. The assertions do not change: `expect(seen.storedVersion).toBe(1)` and `expect(seen.turn1RunsInStore).toBe(1)`. The file's header comment gains two lines that say so. | Affan Dar, 2026-12-12 21:50 PST, for issue 520 only |

No other existing test is edited.

## Formal Model

The change is covered by `docs/formal/session-consistency/TurnConsistency.tla`. That model has the two rules as proposed fixes, `lossy-guard` and `first-reset`. This change moves them into the code's behavior as two mode flags.

| Flag | TRUE (the code after this change) | FALSE (the code before) |
|---|---|---|
| `F520a` | The lossy replay starts only after the recovery's probe answered "nothing stored" | Every failed recovery goes to the lossy replay |
| `F520b` | An open as a first turn keeps the stored snapshot | It deletes the stored snapshot |

Every `find.f2-*` and `find.f11-*` case must pass with both flags on. An `old.520-*` case for each must still show the violation with the flags off. All cases of the model are run again.

The full run found one side effect of the reset rule, finding F16 (the row above). Before this change the first-turn reset deleted the unheard snapshot. The promise "the store never moves back" does not count a delete. Now the turn's save replaces that snapshot, and the promise counts it. The cases `find.f16-reopen-drops-unheard-turn` and `find.f16-before-520-reset-deleted` show the same loss on both codes.

## Source References

Lines are at commit `43f1fe2d1` (the base of this change).

| Claim | File and line |
|---|---|
| The `try` over the recovery and the second open; its `catch` | `packages/sdk/src/session-proxy.ts:3192-3220` |
| The comment that calls the delete a no-op | `packages/sdk/src/session-proxy.ts:3186-3191` |
| The lossy replay opens with turn index 0 | `packages/sdk/src/session-proxy.ts:3258-3266` |
| The first open fails with a missing state or `Session not found` | `packages/sdk/src/session-proxy.ts:3178-3184`, `:938-941`, `:965-967` |
| Turn index 0 resets a warm session | `packages/sdk/src/session-manager.ts:4366-4374` |
| Turn index 0 resets when a folder or a stored snapshot exists | `packages/sdk/src/session-manager.ts:4426-4437` |
| The reset deletes the stored snapshot and drops the error | `packages/sdk/src/session-manager.ts:2767-2796` |
| The explicit reset of the corrupted-transcript recovery | `packages/sdk/src/session-proxy.ts:5906-5915`, `packages/sdk/src/session-manager.ts:5424-5429` |
| The recovery returns null only when the probe finds nothing | `packages/sdk/src/session-lifecycle.ts:396-405` |
| A thrown attempt keeps its key; a marker in the error fails the session | `packages/sdk/src/orchestration/turn.ts:663-680` |
| Three attempts, delays of 15 and 30 seconds, then state `error` | `packages/sdk/src/orchestration/turn.ts:326-380`, `packages/sdk/src/orchestration/state.ts:580` |
| A save over a snapshot of this turn's key adopts it | `packages/sdk/src/blob-store.ts:683-697`, `packages/sdk/src/session-store.ts:763-778` |
| The model's two switches | `docs/formal/session-consistency/TurnConsistency.tla:589-739` |
