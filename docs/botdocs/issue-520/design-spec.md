# Design Spec: A Refused Resume Keeps the Stored Snapshot

Status: **IMPLEMENTED** (2026-12-13 PST, approved in the second review round). Issue 520. Stacked on PR 514, branch `waldemort/issue-507-turn-consistency-model`, commit `43f1fe2d1`. Main is `e72cfe00e`.

Rebuilt on 2026-12-13 on top of PR 526, branch `waldemort/batch3-2026-12`, which holds PR 514. The [implementation report](implementation-report.md) describes the merge.

The storage model ran on this change on 2026-12-13. "The Storage Model" under "Formal Model" has what it found.

## Summary

A session can lose its whole saved conversation when the Copilot SDK refuses to resume it. The worker then starts the session again from nothing and deletes the saved copy, although that copy is intact.

With this change, the lossy replay and the open of a first turn never delete the saved copy. When the saved copy exists and the session cannot resume, the attempt fails and is retried. A first turn still removes the saved copy of an earlier use of its session id, by a delete with conditions.

## Background

A worker runs each prompt of a session as one attempt. Before the model runs, the attempt opens the session: it resumes the Copilot SDK session from the session folder on the worker's disk. After the model runs, the attempt saves the folder to the snapshot store as the next version.

| Name | Meaning |
|---|---|
| Stored snapshot | The saved copy of the session folder in the snapshot store. It has a version number and the key of the turn that saved it. |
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

Three rules. The first two are the issue's proposal. The third keeps the one useful effect of the old delete.

| Rule | What it does |
|---|---|
| Guard (refused-open path) | On the pre-open refused-resume path, the lossy replay starts only when the recovery's probe answered "nothing stored". If the recovery fails, or the second open fails, the attempt fails. The orchestration then retries it. Separate pre-existing recovery paths (live transcript corruption and epoch-start reset) are unchanged. |
| Reset | An open as a first turn does not delete in the store. It resets when a warm session, a folder or a stored snapshot exists. The reset still removes the warm session, the SDK's record of the session and the folder. This covers a real first turn and the lossy replay. |
| First-turn discard | A real first turn deletes the snapshot that its own start found in the store, when the three conditions below hold. The lossy replay never does. |

The first-turn discard runs in the `runTurn` activity, before the open. The attempt's start has already probed the store, and it records which snapshot it found: the version and the turn key.

| Condition | Why |
|---|---|
| The snapshot was saved under another turn key | A snapshot under this turn's key is this turn's own save, by an earlier attempt. |
| The session's row says that no later turn has started | A late first attempt can find the save of a later turn. A later turn starts before it saves. |
| The store still holds exactly that snapshot | Another attempt can save between the start and the delete. The store deletes only on a match of version and key, in one step. |

The activity removes the folder before it reads the row. The folder can hold the earlier conversation, and the open would remove it anyway. If the row read or the delete fails, the attempt fails and is retried.

### The Same Repro With the Fix

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A worker takes prompt 5. Its folder matches version 4. | Version 4: turns 1 to 4 |
| 2 | The SDK refuses the resume. | Version 4 |
| 3 | Store recovery restores version 4 and resumes again. The SDK refuses again. | Version 4 |
| 4 | **The attempt fails. No lossy replay runs.** The error says that the snapshot was kept. | Version 4 |
| 5 | The orchestration waits 15 seconds and retries prompt 5, on any worker, with the same turn key. | Version 4 |
| 6 | The SDK resumes `S1`. The model runs prompt 5 on turns 1 to 4. | Version 4 |
| 7 | The attempt saves the folder as version 5. | Version 5: turns 1 to 4 and prompt 5 |

The user gets a reply that uses turns 1 to 4. While step 5 waits, the session shows the error and "retry 1/3 in 15s".

The error text of step 4 is:

```text
Could not resume session S1 from its stored snapshot. The stored snapshot was kept and this turn was not run. Cause: Session not found: S1
```

The text holds no version number. The orchestration reads an error text that holds the word `401` as a credential failure and does not retry it. The version is in the worker's trace line.

### Second Trace: The SDK Refuses Every Time

The existing retry rule of the orchestration stops the retries. This change adds no new limit.

| Step | What happens | Store after the step |
|---|---|---|
| 1 to 4 | Attempt 1 fails as above. | Version 4 |
| 5 | After 15 seconds, attempt 2 restores version 4. The SDK refuses twice. Attempt 2 fails. | Version 4 |
| 6 | After 30 more seconds, attempt 3 fails the same way. | Version 4 |
| 7 | The orchestration stops after 3 attempts. It writes the session's state `error`. | Version 4 |

The user sees the session in state `error`. Its text starts with "Failed after 3 attempts: Could not resume session S1 from its stored snapshot". Prompt 5 did not run and is not queued again. The stored snapshot is intact. The session stays open: the next prompt the user sends gets three new attempts.

### The Reset Rule on a New Session

The guard alone leaves one path open. It needs a lost activity lock.

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A new session. Attempt 1 takes the first prompt. Its probe finds nothing stored. | Nothing |
| 2 | Attempt 1 loses its lock before it opens the session. Attempt 2 takes the prompt on another worker. | Nothing |
| 3 | Attempt 2 runs the prompt and saves version 1. The user gets the reply. | Version 1: prompt 1 |
| 4 | Attempt 1 goes on. It opens the session as a first turn and finds a stored snapshot. | Today: nothing. **With the fix: version 1.** |
| 5 | Attempt 1 runs the prompt and tries to save. The store already holds this turn. Attempt 1 adopts version 1. | Version 1 |

Attempt 1 found nothing at its start, so its first-turn discard has nothing to delete. The same holds when the stale attempt is a lossy replay.

### The First-Turn Discard on a Reused Session Id

A restarted system session keeps its session id. Session delete and restart do not delete the stored snapshot. Before this change, only the first-turn reset removed it.

| Step | What happens | Store after the step |
|---|---|---|
| 1 | System session `S9` has version 40 stored. An admin restarts it. The new `S9` starts at turn index 0. | Version 40 (the earlier use) |
| 2 | The first prompt's attempt starts. It finds version 40 under another turn key and restores it to the folder. | Version 40 |
| 3 | The attempt removes the folder. The row says that no later turn has started. **The attempt deletes version 40, on a match of version and key.** | Nothing |
| 4 | The open finds no folder and nothing stored. It starts an empty conversation, with no reset. | Nothing |
| 5 | The user stops the first prompt. Nothing is saved, and the turn counts. | Nothing |
| 6 | The second prompt finds nothing stored and starts a new conversation. | Nothing |

Without the third rule, step 3 keeps version 40. Step 6 then restores it, and the model continues the conversation of the session that was restarted. The first review round found this path.

A late first attempt is the reason for the second condition.

| Step | What happens | Store after the step |
|---|---|---|
| 1 | A new session. Attempt A takes the first prompt and loses its lock at once. | Nothing |
| 2 | Attempt B runs the first prompt and saves version 1. Then the second prompt runs and saves version 2. | Version 2: prompts 1 and 2 |
| 3 | Attempt A goes on. Its start finds version 2 under the second prompt's key. | Version 2 |
| 4 | The row's turn high mark is 1, above A's turn index 0. **A deletes nothing.** | Version 2 |

## What the Fix Does Not Cover

| Case | Example | What happens |
|---|---|---|
| The stored snapshot can never resume | The session was bound to another SDK version, and the SDK refuses that snapshot on every worker | Every prompt ends in state `error` after 3 attempts. The snapshot stays. No path starts the session fresh by itself. |
| The explicit reset after a corrupted transcript | The model run fails with "tool_calls must be followed by tool messages" | That pre-existing recovery still deletes the stored snapshot and replays. It is outside the refused-open replay promise. |
| The epoch-start reset and the retried open's epoch argument | Session regeneration resets an epoch chain, or a refused resume retries `getOrCreate` without `transcriptEpoch` | Both predate this change. The epoch-start reset deletes its epoch unconditionally. The retried open usually resumes the folder that `attemptStoreRecovery` restored; if it re-hydrates, it can consult epoch 0. Tracked separately. |
| A lost session during the model run | The run itself returns `Session not found` | Unchanged. The activity resumes once more. If that fails, it fails the session. |
| A first prompt that saved its turn and then gave up | The first prompt's save lands, its reply is lost, later store calls fail, and the orchestration gives up. The next prompt has turn index 0 again. | The next prompt discards that snapshot and starts fresh. Before the change its open deleted it. The loss is the same; the model records it as finding F16. |
| A folder of an earlier use with nothing stored | A reused session id whose old folder is still on one worker's disk, and the first turn runs on another worker and saves nothing | Unchanged. A later turn on the first worker can trust the old folder. The model records it as finding F17. |
| A stale first attempt after a key change at the same turn index | The first prompt's attempts throw three times, the retry gets a new turn key and saves, and a stale first attempt starts after that save | The stale attempt discards the saved turn. Before the change its open deleted it at any moment. The model records it as finding F18. |
| An attempt of the earlier use that goes on after a restart | A restarted system session whose old attempt is still running on a worker | The restart resets the row's turn high mark. The old attempt's read of the row cannot tell it is stale. Before the change its open deleted with no condition. |
| A first turn's save after another attempt saved the same turn | An earlier use stored version 1. Attempt A deletes it and loses its lock. Attempt B saves the turn as version 1. Then A saves. | A's save replaces B's saved turn. A first turn keeps the deleted snapshot's version as its save base. It is on main too. The storage model records it. |
| A reused session id whose first turn cannot read the row | The session catalog is not configured (a worker without the session database) | The discard runs without the second condition. With a catalog, a missing or deleted row means no discard. |
| A session without a snapshot store | A worker with no blob store | Unchanged. Nothing is stored, so the lossy replay runs as before. |
| A store without `discardSnapshot` or a payload without snapshot coordinates | Custom legacy `SessionStateStore`, custom versioned store without `discardSnapshot`, or turn-0 payload without `snapshot` | Runs main's exact code at main's open boundary (`getOrCreate`), including main's best-effort delete and known races. The issue 520 guard and conditional discard apply only when the store has `discardSnapshot` and the payload has snapshot coordinates. |
| A fixed-name legacy filesystem snapshot (no `tarFile` in metadata) | Pre-protocol `S.tar.gz` plus `S.meta.json` with a failed `meta.json` unlink during discard | Keeps main's pre-existing two-file window. An interrupted legacy write can place new bytes at `S.tar.gz` under stale `S.meta.json` codec metadata. Fix A covers `tarFile`-named (versioned) snapshots only. |
| The other findings of the turn consistency model | F1, F3 to F10, F12 to F15 | Unchanged. |

## Rejected Alternatives

| Alternative | Why not |
|---|---|
| The guard only | A stale attempt's lossy replay still deletes the snapshot that the retry saved. The model case `old.520-guard-only-stale-lossy-delete` shows it. |
| The reset rule only | The lossy replay still runs on an empty conversation. Its save replaces version 4 with a version 5 that holds less. |
| The guard and the reset rule, with no discard (the first review round's head) | A reused session id resumes the earlier conversation when its first turn saves nothing. The trace above shows it. |
| Keep the delete in the first-turn reset, with a condition | The reset does not know which snapshot the attempt's start found. The lossy replay shares that reset and must never delete. |
| Delete the stored snapshot at session delete or restart | It changes what a delete keeps for recovery, and a crash between the two steps leaves the same path open. |
| Return an error result instead of failing the attempt | A returned error moves the turn index and the turn key. Nothing ran, so the retry must be the same turn. |
| Fail the session for good | The snapshot is intact. A retry on another worker restores it into an empty folder and can resume. |
| A retry loop inside the activity | The orchestration already retries with a delay, a limit and a worker handoff. |
| A setting that allows the lossy replay over a stored snapshot | The owner asked for no new flag, setting, tool or event type. |

## Compatibility and Risks

| Item | Effect |
|---|---|
| Public surfaces | None changes: no SDK export, route, tool, flag, setting, event type or stored field. |
| Snapshot store interface | One new optional method, `discardSnapshot`, on the internal store contract. Both built-in stores implement it. The package does not export the contract. |
| Orchestration code | Not changed. The activity already throws for other open failures, and the same catch handles this one. |
| Visible behavior, refused resume with a stored snapshot | Before: the session went on without its history, with a notice. After: the prompt fails and is retried; after 3 attempts the session shows `error`. |
| `session.lossy_handoff` event | No longer recorded in that case, because no lossy replay runs. It is still recorded when nothing is stored. |
| First turn over a snapshot of an earlier use | Before: the open deleted it, with no condition, and dropped a failed delete. After: the activity deletes it under the three conditions, and a failed delete fails the attempt. |
| First turn, a stale attempt | Before: its open deleted the save of the retry or of a later turn. After: it deletes neither. |
| Reused session id whose first turn saves nothing | On the conditional path (versioned store with `discardSnapshot` and snapshot coordinates), `runTurn` runs conditional `discardSnapshot`. Every other path runs main's turn-0 reset inside `getOrCreate`, with main's best-effort delete and known races. Tests pin every path. |
| One more read of the session's row | Only in a first turn whose start found a stored snapshot. |
| First turn after a discard | The open's reset does not run: the activity already removed the warm session and the folder, and nothing is stored. So the reset's delete of the SDK's record of the session does not run on that worker. A first-turn retry on the same worker already opens this way. |
| Wrapped error of the second open | It keeps its cause. A package-tool binding error, an unavailable bound agent package and a session lock timeout pass through with their own type. |
| Fatal classification | The new error never carries the missing-state marker. So the orchestration retries it and does not fail the session. |
| Credential classification | The new error text holds no number of its own. A test passes it through the orchestration's two classifiers. |
| The folder of an earlier use | The first-turn discard removes it by the rule of issue 317 for a discarded session folder: one rename, then the delete. A delete that stops part-way leaves no partial folder under the session's name. |
| Blob store discard | Tested with a fake container that enforces the `If-Match` condition. The pod has no Azure storage account for the conformance suite. |
| Risk: a session that cannot resume stays in `error` | Accepted. The data is kept, and the first row of "What the Fix Does Not Cover" names it as a follow-up. |

## Rules Relaxed for This Change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `existing-test-edit` | PR 514 wrote the promise tests of F2 and F11 with `it.fails`. They fail once the promise holds. | File `packages/sdk/test/local/turn-consistency-findings.test.js`, two tests. F2: "promise P1: the turn that was reported as saved is still in the store". F11: "promise P1: the saved turn 1 is still in the store after turn 2". Each changes from `it.fails(` to `it(`. The assertions do not change: `expect(seen.storedVersion).toBe(1)` and `expect(seen.turn1RunsInStore).toBe(1)`. The file's header comment gains two lines that say so. | Affan Dar, 2026-12-12 21:50 PST, for issue 520 only |
| `existing-test-edit` | The test's session-manager double does no first-turn reset, so the folder of the lost attempts stayed. The fix moves the removal of that folder into the turn activity, which the test runs for real. | File `packages/sdk/test/local/workflow-intake-adoption.test.js`, case "lossy-fresh control", the last check of `h.snapshots.modelRuns()`. One expected value changes. Old: `[1, 2]`. New: `[2]`. A two-line comment above it says why. The fixture is not edited. | Affan Dar, 2026-12-13 08:14 PST, for issue 520 only |

The second row was found by the full local test run on top of PR 526. The real session manager already removes that folder at a first turn, so production behavior does not change.

No other existing test is edited.

## Formal Model

The change is covered by `docs/formal/session-consistency/TurnConsistency.tla`. That model had the first two rules as proposed fixes, `lossy-guard` and `first-reset`. This change moves them into the code's behavior as two mode flags.

| Flag | TRUE (the code after this change) | FALSE (the code before) |
|---|---|---|
| `F520a` | The lossy replay starts only after the recovery's probe answered "nothing stored" | Every failed recovery goes to the lossy replay |
| `F520b` | An open as a first turn deletes nothing. A real first turn discards the found snapshot under the three conditions. | The open deletes the stored snapshot with no condition |

Every `find.f2-*` and `find.f11-*` case must pass with both flags on. An `old.520-*` case for each must still show the violation with the flags off. All cases of the model are run again.

| Addition for the first-turn discard | What it checks |
|---|---|
| Constant `Reuse0` | The run starts as the first turn of a session whose store holds an earlier use's snapshot |
| Action `DiscardFail` | The read of the row or the delete fails, and the attempt throws with no folder left |
| Check `Inv_NewSessionStartsFresh` | No model run of the new session sees a turn of the earlier use |
| Cases `tc.reuse`, `tc.reuse-legacy` | The checks and the new check hold on a reused id, with a Stop, a lost runtime and failed store calls. `tc.reuse` leaves one check out, for finding F14. |
| Cases `find.f2-reused-id-stale-first-attempt`, `old.520-f2-reused-id-stale-first-attempt` | Finding F2 on a reused id: it holds on the new code and fails on the old code |
| Fault `no-first-discard` | With the discard removed, the new check fails: the check can see the first review round's path |
| Witness `wit.520-first-turn-discards` | The discard step is reached |

Findings F16, F17 and F18 are rows four to six of "What the Fix Does Not Cover". Each exists before this change, and the model has a case for each on both codes.

A first design of the discard had no condition on the row. TLC then found that a stale first attempt deleted a later turn's save. The second condition closed that path.

### The Storage Model

The store's own model is `docs/formal/session-orchestration/SnapshotStore.tla`. Batch ss4 added conditional discard. Batches ss5 and ss6 separated store/catalog/open/recovery/sentinel steps, modelled physical filesystem files and unlink order, and modelled non-conditional paths at main's open boundary. Its README lists every action, remaining combined step, bound and case.

| Item | Value |
|---|---|
| Steps (ss6) | `FtTake`, `FtProbe`, `FtRestore`, `FtRemoveDir`, `FtReadRow`, `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand`, `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `FtOpen`, `FtOpenRecoverProbe`, `FtOpenRecoverHydrate`, `FtOpenRetry`, `FtLossyOpen`, `FtWriteSentinel`, `FtTurnStart`, `FtStopTurn`, `FsCommitRenameTar`, `FsCommitRenameMeta` |
| Modes | `pr525` is PR 525 as first published. `d520` adds strict filesystem unlinks, Fix A (`MetaBeforeArchive`) and Fix B (`CompatDiscard`). |
| Stores | `blob`, `fs`, `custom-legacy`, `custom-nodiscard`, `no-snapshot` |
| Total cases | 468 in the folder (437 from ss4, 25 kept from ss5, 6 new in ss6). All 468 end as expected. |

Two product rules came from the storage model and its reviews:

1. In `FilesystemSessionStore.discardSnapshot`, snapshots whose metadata names `tarFile` (all versioned snapshots) unlink any leftover epoch-0 fixed-name archive first, then `meta.json`, then the versioned archive. Non-ENOENT unlink errors throw. Fixed-name legacy snapshots (no `tarFile`) keep main's pre-existing two-file window.
2. Only attempts on the conditional-discard path keep the stored snapshot during turn-0 reset. Every other path runs main's turn-0 reset inside `getOrCreate`, with main's best-effort semantics and known races.

| Promise | Blob store | Filesystem store | Non-conditional paths |
|---|---|---|---|
| A discard never removes a saved turn of this session | Holds within one turn key per turn; fails on key change (F18). | Same under intact lock; fails after CAS lock reaping (issue 527). | Runs main's turn-0 reset inside `getOrCreate` (keeps winners on failed `ensureClient`). |
| No write from before the discard lands after it | Bounded: fails with two workers under absence ABA (`find.ss-d520-absence-aba-*`). | Fails: locked legacy write checks only versioned absence (`find.ss-d520-stale-legacy-write-fs`). | Not applicable (main's reset). |
| No partial discard leaves stale metadata or a torn snapshot | Not applicable. | Holds for `tarFile`-named snapshots under intact lock (`ss.d520-fs-*`). Fixed-name legacy snapshots are not covered. | Not applicable. |
| Reused session id starts fresh after stopped turn 0 | Holds. | Holds. | Holds when main's best-effort `delete` removes the copy (`ss.d520-custom-*`, `ss.d520-no-snapshot`). |
| A reported delete was made | Holds. | Holds (checked against reader-visible state, including after lock reap). | Not applicable (`delete` returns void). |
| A first turn's save does not replace another attempt's save | Fails on stale base, foreign HEAD -> own-key download (`find.ss-d520-foreign-head-own-key-blob`), degraded own-key rerun, and failed-open recovery base assignment (all on main). | Same commit rule. | Not in scope. |

The two stale-base comparison cases (`comparison.ss-d520-first-base-0` and `comparison.ss-d520-commit-no-head`) are Blob-only, start from a versioned head, and omit `Inv_DiscardOnlyFound` and `Inv_DiscardedStaysGone`. Neither is shipped here; the stale save base is pre-existing on main and gets its own PR.

| Proposed fix | What it does | Limit or cost |
|---|---|---|
| Base 0 | Sets a first turn's save base to 0 | Changes version numbering pinned by an existing test and can overwrite a foreign keyless `v0` head. |
| Commit expecting no head | Marks a fresh turn's commit as expecting absence | Adds a commit input field in both stores; owner decides in its own PR. |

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
| The attempt's start compares the folder with the store and writes the marker | `packages/sdk/src/session-lifecycle.ts:278-380`, `packages/sdk/src/snapshot-protocol.ts:196-220` |
| A thrown attempt keeps its key; a marker in the error fails the session | `packages/sdk/src/orchestration/turn.ts:663-680` |
| An error text with the word `401` is a credential failure | `packages/sdk/src/orchestration/utils.ts:302-312` |
| Three attempts, delays of 15 and 30 seconds, then state `error` | `packages/sdk/src/orchestration/turn.ts:326-380`, `packages/sdk/src/orchestration/state.ts:580` |
| A save over a snapshot of this turn's key adopts it | `packages/sdk/src/blob-store.ts:683-697`, `packages/sdk/src/session-store.ts:763-778` |
| A later turn's start raises the row's turn high mark; a restart resets it | `packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts:36-68`, `packages/sdk/src/migrations/turn-control-0082.ts:482-535` |
| A restarted system session keeps its id | `packages/sdk/src/management-client.ts:4151-4175` |
| The outer catch handles two error types without a retry | `packages/sdk/src/session-proxy.ts:6402-6410` |
| The model's two switches | `docs/formal/session-consistency/TurnConsistency.tla:589-739` |
