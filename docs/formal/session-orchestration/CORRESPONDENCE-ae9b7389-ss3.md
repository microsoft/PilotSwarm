# SnapshotStore (ss3) correspondence to ae9b7389

Issue #317, third pass: the three gaps that the second pass left open (finding F1b, finding F2 which is item 4 of the
issue, and the sweep's reaper against a running hydrate).
Code at `ae9b7389` (branch `waldemort/issue-317-blob-store-a-failed-snapshot-probe-lets`, which includes main at `e72cfe00`).
This file replaces `CORRESPONDENCE-07da727c-ss2.md` as the binding of `SnapshotStore.tla`; that file describes the model of
the second pass (batch ss2) and is kept for the record, as is `CORRESPONDENCE-c953b0eb-ss1.md` for the first pass.

- Mode `"main"` is bound to `03c00d0d` (main before PR #499).
- Mode `"pr499"` is bound to `80526dcd` (PR #499: items 1 and 2 in `blob-store.ts`).
- Mode `"item3"` is bound to `368ceb32` (the first pass: items 1, 2 and 3; every local delete is a recursive delete in place).
- Mode `"pass2"` is bound to `07da727c` (the second pass: the rename-first local delete and replace at four sites).
- Mode `"fix"` is bound to `ae9b7389` (the third pass: one discard rule for every site, conditional legacy writes, the
  reaper by rename).

`SnapshotStore.tla` is a standalone directed model. It discharges `RuntimeLoss`'s assumption that the store head is
known on every probe and `TurnCommit`'s assumption of the snapshot-store CAS and idempotency contract.

Each row's actions are also named in a `// TLA+:` comment at the code line (see "Code annotations" in `README.md`).
Lines are those of `ae9b7389` unless a row names another commit.

| Model | Code (`packages/sdk/src/`) | Label |
|---|---|---|
| Shared epoch-0 blob `<sessionId>.tar.gz` (`storeHead`, `storeVer`, `storeEtag`, `storeContent`, `storeTurnKey`) | `blob-store.ts` `snapshotBlobName` 662-664; `probeFromMetadata` 666-685 (`psver`, `psturnkey`, `pssha`, legacy when `< 1` or absent; the ETag of `getProperties`) | Code behavior |
| `storeTorn`: the blob was archived from a partial folder | `blob-store.ts` `checkpoint` 407-476 archives any existing folder (it has no layout check); `dehydrate` 242-341 archives a folder that passes `waitForSessionSnapshot` 282-293 | Model simplification (content is an id; this flag marks an archive of a partial folder) |
| `KnownProbe` / `ProbeOutcomes` / `ProbeThrows` / `Strict404`: `"absent"` only on HTTP 404 with error code `BlobNotFound`; `"failed"` and `"other404"` throw | `blob-store.ts` `headSnapshot` 688-697 with `isBlobNotFound` 1315-1318; `probeSnapshot` 700-703. **main** `blob-store.ts` 624-633 checked only `error?.statusCode === 404` | Code behavior |
| The local folder: `localDir`, `localMarker` and `localHash` (the snapshot marker's version and content hash), `localDirty` (the turn sentinel), `localTorn` (a partial folder, with or without `workspace.yaml`) | `snapshot-protocol.ts` `readSnapshotMarker` 196-205, `writeSnapshotMarker` 207-215, `readTurnSentinel` 217-224, `writeTurnSentinel` 226-236, `clearTurnSentinel` 238-240; `session-lifecycle.ts` `hasUsableSessionLayout` 173-175. All three files are inside the session folder | Code behavior |
| `Trusted(w)` and `Warm(w, rp)`: no sentinel and the layout anchor present; for a versioned head the marker names the head's version and hash | `session-lifecycle.ts` `runTurnPreamble` 276-378: `localTrusted` 299; empty store 321-326; legacy head 349-353; versioned head 368-372 with `contentMatches` 185-188, which compares the marker's hash, not the files | Code behavior |
| `Hydrate(w)`: a hydrate outside a turn replaces the local folder with the head | `blob-store.ts` legacy `hydrate` 350-400 (stale folder removed 366, temp root 378, swap 382) and `hydrateSnapshot` 834-878 (temp root 849, swap 854); `session-store.ts` `swapInSessionDir` 103-123; `session-manager.ts` `hydrate` 5093-5103, `_hydrateUnlocked` 5105-5121; `session-proxy.ts` `hydrateSession` 6645-6661; `session-lifecycle.ts` `markerFromHydrate` 190-197, `resolveFromStore` 235-263 | Code behavior. After a legacy head, the model keeps no marker, as the legacy `hydrate` does. A preamble's hydrate writes a marker at version 0 there, and the sweep then deletes that folder locally without an upload; the model's sweep probes and uploads, which is the more hostile of the two |
| `StartTurn(w)`: one probe; a failed probe fails the activity; the head bearing this turn's key restores that commit and runs no body; else warm, hydrated or fresh; then the dirty turn sentinel | `session-lifecycle.ts` `runTurnPreamble` 276-378 (probe 304; `recoverAlreadyCommitted` 200-233, reached at 316-318; fresh 321-345, with the discard of the untrusted folder at 343; legacy 349-354; warm 368-372; `resolveFromStore` 377); `session-proxy.ts` preamble call 2589, `writeTurnSentinel` 3276 | Code behavior. The probe, the decision and the hydrate are one step; the hydrate's own stops are `SwapTear`, `SwapCrashAbsent`, `SwapCrashUnmarked` and `ReapSwap`; the discard's own stop is `DiscardTear` |
| `LockLoss(w)` (bounded to 1): releases the orchestration lock while the worker keeps its local folder or its prepared conditional PUT | Duroxide activity lock expiry lets a second worker run the retry while the first still holds its folder or an in-flight `commitSnapshot` request | Model simplification |
| `CommitProbe(w)`: HEAD probe, the already-committed check, the conflict check, the condition of the PUT | `blob-store.ts` `commitSnapshot` 706-831: `headSnapshot` 735, idempotent retry 737-748, `SnapshotConflictError` 749-751, `conditions` 756 from `probeConditions` 484-486 | Code behavior |
| `CommitWrite(w)` outcome "ack": the conditional `Put Blob` lands; the marker is written and the sentinel is cleared | `blob-store.ts` `blob.upload` with `conditions` 760-770; `session-lifecycle.ts` `commitTurnSnapshot` 485-605: marker 551-556, sentinel 558 | Code behavior |
| `CommitWrite(w)` 409/412 rejection: the store is untouched; the worker returns to `idle` | `blob-store.ts` 809-825 retries the loop up to `COMMIT_MAX_ATTEMPTS` (5, line 659) | Model simplification (the in-place loop is not modelled; a rejected write changes nothing) |
| `CommitWrite(w)` outcome "lost" (hostile `reply-lost`): the PUT lands and its reply is lost | `blob-store.ts` 824 rethrows an error that is not 409/412. `session-lifecycle.ts` `commitTurnSnapshot` catches it at 568-601 and retries `commitSnapshot` up to `COMMIT_TRANSIENT_RETRIES` (3, lines 154 and 495); the retry's probe finds its own commit (`blob-store.ts` 737-748) and the caller restores it (503-549). After the last attempt it throws (602-604): the activity fails with the sentinel dirty and the marker at the base | Code behavior. "Given up" is also a crash between the PUT (`blob-store.ts` 760) and the marker (551) |
| `CommitWrite(w)` outcome "crash-after-marker" (hostile `crash`) | `session-lifecycle.ts`: the process dies between `writeSnapshotMarker` 551-556 and `clearTurnSentinel` 558 | Code behavior |
| `LegacyProbe(w, kind)`: the probe that a legacy path makes first, and the condition that its upload will carry (`wCondKind`, `wCondEtag`); `kind` is a direct checkpoint or dehydrate, or the two steps of the sweep's dehydrate | `blob-store.ts` `checkpoint` 418-435 (`headSnapshot` 420) and `dehydrate` 254-273 (`headSnapshot` 256); the probed head, with its ETag, is kept for the upload; `probeConditions` 484-486 (`If-Match` on the ETag, or `If-None-Match: *`); `session-manager.ts` `checkpoint` 5454-5468 (`_legacyPublishBlocker` 5461), `dehydrate` 4790-4800, `_dehydrateUnlocked` 4818-5086 (`_legacyPublishBlocker` 4839, pre-dehydrate checkpoint 4860, store dehydrate 5013), `_legacyPublishBlocker` 4812-4815 | Code behavior. The sweep's two kinds are live. The direct kinds stand for the public `SessionManager.checkpoint` and `dehydrate`, which no activity of the current orchestration calls, and for the blob store's own two steps only |
| `LegacyStep(w)`, `FailClosedDehydrate`, `FailClosedCheckpoint`: act on the probe that the worker holds. Fail closed on a failed probe; no upload on a versioned probe; `dehydrate` refuses a folder without `workspace.yaml`; else the legacy upload | `blob-store.ts` fail closed 266-273 (`dehydrate`) and 428-435 (`checkpoint`); versioned 257-265 and 421-427; layout check 282-293 (`dehydrate` only); upload 310 (`dehydrate`) and 454 (`checkpoint`), both through `uploadLegacyTar` 495-515. After a layout refusal on the sweep's path, `session-manager.ts` 5038-5052 deletes the folder when the pre-dehydrate checkpoint did not throw; the model lets the folder stay or go. **main** `blob-store.ts` 249-264 and 397-411 uploaded after a failed probe | Code behavior |
| `LegacyStep(w)`, `CondLegacy` (third pass, item 4): the upload carries the probe's condition; when the head changed after the probe the condition fails, nothing is written and the folder stays (`legacyCondLost`) | `blob-store.ts` `uploadLegacyTar` 495-515: `uploadFile` with `conditions` 504; HTTP 412 or 409 becomes `legacyWriteLostError` 506-512 (`session-store.ts` 146-151). `dehydrate` rethrows at 331-336 before its local delete at 326; `checkpoint` deletes nothing. `session-manager.ts` `_dehydrateUnlocked` logs a lost pre-dehydrate checkpoint (4863-4873) and goes on to the store dehydrate, which probes again; a lost store dehydrate throws after `DEHYDRATE_STORE_MAX_RETRIES` (1, line 107) attempts (5004-5036) and the sweep logs it (3027) and keeps the folder. **pass2** `blob-store.ts` 362 and 509: `uploadFile` without a condition | Code behavior. A checkpoint that loses goes to the sweep's dehydrate step (`sweep_deh`); a dehydrate that loses returns to idle with its folder |
| `LegacyStep(w)` outcome "lost" (hostile `reply-lost`): the legacy upload lands and its reply is lost | `blob-store.ts` `dehydrate` rethrows at 331-336 and keeps the folder; `session-manager.ts` `_dehydrateUnlocked` tries the store dehydrate once (5004-5036) and throws; the sweep logs it. A lost reply of the pre-dehydrate checkpoint is logged and the dehydrate still runs (4857-4873). A failed `meta.json` upload after the tar upload (`blob-store.ts` 322, 461) has the same outcome | Code behavior (for a checkpoint the outcome equals a reply that arrives). An upload that fails and does not land has the outcome of a failed probe |
| `InGap(w)` and hostile `stale-probe`: steps of other workers between a legacy path's probe and its upload | `blob-store.ts`: the probe (256, 420) and the upload (310, 454) are separate network calls; the folder is archived between them | Code behavior (item 4 of #317; finding F2, closed by `CondLegacy`) |
| `LegacyDelete(w)`: `dehydrate` deletes the local folder after its upload, or after a versioned probe | `session-store.ts` `removeLocalSessionDir` 87-89 and `discardLocalDir` 60-83, called from `blob-store.ts` at 263 and 326. **item3** `blob-store.ts` 256 and 316: `fs.rmSync(sessionDir, { recursive: true, force: true })` | Code behavior |
| `LegacyDeleteCrash(w)` (hostile `crash`): the process dies after the upload and before the local delete | `blob-store.ts` between 310 and 326 | Code behavior |
| `LegacyDeleteTear(w)` (hostile `tear-delete`, closed in Modes `pass2` and `fix`): the delete stops part-way | **item3** `blob-store.ts` 256 and 316 (a recursive delete in place). In `ae9b7389` the rename at `session-store.ts` 69 moves the whole folder first; the delete at 76 runs on the moved folder | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepLocalDelete(w)` and `SweepDeletes(w)`: a marked folder, or after item 3 an unmarked folder that `_legacyPublishBlocker` blocks, is deleted locally without a probe | `session-manager.ts` `sweepIdleSessions` 2909-3057: marker and blocker 2946-2947; committed 2985-2989; blocked 2996-3003; `removeLocalSessionDir` at 2988 and 3002 | Code behavior |
| `SweepDeleteTear(w)` (hostile `tear-sweep`, closed in Modes `pass2` and `fix`): the sweep's delete stops part-way | **item3** `session-manager.ts` 2764 and 2777: `fs.rmSync(sessionDir, ...)`. In `ae9b7389` the rename at `session-store.ts` 69 moves the whole folder first | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepProbe(w)` and `DrainStart(w)`: a clean unmarked folder is probed; the drain goes on to `WorkerExit` | `session-manager.ts` `sweepIdleSessions` 2948-2967 (`probeSnapshot` 2955); `worker.ts` idle sweep 1366 and drain sweep 1579 | Code behavior |
| `SweepDecide(w)`, `FailClosedSweep`: a failed probe skips the session (after item 3); a versioned probe deletes the stale unmarked folder; else the sweep enters `_dehydrateUnlocked` | `session-manager.ts` skip 2956-2965 (`evictionProbeSkips` 2958), versioned 3004-3007, legacy 3008-3012. **main** / **pr499** `session-manager.ts` 2750-2767 called `probeSnapshot(sessionId).catch(() => null)` | Code behavior |
| The sweep runs on any idle worker's folder | `session-manager.ts` 2917-2920: only sessions that this process served are candidates; `withRunTurnLock` 2885-2897 records a session before its turn preamble runs | Model simplification (after a restart the model lets the sweep run at once; in the code a turn must touch the session first, and a preamble whose probe then fails leaves this state) |
| `WorkerExit(w)`: the worker exits after the drain sweep; without `LocalSurvivesExit` the folder is gone | `worker.ts` `gracefulShutdown` 1579 (`sweepIdleSessions(1)`), then the process exits | Code behavior |
| `SwapTear(w)` (hostile `tear-swap`, closed in Modes `pass2` and `fix`): a preamble's hydrate stops inside its delete of the old folder | **item3** `blob-store.ts` `hydrateSnapshot` 791-792: `fs.rmSync(sessionDir, ...)`, then `fs.renameSync(extracted, sessionDir)`. In `ae9b7389` `session-store.ts` `swapInSessionDir` 103-123 (called at `blob-store.ts` 854) moves the old folder away with one rename (112) | Code behavior of item3; closed by `AtomicLocal` |
| `SwapCrashAbsent(w)` (hostile `crash`): the hydrate dies with the old folder gone and the new one not in place | `session-store.ts` `swapInSessionDir` between the renames at 112 and 117 | Code behavior |
| `SwapCrashUnmarked(w)` (hostile `crash`): the hydrate dies after the new folder is in place and before the marker is written | `blob-store.ts` 854, then `session-lifecycle.ts` `markerFromHydrate` at 204, 242 or 394 | Code behavior |
| `ExtractTear(w)` (hostile `tear-extract`, closed in Modes `pass2` and `fix`): the legacy hydrate's extract into the session folder stops part-way | **item3** `blob-store.ts` `hydrate` 352-366: delete the folder, then `extractSessionArchive(this.sessionStateDir, ...)` in place. In `ae9b7389` 378-385 extract into a temp root and swap | Code behavior of item3; closed by `AtomicLocal` |
| `DiscardTear(w)` (hostile `tear-discard`, closed in Mode `fix`): the preamble's discard of an untrusted folder, when the store is empty, stops part-way | **pass2** `session-lifecycle.ts` `runTurnPreamble` 337-340: `fs.rmSync(sessionDir, { recursive: true, force: true })` at 339. In `ae9b7389` `removeLocalSessionDir` at 343: the rename at `session-store.ts` 69 moves the whole folder first | Code behavior of pass2 (finding F1b); closed by `AtomicDiscard` |
| `ReapSwap(w)` and `ReapExtract(w)` (hostile `reap`), `ReapByRename`: the sweep's reaper takes the temp root of a hydrate that still runs. Before Mode `fix` its delete inside the root stops part-way and the hydrate puts the damaged folder in place. In Mode `fix` the hydrate fails; the old folder stays, or no folder stays | `session-manager.ts` reaper 3035-3055: a `.ps-hydrate-` or `.ps-evict-` folder older than one hour (3050) goes to `discardLocalDir` 3051, whose rename (`session-store.ts` 69) takes the root before the delete (76). The hydrate's `swapInSessionDir` throws when its root is gone (`session-store.ts` 108 before the swap, 119 when the second rename finds no source); `hydrateSnapshot` (`blob-store.ts` 854) and the legacy `hydrate` (382) put nothing in place. **pass2** `session-manager.ts` 3072-3084: `fs.rmSync(orphan, ...)` in place, errors ignored; `blob-store.ts` 876 and 436 then moved whatever the root held | Code behavior of pass2; closed by `ReapByRename`. `ReapSwap` stands for a preamble's hydrate (the marker is then written at `session-lifecycle.ts` 242, the sentinel cleared at 243); `ReapExtract` for the legacy hydrate, which removes the stale folder first (`blob-store.ts` 366). The reap age is a step that may fire, not a clock |
| `TearLocal(w)`: after a delete that stopped, the sentinel, the marker and `workspace.yaml` each survive or not | A recursive delete removes a folder's entries in directory order, which the code does not control (the comment at `session-lifecycle.ts` 167-172 says so) | Code behavior |
| `basis`, `saved`, `landedKeys`, `committedContents`, `gh`: the saved content that a content builds on, and flags | Read by no guard of the model | Model simplification (history) |
| `Inv_SavedTurnsKept`, `Inv_TurnBaseSaved`, `Inv_StoreNeverGoesBack`, `Inv_OnlyCopyNotDeleted`, `Inv_StoreNeverTorn`, `Inv_TurnSavedOnce` | The promises P1 to P6 of `docs/botdocs/issue-317/design-spec.md` | Rule to evaluate |
| `Inv_VersionedNeverReplaced`, `Inv_NoCommittedTurnLost`, `Inv_HydrateOnlyCommitted`, `Inv_NoUploadAfterFailedProbe`, `Inv_SweepSkipsFailedProbe`, `Inv_NoSweepOverwrite`, `Inv_CasProtectsVersionedHead` | Requirements of issue #317 | Rule to evaluate |

`FilesystemSessionStore` (`session-store.ts`) is not a separate model. It carries `// TLA+:` comments where it has the
same step as the blob store, and it differs in one step:

| Step | `FilesystemSessionStore` | Blob store |
|---|---|---|
| Local folder: delete, replace, legacy extract | The same functions: `removeLocalSessionDir` at 1013, 1047 and 1090; `swapInSessionDir` at 967 (`hydrateSnapshot` 928-987) and 1096 (legacy `hydrate` 1073-1100, now through a temp root) | As in the table above |
| Legacy write after a probe (`LegacyStep`, item 4) | `writeLegacySnapshot` 1057-1070: under `withCasLock` 737-778, the lock of `commitSnapshot` 832-925, it checks again for a versioned snapshot (1064) and writes. The check and the write are one step, so no step of another worker comes between them. A versioned snapshot found there throws `legacyWriteLostError` and keeps the local files | A condition on the upload |
| Two legacy writers | Last writer wins (no ETag) | The second writer's `If-Match` fails; its next attempt writes over the first |

Bounds: one session, two workers (`w1`, `w2`), `MaxCommits` 1 (or 2 from an empty store), `MaxStarts = MaxCommits + 1`,
`MaxLegacyOps = 1`, `MaxSweeps = 2`, at most one lock loss (`AllowLockLoss`), and `MaxEnvFaults` hostile transitions
(0 in the first pass's cases and the `stale-probe` cases, 1 per hostile case, 2 in the `ss.hostile-all-*` and
`ss.hostile-everything-*` cases). Every case uses `CHECK_DEADLOCK TRUE` with the terminal stutter `Done`.

Findings (traces in `docs/botdocs/issue-317/design-spec.md`):

- F1 (fixed at `07da727c`): a local delete or in-place extract that stops part-way leaves a partial folder that the next turn
  trusts or the sweep uploads. Cases `comparison.ss-item3-tear-swap`, `-tear-extract`, `-tear-delete`, `-tear-sweep`
  (Mode `item3`, each fails), `ss.hostile-tear-*` and `ss.hostile-all-*` (Mode `fix`, pass), `fault.ss-torn-local-replace`.
- F1b (fixed at `ae9b7389`): the same at the preamble's discard in `session-lifecycle.ts`. Cases
  `comparison.ss-pass2-tear-discard-*` (Mode `pass2`, each fails), `ss.hostile-tear-discard-*` (Mode `fix`, pass),
  `fault.ss-torn-discard`.
- F2 (fixed at `ae9b7389`, item 4 of #317): a legacy upload after a stale probe replaces a versioned commit. Cases
  `comparison.ss-pass2-stale-probe-*` (Mode `pass2`, each fails), `ss.hostile-stale-probe-*` (Mode `fix`, pass),
  `fault.ss-legacy-no-condition`, witness `wit.ss-legacy-condition-lost`.
- The reaper race (fixed at `ae9b7389`; found by the model-to-code review of the second pass, not by TLC): the sweep
  deletes inside the temp root of a hydrate that still runs, and the hydrate puts the damaged folder in place. Cases
  `comparison.ss-pass2-reap-swap` and `-reap-extract` (Mode `pass2`, each fails), `ss.hostile-reap-*` (Mode `fix`, pass),
  `fault.ss-reap-in-place`, witness `wit.ss-reaped-hydrate-failed`.
- A model error of the second pass, corrected before its final run: the warm rule first compared the folder's content with
  the head. The code compares the marker's hash.

Not modelled:

- A turn that runs again after its commit landed, because the saved result in the restored folder cannot be read
  (`session-lifecycle.ts` `recoverAlreadyCommitted` 200-233 chooses a second run over a wrong result). `Inv_TurnSavedOnce`
  does not hold on that path, by the code's own choice.
- Liveness of a hydrate that needs more than the reap age: it fails each time (safe, not live). The model has no clock;
  `ReapSwap` and `ReapExtract` may fire on any hydrate.
- A reaper of an older build that shares the session folder with this build (it still deletes in place).
- A writer outside the worker's control (a Copilot runtime that still runs) that writes under the session's name while
  the folder is replaced.
- A session reset or delete (`session-manager.ts` `_resetSessionState` 2768-2794, `_resetSessionStateForEpoch` 2803-2826).
  They discard the local folder through `removeLocalSessionDir` (2787, 2819), the same rule; the model has no reset step.
- A crash inside a hydrate outside a turn (`SwapCrashAbsent` and `SwapCrashUnmarked` stand for a preamble's hydrate);
  a stale probe inside the preamble; the in-place retry loops of `commitSnapshot` and `commitTurnSnapshot`; the gates of
  the sweep that other models cover (cut sessions, age, the session lock, teardown).
- A legacy head and a different legacy-only folder on another worker (the witness
  `wit.ss-legacy-upload-under-fresh-turn` starts from an empty store; the limit is the same). Two legacy writers are
  last-writer-wins in both stores.
- Epoch `>= 1` chains (`<sessionId>.e<n>.tar.br`), which are versioned-only and throw before any legacy upload.
- Multi-session concurrency, wall-clock `evictAfterMs` timers, and workspace teardown deadlines (`WorkerShutdown.tla`, `TurnCut.tla`).
- Turns of builds before the lifecycle protocol: a legacy blob changes only by a legacy upload of a local folder.
- A partial folder left by the restore of a turn's own commit, or by the sweep's delete of a stale unmarked folder: its
  remainder is never trusted while the head is versioned. Both now use the rename, so no partial folder is left.
- A local folder lost with the disk at a crash (as `WorkerExit` without `LocalSurvivesExit`).
- The `FilesystemSessionStore`'s own steps as separate actions (see the table above), and its CAS lock's reaper of an
  abandoned lock.
- Non-snapshot 404 paths (`statArtifact`, `getSnapshotSizeBytes`), which are read-only.

Design limits (each with a witness case):

- Permanent storage outage (`ss.outage-safe`, `wit.ss-outage-no-publish`): nothing is published while every probe fails.
- Failed drain probes on a legacy-only folder (`wit.ss-drain-legacy-lost`, control `ss.drain-survives-exit`).
- The store wins over an unmarked local folder (`wit.ss-store-wins-over-local`): a turn on another worker starts a new
  versioned chain while the only copy of a legacy conversation is an unmarked local folder; that folder is then replaced or deleted.
- A legacy upload under a turn that started on an empty store (`wit.ss-legacy-upload-under-fresh-turn`): the commit sees a
  legacy head at version 0, which equals its base, and replaces it.

Test evidence:

- `packages/sdk/test/local/snapshot-hostile-environment.test.js`: 17 tests. Each test of a store runs on the blob store
  and on the filesystem store. F1: 3 tests per store and the sweep's test. F1b: 1 per store. F2: 2 per store (`checkpoint`,
  `dehydrate`). The reaper: 2 per store (`hydrateSnapshot`, legacy `hydrate`). 13 of the 17 failed at `a02714af` (the
  second pass's code merged with main); the 4 that passed there are the second pass's blob-store and sweep tests.
- `packages/sdk/test/local/blob-store.test.js` and `packages/sdk/test/local/turn-lifecycle.test.js`, unchanged.
- `packages/sdk/test/local/snapshot-protocol-blob.test.js`, `snapshot-protocol-fs.test.js` and
  `session-store-layout.test.js` (the store conformance suites), unchanged.
