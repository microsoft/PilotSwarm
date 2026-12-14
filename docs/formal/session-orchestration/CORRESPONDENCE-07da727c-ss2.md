# SnapshotStore (ss2) correspondence to 07da727c

Issue #317, second pass: the hostile environment of blob session storage across two workers.
Code at `07da727c` (branch `waldemort/issue-317-blob-store-a-failed-snapshot-probe-lets`, which includes main at `e5785173`).
This file replaces `CORRESPONDENCE-c953b0eb-ss1.md` as the binding of `SnapshotStore.tla`; that file describes the model of the
first pass (batch ss1) and is kept for the record.

- Mode `"main"` is bound to `03c00d0d` (main before PR #499).
- Mode `"pr499"` is bound to `80526dcd` (PR #499: items 1 and 2 in `blob-store.ts`).
- Mode `"item3"` is bound to `368ceb32` (the first pass: items 1, 2 and 3; every local delete is a recursive delete in place).
- Mode `"fix"` is bound to `07da727c` (the first pass, and the rename-first local delete and replace of the second pass).

`SnapshotStore.tla` is a standalone directed model. It discharges `RuntimeLoss`'s assumption that the store head is
known on every probe and `TurnCommit`'s assumption of the snapshot-store CAS and idempotency contract.

Each row's actions are also named in a `// TLA+:` comment at the code line (see "Code annotations" in `README.md`).
Lines are those of `07da727c` unless a row names another commit.

| Model | Code (`packages/sdk/src/`) | Label |
|---|---|---|
| Shared epoch-0 blob `<sessionId>.tar.gz` (`storeHead`, `storeVer`, `storeEtag`, `storeContent`, `storeTurnKey`) | `blob-store.ts` `snapshotBlobName` 678-680; `probeFromMetadata` 682-702 (`psver`, `psturnkey`, `pssha`, legacy when `< 1` or absent) | Code behavior |
| `storeTorn`: the blob was archived from a partial folder | `blob-store.ts` `checkpoint` 462-532 archives any existing folder (it has no layout check); `dehydrate` 294-393 archives a folder that passes `waitForSessionSnapshot` 333-344 | Model simplification (content is an id; this flag marks an archive of a partial folder) |
| `KnownProbe` / `ProbeOutcomes` / `ProbeThrows` / `Strict404`: `"absent"` only on HTTP 404 with error code `BlobNotFound`; `"failed"` and `"other404"` throw | `blob-store.ts` `headSnapshot` 704-714 with `isBlobNotFound` 1335-1338; `probeSnapshot` 716-719. **main** `blob-store.ts` 624-633 checked only `error?.statusCode === 404` | Code behavior |
| The local folder: `localDir`, `localMarker` and `localHash` (the snapshot marker's version and content hash), `localDirty` (the turn sentinel), `localTorn` (a partial folder, with or without `workspace.yaml`) | `snapshot-protocol.ts` `readSnapshotMarker` 196-205, `writeSnapshotMarker` 207-215, `readTurnSentinel` 217-224, `writeTurnSentinel` 226-236, `clearTurnSentinel` 238-240; `session-lifecycle.ts` `hasUsableSessionLayout` 172-174. All three files are inside the session folder | Code behavior |
| `Trusted(w)` and `Warm(w, rp)`: no sentinel and the layout anchor present; for a versioned head the marker names the head's version and hash | `session-lifecycle.ts` `runTurnPreamble` 275-374: `localTrusted` 298; empty store 320-324; legacy head 345-349; versioned head 363-368 with `contentMatches` 184-187, which compares the marker's hash, not the files | Code behavior |
| `Hydrate(w)`: a hydrate outside a turn replaces the local folder with the head | `blob-store.ts` legacy `hydrate` 402-455 (stale folder removed 418, swap 436) and `hydrateSnapshot` 852-898 (swap 876); `session-manager.ts` `hydrate` 5123-5133, `_hydrateUnlocked` 5135-5152; `session-proxy.ts` `hydrateSession` 6645-6661; `session-lifecycle.ts` `markerFromHydrate` 189-196, `resolveFromStore` 234-262 | Code behavior. After a legacy head, the model keeps no marker, as the legacy `hydrate` does. A preamble's hydrate writes a marker at version 0 there, and the sweep then deletes that folder locally without an upload; the model's sweep probes and uploads, which is the more hostile of the two |
| `StartTurn(w)`: one probe; a failed probe fails the activity; the head bearing this turn's key restores that commit and runs no body; else warm, hydrated or fresh; then the dirty turn sentinel | `session-lifecycle.ts` `runTurnPreamble` 275-374 (probe 303; `recoverAlreadyCommitted` 199-232, reached at 315-317; fresh 320-341; legacy 345-350; warm 363-368; `resolveFromStore` 373); `session-proxy.ts` preamble call 2589, `writeTurnSentinel` 3276 | Code behavior. The probe, the decision and the hydrate are one step; the hydrate's own stops are `SwapTear`, `SwapCrashAbsent` and `SwapCrashUnmarked` |
| `LockLoss(w)` (bounded to 1): releases the orchestration lock while the worker keeps its local folder or its prepared conditional PUT | Duroxide activity lock expiry lets a second worker run the retry while the first still holds its folder or an in-flight `commitSnapshot` request | Model simplification |
| `CommitProbe(w)`: HEAD probe, the already-committed check, the conflict check, the condition of the PUT | `blob-store.ts` `commitSnapshot` 722-849: `headSnapshot` 751, idempotent retry 753-764, `SnapshotConflictError` 765-767, `conditions` 772-774 | Code behavior |
| `CommitWrite(w)` outcome "ack": the conditional `Put Blob` lands; the marker is written and the sentinel is cleared | `blob-store.ts` `blob.upload` with `conditions` 778-788; `session-lifecycle.ts` `commitTurnSnapshot` 481-600: marker 547-552, sentinel 554 | Code behavior |
| `CommitWrite(w)` 409/412 rejection: the store is untouched; the worker returns to `idle` | `blob-store.ts` 827-843 retries the loop up to `COMMIT_MAX_ATTEMPTS` (5, line 675) | Model simplification (the in-place loop is not modelled; a rejected write changes nothing) |
| `CommitWrite(w)` outcome "lost" (hostile `reply-lost`): the PUT lands and its reply is lost | `blob-store.ts` 842 rethrows an error that is not 409/412. `session-lifecycle.ts` `commitTurnSnapshot` catches it at 564-597 and retries `commitSnapshot` up to `COMMIT_TRANSIENT_RETRIES` (3, lines 153 and 491); the retry's probe finds its own commit (`blob-store.ts` 753-764) and the caller restores it (499-545). After the last attempt it throws (598-600): the activity fails with the sentinel dirty and the marker at the base | Code behavior. "Given up" is also a crash between the PUT (`blob-store.ts` 778) and the marker (547) |
| `CommitWrite(w)` outcome "crash-after-marker" (hostile `crash`) | `session-lifecycle.ts`: the process dies between `writeSnapshotMarker` 547-552 and `clearTurnSentinel` 554 | Code behavior |
| `LegacyProbe(w, kind)`: the probe that a legacy path makes first; `kind` is a direct checkpoint or dehydrate, or the two steps of the sweep's dehydrate | `blob-store.ts` `checkpoint` 473-481 (`headSnapshot` 474) and `dehydrate` 306-316 (`headSnapshot` 307); `session-manager.ts` `checkpoint` 5484-5498 (`_legacyPublishBlocker` 5491), `dehydrate` 4820-4830, `_dehydrateUnlocked` 4848-5116 (`_legacyPublishBlocker` 4869, pre-dehydrate checkpoint 4890, store dehydrate 5043), `_legacyPublishBlocker` 4842-4845 | Code behavior. The sweep's two kinds are live. The direct kinds stand for the public `SessionManager.checkpoint` and `dehydrate`, which no activity of the current orchestration calls, and for the blob store's own two steps only |
| `LegacyStep(w)`, `FailClosedDehydrate`, `FailClosedCheckpoint`: act on the probe that the worker holds. Fail closed on a failed probe; no upload on a versioned probe; `dehydrate` refuses a folder without `workspace.yaml`; else an unconditional upload | `blob-store.ts` fail closed 317-324 (`dehydrate`) and 482-489 (`checkpoint`); versioned 308-316 and 475-481; layout check 333-344 (`dehydrate` only); upload 362 (`dehydrate`) and 509 (`checkpoint`), both `uploadFile` without a condition. After a layout refusal on the sweep's path, `session-manager.ts` 5068-5082 deletes the folder when the pre-dehydrate checkpoint did not throw; the model lets the folder stay or go. **main** `blob-store.ts` 249-264 and 397-411 uploaded after a failed probe | Code behavior |
| `LegacyStep(w)` outcome "lost" (hostile `reply-lost`): the legacy upload lands and its reply is lost | `blob-store.ts` `dehydrate` rethrows at 383-388 and keeps the folder; `session-manager.ts` `_dehydrateUnlocked` tries the store dehydrate `DEHYDRATE_STORE_MAX_RETRIES` (1, line 107) times (5034-5066) and throws; the sweep logs it. A lost reply of the pre-dehydrate checkpoint is logged and the dehydrate still runs (4887-4903). A failed `meta.json` upload after the tar upload (`blob-store.ts` 374, 516) has the same outcome | Code behavior (for a checkpoint the outcome equals a reply that arrives). An upload that fails and does not land has the outcome of a failed probe |
| `InGap(w)` and hostile `stale-probe`: steps of other workers between a legacy path's probe and its upload | `blob-store.ts`: the probe (307, 474) and the upload (362, 509) are separate network calls, and the upload carries no `ifMatch` / `ifNoneMatch` | Code behavior (item 4 of #317; open finding F2) |
| `LegacyDelete(w)`: `dehydrate` deletes the local folder after its upload, or after a versioned probe | `blob-store.ts` `removeLocalSessionDir` 156-177, called at 314 and 378. **item3** `blob-store.ts` 256 and 316: `fs.rmSync(sessionDir, { recursive: true, force: true })` | Code behavior |
| `LegacyDeleteCrash(w)` (hostile `crash`): the process dies after the upload and before the local delete | `blob-store.ts` between 362 and 378 | Code behavior |
| `LegacyDeleteTear(w)` (hostile `tear-delete`, closed in Mode `fix`): the delete stops part-way | **item3** `blob-store.ts` 256 and 316 (a recursive delete in place). In `07da727c` the rename at 163 moves the whole folder first | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepLocalDelete(w)` and `SweepDeletes(w)`: a marked folder, or after item 3 an unmarked folder that `_legacyPublishBlocker` blocks, is deleted locally without a probe | `session-manager.ts` `sweepIdleSessions` 2945-3087: marker and blocker 2982-2983; committed 3021-3025; blocked 3032-3039; `_removeLocalSessionDir` 2912-2934 | Code behavior |
| `SweepDeleteTear(w)` (hostile `tear-sweep`, closed in Mode `fix`): the sweep's delete stops part-way | **item3** `session-manager.ts` 2764 and 2777: `fs.rmSync(sessionDir, ...)`. In `07da727c` the rename at 2919 moves the whole folder first | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepProbe(w)` and `DrainStart(w)`: a clean unmarked folder is probed; the drain goes on to `WorkerExit` | `session-manager.ts` `sweepIdleSessions` 2984-3003 (`probeSnapshot` 2991); `worker.ts` idle sweep 1366 and drain sweep 1579 | Code behavior |
| `SweepDecide(w)`, `FailClosedSweep`: a failed probe skips the session (after item 3); a versioned probe deletes the stale unmarked folder; else the sweep enters `_dehydrateUnlocked` | `session-manager.ts` skip 2992-3001 (`evictionProbeSkips` 2994), versioned 3040-3043, legacy 3044-3048. **main** / **pr499** `session-manager.ts` 2750-2767 called `probeSnapshot(sessionId).catch(() => null)` | Code behavior |
| The sweep runs on any idle worker's folder | `session-manager.ts` 2953-2956: only sessions that this process served are candidates; `withRunTurnLock` 2889-2901 records a session before its turn preamble runs | Model simplification (after a restart the model lets the sweep run at once; in the code a turn must touch the session first, and a preamble whose probe then fails leaves this state) |
| `WorkerExit(w)`: the worker exits after the drain sweep; without `LocalSurvivesExit` the folder is gone | `worker.ts` `gracefulShutdown` 1579 (`sweepIdleSessions(1)`), then the process exits | Code behavior |
| `SwapTear(w)` (hostile `tear-swap`, closed in Mode `fix`): a preamble's hydrate stops inside its delete of the old folder | **item3** `blob-store.ts` `hydrateSnapshot` 791-792: `fs.rmSync(sessionDir, ...)`, then `fs.renameSync(extracted, sessionDir)`. In `07da727c` `swapInSessionDir` 183-190 (called at 877) moves the old folder away with one rename | Code behavior of item3; closed by `AtomicLocal` |
| `SwapCrashAbsent(w)` (hostile `crash`): the hydrate dies with the old folder gone and the new one not in place | `blob-store.ts` `swapInSessionDir` between the renames at 185 and 189 | Code behavior |
| `SwapCrashUnmarked(w)` (hostile `crash`): the hydrate dies after the new folder is in place and before the marker is written | `blob-store.ts` 876, then `session-lifecycle.ts` `markerFromHydrate` at 203, 241 or 390 | Code behavior |
| `ExtractTear(w)` (hostile `tear-extract`, closed in Mode `fix`): the legacy hydrate's extract into the session folder stops part-way | **item3** `blob-store.ts` `hydrate` 352-366: delete the folder, then `extractSessionArchive(this.sessionStateDir, ...)` in place. In `07da727c` 430-440 extract into a temp root and swap | Code behavior of item3; closed by `AtomicLocal` |
| `DiscardTear(w)` (hostile `tear-discard`, open): the preamble's discard of an untrusted folder, when the store is empty, stops part-way | `session-lifecycle.ts` `runTurnPreamble` 337-340: `fs.rmSync(sessionDir, { recursive: true, force: true })` at 339 | Code behavior (open finding F1b) |
| `TearLocal(w)`: after a delete that stopped, the sentinel, the marker and `workspace.yaml` each survive or not | A recursive delete removes a folder's entries in directory order, which the code does not control (the comment at `session-lifecycle.ts` 166-171 says so) | Code behavior |
| `basis`, `saved`, `landedKeys`, `committedContents`, `gh`: the saved content that a content builds on, and flags | Read by no guard of the model | Model simplification (history) |
| `Inv_SavedTurnsKept`, `Inv_TurnBaseSaved`, `Inv_StoreNeverGoesBack`, `Inv_OnlyCopyNotDeleted`, `Inv_StoreNeverTorn`, `Inv_TurnSavedOnce` | The promises P1 to P6 of `docs/botdocs/issue-317/design-spec.md` | Rule to evaluate |
| `Inv_VersionedNeverReplaced`, `Inv_NoCommittedTurnLost`, `Inv_HydrateOnlyCommitted`, `Inv_NoUploadAfterFailedProbe`, `Inv_SweepSkipsFailedProbe`, `Inv_NoSweepOverwrite`, `Inv_CasProtectsVersionedHead` | Requirements of issue #317 | Rule to evaluate |

Bounds: one session, two workers (`w1`, `w2`), `MaxCommits` 1 (or 2 from an empty store), `MaxStarts = MaxCommits + 1`,
`MaxLegacyOps = 1`, `MaxSweeps = 2`, at most one lock loss (`AllowLockLoss`), and `MaxEnvFaults` hostile transitions
(0 in the first pass's cases, 1 per hostile case, 2 in the `ss.hostile-all-*` cases). Every case uses `CHECK_DEADLOCK TRUE`
with the terminal stutter `Done`.

Findings of batch ss2 (traces in `docs/botdocs/issue-317/implementation-report.md`):

- F1 (fixed at `07da727c`): a local delete or in-place extract that stops part-way leaves a partial folder that the next turn
  trusts or the sweep uploads. Cases `comparison.ss-item3-tear-swap`, `-tear-extract`, `-tear-delete`, `-tear-sweep`
  (Mode `item3`, each fails), `ss.hostile-tear-*` and `ss.hostile-all-*` (Mode `fix`, pass), `fault.ss-torn-local-replace`.
- F1b (open): the same at the preamble's discard in `session-lifecycle.ts`. Cases `open.ss-tear-discard-*`.
- F2 (open, item 4 of #317): a legacy upload after a stale probe replaces a versioned commit. Cases `open.ss-stale-probe-*`.
- A model error of this pass, corrected before the final run: the warm rule first compared the folder's content with the
  head. The code compares the marker's hash. `comparison.ss-item3-tear-swap` passed where it had to fail; `localHash` fixed it.

Not modelled:

- A turn that runs again after its commit landed, because the saved result in the restored folder cannot be read
  (`session-lifecycle.ts` `recoverAlreadyCommitted` 199-232 chooses a second run over a wrong result). `Inv_TurnSavedOnce`
  does not hold on that path, by the code's own choice.
- The sweep's reaper of hydrate temp roots that are older than one hour (`session-manager.ts` 3072-3084) against a hydrate
  that is still extracting after one hour. It can damage the incoming folder. It is older than this pass; the legacy
  `hydrate` now uses a temp root too. Found by the model-to-code review, not by TLC.
- A writer outside the worker's control (a Copilot runtime that still runs) that writes under the session's name while
  the folder is replaced.
- A crash inside a hydrate outside a turn (`SwapCrashAbsent` and `SwapCrashUnmarked` stand for a preamble's hydrate);
  a stale probe inside the preamble; the in-place retry loops of `commitSnapshot` and `commitTurnSnapshot`; the gates of
  the sweep that other models cover (cut sessions, age, the session lock, teardown).
- A legacy head and a different legacy-only folder on another worker (the witness
  `wit.ss-legacy-upload-under-fresh-turn` starts from an empty store; the limit is the same).
- A fix for item 4 of #317 (conditional `ifMatch` / `ifNoneMatch` on legacy uploads).
- Epoch `>= 1` chains (`<sessionId>.e<n>.tar.br`), which are versioned-only and throw before any legacy upload.
- Multi-session concurrency, wall-clock `evictAfterMs` timers, and workspace teardown deadlines (`WorkerShutdown.tla`, `TurnCut.tla`).
- Turns of builds before the lifecycle protocol: a legacy blob changes only by a legacy upload of a local folder.
- A partial folder left by the restore of a turn's own commit, or by the sweep's delete of a stale unmarked folder: its
  remainder is never trusted while the head is versioned.
- A local folder lost with the disk at a crash (as `WorkerExit` without `LocalSurvivesExit`).
- `FilesystemSessionStore` (`session-store.ts`): the same contract on a local disk, with no network outcomes. Its
  `dehydrate`, `hydrate` and `hydrateSnapshot` still delete the local folder in place (F1 applies; not changed here), and it
  carries no `// TLA+:` comments.
- Non-snapshot 404 paths (`statArtifact`, `getSnapshotSizeBytes`), which are read-only.

Design limits (each with a witness case):

- Permanent storage outage (`ss.outage-safe`, `wit.ss-outage-no-publish`): nothing is published while every probe fails.
- Failed drain probes on a legacy-only folder (`wit.ss-drain-legacy-lost`, control `ss.drain-survives-exit`).
- The store wins over an unmarked local folder (`wit.ss-store-wins-over-local`): a turn on another worker starts a new
  versioned chain while the only copy of a legacy conversation is an unmarked local folder; that folder is then replaced or deleted.
- A legacy upload under a turn that started on an empty store (`wit.ss-legacy-upload-under-fresh-turn`): the commit sees a
  legacy head at version 0, which equals its base, and replaces it.

Test evidence:

- `packages/sdk/test/local/snapshot-hostile-environment.test.js`: 4 regressions for F1 (each failed at `368ceb32`), and
  2 skipped tests for F1b and F2 (each fails when its skip is removed).
- `packages/sdk/test/local/blob-store.test.js` (10 tests) and `packages/sdk/test/local/turn-lifecycle.test.js` (36 tests), unchanged.
- `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` (19 tests) and `packages/sdk/test/unit/session-workspace-release.test.mjs` (26 tests).
