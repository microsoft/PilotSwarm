# SnapshotStore (ss3) correspondence to c7a887ef

Issue #317, third pass: the three gaps that the second pass left open (finding F1b, finding F2 which is item 4 of the
issue, and the sweep's reaper against a running hydrate).
Code at `c7a887ef` (branch `waldemort/issue-317-blob-store-a-failed-snapshot-probe-lets`, which includes main at `e72cfe00`).
This file replaces `CORRESPONDENCE-07da727c-ss2.md` as the binding of `SnapshotStore.tla`; that file describes the model of
the second pass (batch ss2) and is kept for the record, as is `CORRESPONDENCE-c953b0eb-ss1.md` for the first pass.

- Mode `"main"` is bound to `03c00d0d` (main before PR #499).
- Mode `"pr499"` is bound to `80526dcd` (PR #499: items 1 and 2 in `blob-store.ts`).
- Mode `"item3"` is bound to `368ceb32` (the first pass: items 1, 2 and 3; every local delete is a recursive delete in place).
- Mode `"pass2"` is bound to `07da727c` (the second pass: the rename-first local delete and replace at four sites).
- Mode `"fix"` is bound to `c7a887ef` (the third pass: one discard rule for every site, conditional legacy writes, and
  a reaper and an install that are renames of one directory entry).

`SnapshotStore.tla` is a standalone directed model. It discharges `RuntimeLoss`'s assumption that the store head is
known on every probe and `TurnCommit`'s assumption of the snapshot-store CAS and idempotency contract.

Each row's actions are also named in a `// TLA+:` comment at the code line (see "Code annotations" in `README.md`).
Lines are those of `c7a887ef` unless a row names another commit.

| Model | Code (`packages/sdk/src/`) | Label |
|---|---|---|
| Shared epoch-0 blob `<sessionId>.tar.gz` (`storeHead`, `storeVer`, `storeEtag`, `storeContent`, `storeTurnKey`) | `blob-store.ts` `snapshotBlobName` 665-667; `probeFromMetadata` 669-688 (`psver`, `psturnkey`, `pssha`, legacy when `< 1` or absent; the ETag of `getProperties`) | Code behavior |
| `storeTorn`: the blob was archived from a partial folder | `blob-store.ts` `checkpoint` 407-476 archives any existing folder (it has no layout check); `dehydrate` 242-341 archives a folder that passes `waitForSessionSnapshot` 282-293 | Model simplification (content is an id; this flag marks an archive of a partial folder) |
| `KnownProbe` / `ProbeOutcomes` / `ProbeThrows` / `Strict404`: `"absent"` only on HTTP 404 with error code `BlobNotFound`; `"failed"` and `"other404"` throw | `blob-store.ts` `headSnapshot` 691-700 with `isBlobNotFound` 1316-1319; `probeSnapshot` 703-706. **main** `blob-store.ts` 624-633 checked only `error?.statusCode === 404` | Code behavior |
| The local folder: `localDir`, `localMarker` and `localHash` (the snapshot marker's version and content hash), `localDirty` (the turn sentinel), `localTorn` (a partial folder, with or without `workspace.yaml`) | `snapshot-protocol.ts` `readSnapshotMarker` 196-205, `writeSnapshotMarker` 207-215, `readTurnSentinel` 217-224, `writeTurnSentinel` 226-236, `clearTurnSentinel` 238-240; `session-lifecycle.ts` `hasUsableSessionLayout` 173-175. All three files are inside the session folder | Code behavior |
| `Trusted(w)` and `Warm(w, rp)`: no sentinel and the layout anchor present; for a versioned head the marker names the head's version and hash | `session-lifecycle.ts` `runTurnPreamble` 276-378: `localTrusted` 299; empty store 321-326; legacy head 349-353; versioned head 368-372 with `contentMatches` 185-188, which compares the marker's hash, not the files | Code behavior |
| `Hydrate(w)`: a hydrate outside a turn replaces the local folder with the head | `blob-store.ts` legacy `hydrate` 350-400 (stale folder removed 366, temp root 378, swap 382) and `hydrateSnapshot` 837-879 (temp root 852, swap 857); `session-store.ts` `swapInSessionDir` 105-119; `session-manager.ts` `hydrate` 5094-5104, `_hydrateUnlocked` 5106-5122; `session-proxy.ts` `hydrateSession` 6645-6661; `session-lifecycle.ts` `markerFromHydrate` 190-197, `resolveFromStore` 235-263 | Code behavior. After a legacy head, the model keeps no marker, as the legacy `hydrate` does. A preamble's hydrate writes a marker at version 0 there, and the sweep then deletes that folder locally without an upload; the model's sweep probes and uploads, which is the more hostile of the two |
| `StartTurn(w)`: one probe; a failed probe fails the activity; the head bearing this turn's key restores that commit and runs no body; else warm, hydrated or fresh; then the dirty turn sentinel | `session-lifecycle.ts` `runTurnPreamble` 276-378 (probe 304; `recoverAlreadyCommitted` 200-233, reached at 316-318; fresh 321-345, with the discard of the untrusted folder at 343; legacy 349-354; warm 368-372; `resolveFromStore` 377); `session-proxy.ts` preamble call 2589, `writeTurnSentinel` 3276 | Code behavior. The probe, the decision and the hydrate are one step; the hydrate's own stops are `SwapTear`, `SwapCrashAbsent` and `SwapCrashUnmarked`, and a hydrate that outlives the reap age is the three steps `HydrateBegin`, `ReapRoot` and `HydrateInstall`; the discard's own stop is `DiscardTear`. The marker write and the sentinel are separate calls in the code (`session-lifecycle.ts` 242 and 243 after a hydrate); `SwapCrashUnmarked` is the stop between the install and the marker |
| `LockLoss(w)` (bounded to 1): releases the orchestration lock while the worker keeps its local folder or its prepared conditional PUT | Duroxide activity lock expiry lets a second worker run the retry while the first still holds its folder or an in-flight `commitSnapshot` request | Model simplification |
| `CommitProbe(w)`: HEAD probe, the already-committed check, the conflict check, the condition of the PUT | `blob-store.ts` `commitSnapshot` 709-834: `headSnapshot` 738, idempotent retry 740-751, `SnapshotConflictError` 752-754, `conditions` 759 from `probeConditions` 485-487 | Code behavior |
| `CommitWrite(w)` outcome "ack": the conditional `Put Blob` lands; the marker is written and the sentinel is cleared | `blob-store.ts` `blob.upload` with `conditions` 763-773; `session-lifecycle.ts` `commitTurnSnapshot` 485-605: marker 551-556, sentinel 558 | Code behavior |
| `CommitWrite(w)` 409/412 rejection: the store is untouched; the worker returns to `idle` | `blob-store.ts` 812-828 retries the loop up to `COMMIT_MAX_ATTEMPTS` (5, line 662) | Model simplification (the in-place loop is not modelled; a rejected write changes nothing) |
| `CommitWrite(w)` outcome "lost" (hostile `reply-lost`): the PUT lands and its reply is lost | `blob-store.ts` 827 rethrows an error that is not 409/412. `session-lifecycle.ts` `commitTurnSnapshot` catches it at 568-601 and retries `commitSnapshot` up to `COMMIT_TRANSIENT_RETRIES` (3, lines 154 and 495); the retry's probe finds its own commit (`blob-store.ts` 740-751) and the caller restores it (503-549). After the last attempt it throws (602-604): the activity fails with the sentinel dirty and the marker at the base | Code behavior. "Given up" is also a crash between the PUT (`blob-store.ts` 763) and the marker (551) |
| `CommitWrite(w)` outcome "crash-after-marker" (hostile `crash`) | `session-lifecycle.ts`: the process dies between `writeSnapshotMarker` 551-556 and `clearTurnSentinel` 558 | Code behavior |
| `LegacyProbe(w, kind)`: the probe that a legacy path makes first, and the condition that its upload will carry (`wCondKind`, `wCondEtag`); `kind` is a direct checkpoint or dehydrate, or the two steps of the sweep's dehydrate | `blob-store.ts` `checkpoint` 418-435 (`headSnapshot` 420) and `dehydrate` 254-273 (`headSnapshot` 256); the probed head, with its ETag, is kept for the upload; `probeConditions` 485-487 (`If-Match` on the ETag, or `If-None-Match: *`); `session-manager.ts` `checkpoint` 5455-5469 (`_legacyPublishBlocker` 5462), `dehydrate` 4791-4801, `_dehydrateUnlocked` 4819-5087 (`_legacyPublishBlocker` 4840, pre-dehydrate checkpoint 4861, store dehydrate 5014), `_legacyPublishBlocker` 4813-4816 | Code behavior. The sweep's two kinds are live. The direct kinds stand for the public `SessionManager.checkpoint` and `dehydrate`, which no activity of the current orchestration calls, and for the blob store's own two steps only |
| `LegacyStep(w)`, `FailClosedDehydrate`, `FailClosedCheckpoint`: act on the probe that the worker holds. Fail closed on a failed probe; no upload on a versioned probe; `dehydrate` refuses a folder without `workspace.yaml`; else the legacy upload | `blob-store.ts` fail closed 266-273 (`dehydrate`) and 428-435 (`checkpoint`); versioned 257-265 and 421-427; layout check 282-293 (`dehydrate` only); upload 310 (`dehydrate`) and 454 (`checkpoint`), both through `uploadLegacyTar` 496-518. After a layout refusal on the sweep's path, `session-manager.ts` 5039-5053 deletes the folder when the pre-dehydrate checkpoint did not throw; the model lets the folder stay or go. **main** `blob-store.ts` 249-264 and 397-411 uploaded after a failed probe | Code behavior |
| `LegacyStep(w)`, `CondLegacy` (third pass, item 4): the upload carries the probe's condition; when the head changed after the probe the condition fails, nothing is written and the folder stays (`legacyCondLost`) | `blob-store.ts` `uploadLegacyTar` 496-518: `uploadFile` with `conditions` 505; the service's condition failure (HTTP 412 `ConditionNotMet` or 409 `BlobAlreadyExists`, `isArtifactCreateConflict`) becomes `legacyWriteLostError` 507-516; any other error is rethrown (`session-store.ts` 144-149). `dehydrate` rethrows at 331-336 before its local delete at 326; `checkpoint` deletes nothing. `session-manager.ts` `_dehydrateUnlocked` logs a lost pre-dehydrate checkpoint (4864-4874) and goes on to the store dehydrate, which probes again; a lost store dehydrate throws after `DEHYDRATE_STORE_MAX_RETRIES` (1, line 107) attempts (5005-5037) and the sweep logs it (3027) and keeps the folder. **pass2** `blob-store.ts` 362 and 509: `uploadFile` without a condition | Code behavior. A checkpoint that loses goes to the sweep's dehydrate step (`sweep_deh`); a dehydrate that loses returns to idle with its folder |
| `LegacyStep(w)` outcome "lost" (hostile `reply-lost`): the legacy upload lands and its reply is lost | `blob-store.ts` `dehydrate` rethrows at 331-336 and keeps the folder; `session-manager.ts` `_dehydrateUnlocked` tries the store dehydrate once (5005-5037) and throws; the sweep logs it. A lost reply of the pre-dehydrate checkpoint is logged and the dehydrate still runs (4857-4873). A failed `meta.json` upload after the tar upload (`blob-store.ts` 322, 461) has the same outcome | Code behavior (for a checkpoint the outcome equals a reply that arrives). An upload that fails and does not land has the outcome of a failed probe |
| `InGap(w)` and hostile `stale-probe`: steps of other workers between a legacy path's probe and its upload | `blob-store.ts`: the probe (256, 420) and the upload (310, 454) are separate network calls; the folder is archived between them | Code behavior (item 4 of #317; finding F2, closed by `CondLegacy`) |
| `LegacyDelete(w)`: `dehydrate` deletes the local folder after its upload, or after a versioned probe | `session-store.ts` `removeLocalSessionDir` 87-89 and `discardLocalDir` 60-83, called from `blob-store.ts` at 263 and 326. **item3** `blob-store.ts` 256 and 316: `fs.rmSync(sessionDir, { recursive: true, force: true })` | Code behavior |
| `LegacyDeleteCrash(w)` (hostile `crash`): the process dies after the upload and before the local delete | `blob-store.ts` between 310 and 326 | Code behavior |
| `LegacyDeleteTear(w)` (hostile `tear-delete`, closed in Modes `pass2` and `fix`): the delete stops part-way | **item3** `blob-store.ts` 256 and 316 (a recursive delete in place). In `c7a887ef` the rename at `session-store.ts` 69 moves the whole folder first; the delete at 76 runs on the moved folder | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepLocalDelete(w)` and `SweepDeletes(w)`: a folder with a snapshot marker (also a marker at version 0, which the model does not have), or after item 3 an unmarked folder that `_legacyPublishBlocker` blocks, is deleted locally without a probe | `session-manager.ts` `sweepIdleSessions` 2909-3058: marker and blocker 2946-2947; committed 2985-2989; blocked 2996-3003; `removeLocalSessionDir` at 2988 and 3002 | Code behavior |
| `SweepDeleteTear(w)` (hostile `tear-sweep`, closed in Modes `pass2` and `fix`): the sweep's delete stops part-way | **item3** `session-manager.ts` 2764 and 2777: `fs.rmSync(sessionDir, ...)`. In `c7a887ef` the rename at `session-store.ts` 69 moves the whole folder first | Code behavior of item3; closed by `AtomicLocal` |
| `IdleSweepProbe(w)` and `DrainStart(w)`: a clean unmarked folder is probed; the drain goes on to `WorkerExit` | `session-manager.ts` `sweepIdleSessions` 2948-2967 (`probeSnapshot` 2955); `worker.ts` idle sweep 1366 and drain sweep 1579 | Code behavior |
| `SweepDecide(w)`, `FailClosedSweep`: a failed probe skips the session (after item 3); a versioned probe deletes the stale unmarked folder; else the sweep enters `_dehydrateUnlocked` | `session-manager.ts` skip 2956-2965 (`evictionProbeSkips` 2958), versioned 3004-3007, legacy 3008-3012. **main** / **pr499** `session-manager.ts` 2750-2767 called `probeSnapshot(sessionId).catch(() => null)` | Code behavior |
| The sweep runs on any idle worker's folder | `session-manager.ts` 2917-2920: only sessions that this process served are candidates; `withRunTurnLock` 2885-2897 records a session before its turn preamble runs | Model simplification (after a restart the model lets the sweep run at once; in the code a turn must touch the session first, and a preamble whose probe then fails leaves this state) |
| `WorkerExit(w)`: the worker exits after the drain sweep; without `LocalSurvivesExit` the folder is gone | `worker.ts` `gracefulShutdown` 1579 (`sweepIdleSessions(1)`), then the process exits | Code behavior |
| `SwapTear(w)` (hostile `tear-swap`, closed in Modes `pass2` and `fix`): a preamble's hydrate stops inside its delete of the old folder | **item3** `blob-store.ts` `hydrateSnapshot` 791-792: `fs.rmSync(sessionDir, ...)`, then `fs.renameSync(extracted, sessionDir)`. In `c7a887ef` `session-store.ts` `swapInSessionDir` 105-119 (called at `blob-store.ts` 857) moves the old folder away with one rename (`discardLocalDir` at 119) | Code behavior of item3; closed by `AtomicLocal` |
| `SwapCrashAbsent(w)` (hostile `crash`): the hydrate dies with the old folder gone and the new one not in place | `session-store.ts` `swapInSessionDir` between the discard of the old folder at 112 and the install rename at 114 | Code behavior |
| `SwapCrashUnmarked(w)` (hostile `crash`): the hydrate dies after the new folder is in place and before the marker is written | `blob-store.ts` 857, then `session-lifecycle.ts` `markerFromHydrate` at 204, 242 or 394 | Code behavior |
| `ExtractTear(w)` (hostile `tear-extract`, closed in Modes `pass2` and `fix`): the legacy hydrate's extract into the session folder stops part-way | **item3** `blob-store.ts` `hydrate` 352-366: delete the folder, then `extractSessionArchive(this.sessionStateDir, ...)` in place. In `c7a887ef` 378-385 extract into a temp root and swap | Code behavior of item3; closed by `AtomicLocal` |
| `DiscardTear(w)` (hostile `tear-discard`, closed in Mode `fix`): the preamble's discard of an untrusted folder, when the store is empty, stops part-way | **pass2** `session-lifecycle.ts` `runTurnPreamble` 337-340: `fs.rmSync(sessionDir, { recursive: true, force: true })` at 339. In `c7a887ef` `removeLocalSessionDir` at 343: the rename at `session-store.ts` 69 moves the whole folder first | Code behavior of pass2 (finding F1b); closed by `AtomicDiscard` |
| `HydrateBegin(w, kind)` (hostile `reap`): a hydrate that outlives the reap age downloads the head and extracts it into a temp root; other steps run before its install. `kind` is a preamble's hydrate (`swap`) or the legacy hydrate (`extract`), which removes the stale folder first | `blob-store.ts` `hydrateSnapshot` 837-879 (download 846, temp root 852, extract 854) and legacy `hydrate` 350-400 (stale folder removed 366, download 375, temp root 378, extract 380); `session-store.ts` `extractSessionArchive` 578-601 (it extracts only the archive member `<sessionId>`, without that name, 589-594: the temp root is the session folder itself, and an archive that does not hold that folder fails) | Code behavior. The download is one response (bytes and metadata together). The flags of a hydrate (what it downloaded) are set when it returns, in `HydrateInstall`. Model simplification: the model does not hold the orchestration lock for a slow preamble's hydrate, so the other worker may run turns meanwhile without a counted lock loss. That allows more interleavings than the code does |
| `ReapRoot(w)`, `ReapByRename`: the sweep's reaper takes a temp root that is older than the reap age while its hydrate still runs. In Mode `fix` one rename moves the root away. Before, the reaper deleted inside the root in place: the delete stops part-way (the root stays, damaged) or removes the root | `session-manager.ts` reaper 3035-3056: a `.ps-hydrate-` or `.ps-evict-` folder older than one hour (3051) goes to `discardLocalDir` 3052, whose rename (`session-store.ts` 69) takes the root before the delete (76). **pass2** `session-manager.ts` 3072-3084: `fs.rmSync(orphan, ...)` in place, errors ignored | Code behavior of pass2; closed by `ReapByRename`. The reaper may be another process that shares the folder. The reap age is a step that may fire, not a clock |
| `HydrateInstall(w)`: the hydrate installs its temp root. In Mode `fix` the old folder leaves the session's name, then the root is renamed into place: one rename of the entry that the reaper takes, so exactly one of the two succeeds. A root that was taken gives a failed hydrate: the old folder stays when the hydrate sees the missing root first, and no folder stays when the reaper took the root after the old folder left its name. Before Mode `fix` the hydrate moved a folder out of the root, so a damaged root gave a damaged session folder and a hydrate that reported success (`hydratedDamaged`) | `session-store.ts` `swapInSessionDir` 105-119: the root is checked (111; a missing root throws there, before the old folder is touched), the old folder is discarded (112), the root is renamed to the session's name (114; a missing root throws at 116). Called from `blob-store.ts` 857 and 382 and from the filesystem store. A preamble's hydrate then writes the marker and clears the sentinel (`session-lifecycle.ts` 242-243); the legacy hydrate writes neither. **pass2** `blob-store.ts` 876 and 436 moved `<root>/<sessionId>` into place, whatever it held. **ae9b7389** (the third pass before its review) renamed the root in the reaper and `<root>/<sessionId>` in the install: two different entries, so a reaper in another process could still lose to an install whose rename was in flight | Code behavior of pass2; closed by `ReapByRename`. The install and the marker are one step in the model (`SwapCrashUnmarked` is the stop between them) |
| `TearLocal(w)`: after a delete that stopped, the sentinel, the marker and `workspace.yaml` each survive or not | A recursive delete removes a folder's entries in directory order, which the code does not control (the comment at `session-lifecycle.ts` 167-172 says so) | Code behavior |
| `basis`, `saved`, `landedKeys`, `committedContents`, `gh`: the saved content that a content builds on, and flags | Read by no guard of the model | Model simplification (history) |
| `Inv_SavedTurnsKept`, `Inv_TurnBaseSaved`, `Inv_StoreNeverGoesBack`, `Inv_OnlyCopyNotDeleted`, `Inv_StoreNeverTorn`, `Inv_TurnSavedOnce` | The promises P1 to P6 of `docs/botdocs/issue-317/design-spec.md` | Rule to evaluate |
| `Inv_VersionedNeverReplaced`, `Inv_NoCommittedTurnLost`, `Inv_HydrateOnlyCommitted`, `Inv_NoUploadAfterFailedProbe`, `Inv_SweepSkipsFailedProbe`, `Inv_NoSweepOverwrite`, `Inv_CasProtectsVersionedHead` | Requirements of issue #317 | Rule to evaluate |

`FilesystemSessionStore` (`session-store.ts`) is not a separate model. It carries `// TLA+:` comments where it has the
same step as the blob store, and it differs in one step:

| Step | `FilesystemSessionStore` | Blob store |
|---|---|---|
| Local folder: delete, replace, legacy extract | The same functions: `removeLocalSessionDir` at 1037, 1071 and 1116; `swapInSessionDir` at 982 (`hydrateSnapshot` 942-1000) and 1122 (legacy `hydrate` 1099-1126, now through a temp root) | As in the table above |
| The check before a legacy write (`LegacyProbe`, `FailClosedDehydrate`, `FailClosedCheckpoint`) | `hasVersionedSnapshot` 1011-1024 reads the meta file once (1016-1021) and classifies the head from that one read (1022). Only a missing file means "no snapshot"; any other read or parse error throws, and nothing is written | `headSnapshot` throws on a failed probe |
| Legacy write after a probe (`LegacyStep`, item 4) | `writeLegacySnapshot` 1083-1096: under `withCasLock` 748-789, the lock of `commitSnapshot` 846-939, it checks again for a versioned snapshot (1090) and writes. No commit of another worker comes between the check and the write while the lock holds. A versioned snapshot found there throws `legacyWriteLostError` and keeps the local files. The write has the exclusion that a versioned commit has in this store, not more: the lock is taken over after 60 s (763-771), and the tar and the meta file are two renames (1091-1094), so a crash between them leaves a new tar under old metadata | A condition on the upload |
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
- The reaper race (fixed at `b60de730`; found by the model-to-code review of the second pass, not by TLC): the sweep
  deletes inside the temp root of a hydrate that still runs, and the hydrate puts the damaged folder in place. Cases
  `comparison.ss-pass2-reap-swap` and `-reap-extract` (Mode `pass2`, each fails), `ss.hostile-reap-*` (Mode `fix`, pass),
  `fault.ss-reap-in-place`, witnesses `wit.ss-reaped-hydrate-failed` and `wit.ss-slow-hydrate-installed`.
- Review round 1 of the third pass (GPT-6.2 Sol, on `80f71585`) found that the first fix of the reaper race renamed two
  different entries (finding R1), that the model made the reap and the install one step (R8), and that the filesystem
  store's legacy write treated an unreadable meta file as "no snapshot" (R3). Fixed at `b60de730`: the install is one
  rename of the entry that the reaper takes; the model has `HydrateBegin`, `ReapRoot` and `HydrateInstall`; the check
  fails closed.
- Review round 2 (the same reviewer, on `b60de730` and its fixes) found no interleaving that defeats the one-entry
  rename. It found that the filesystem check read the meta file twice (finding S1), that the extract accepted an archive
  of another session (S3), that the model gave a taken root one outcome and set a hydrate's flags at its start (S4), and
  that every HTTP 409 or 412 counted as a lost condition (S5). Fixed at `c7a887ef` and in this model. Finding S2, the
  takeover of the filesystem store's lock from a live holder, is open. The dispositions of all findings are in
  `docs/botdocs/issue-317/implementation-report.md`.
- A model error of the second pass, corrected before its final run: the warm rule first compared the folder's content with
  the head. The code compares the marker's hash.

Not modelled:

- A turn that runs again after its commit landed, because the saved result in the restored folder cannot be read
  (`session-lifecycle.ts` `recoverAlreadyCommitted` 200-233 chooses a second run over a wrong result). `Inv_TurnSavedOnce`
  does not hold on that path, by the code's own choice.
- Liveness of a hydrate that needs more than the reap age: it fails each time (safe, not live). The model has no clock;
  `ReapRoot` may fire on any hydrate that `HydrateBegin` started.
- Two processes that share one local session folder and run the same session at the same time (review finding R4): the
  marker is written by path after the install, and the trust check reads by path. The model gives each worker its own
  folder; only the reaper reaches into another process's temp root. Older than this change.
- The filesystem store's CAS lock when its holder stalls for more than 60 s (review findings R2 and S2, open): another
  worker takes the lock and commits, and the stalled legacy write then replaces that commit. The store's versioned commit
  has the same limit. Also a crash between the two renames of a filesystem legacy write (R5). Both are older than this
  change and apply to that store only.
- A filesystem meta file that names a version while its archive is missing or cannot be seen: the store's probe calls
  that head absent, as before this change, and a legacy write goes on (the rest of review finding S1).
- A session reset that runs while a legacy write or a hydrate of the same session is in flight (review finding R5): the
  write or the hydrate can put pre-reset state back.
- Two legacy operations of one session on one host that share the temp archive path `<tmp>/<sessionId>.tar` (review
  finding R11; `blob-store.ts` 295, 368 and 444). Older than this change.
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
- The `FilesystemSessionStore`'s own steps as separate actions (see the table above).
- Non-snapshot 404 paths (`statArtifact`, `getSnapshotSizeBytes`), which are read-only.

Design limits (each with a witness case):

- Permanent storage outage (`ss.outage-safe`, `wit.ss-outage-no-publish`): nothing is published while every probe fails.
- Failed drain probes on a legacy-only folder (`wit.ss-drain-legacy-lost`, control `ss.drain-survives-exit`).
- The store wins over an unmarked local folder (`wit.ss-store-wins-over-local`): a turn on another worker starts a new
  versioned chain while the only copy of a legacy conversation is an unmarked local folder; that folder is then replaced or deleted.
- A legacy upload under a turn that started on an empty store (`wit.ss-legacy-upload-under-fresh-turn`): the commit sees a
  legacy head at version 0, which equals its base, and replaces it.

Test evidence:

- `packages/sdk/test/local/snapshot-hostile-environment.test.js`: 24 tests. Each test of a store runs on the blob store
  and on the filesystem store. F1: 3 tests per store and the sweep's test. F1b: 1 per store. F2: 2 per store (`checkpoint`,
  `dehydrate`), with a real commit of a second worker against the same store while the legacy path archives. An
  unreadable filesystem head: 2, and a head whose second read fails inside the lock: 2. An archive of another session: 1.
  The reaper: 3 per store (`hydrateSnapshot` with the reap before the install, the same with the reap during the
  installing rename, and the legacy `hydrate`). 20 of the 24 failed at `a02714af` (the second pass's code merged with
  main); the 4 that passed there are the second pass's blob-store and sweep tests. One of the 20, the filesystem legacy
  `hydrate` under the reaper, failed there in its setup: that code extracted in place and had no temp root. 5 of the 24
  failed at `80f71585` (the third pass before its review) and 3 failed at `b60de730` (after review round 1). All 24 pass
  at `c7a887ef`.
- A mutation control at `c7a887ef`: with the reaper put back to a delete in place, the four "reaped temp root" tests
  fail. The two tests of the reap during the installing rename still pass, because they do the reaper's steps by hand.
- `packages/sdk/test/local/blob-store.test.js` and `packages/sdk/test/local/turn-lifecycle.test.js`, unchanged.
- `packages/sdk/test/local/snapshot-protocol-blob.test.js`, `snapshot-protocol-fs.test.js` and
  `session-store-layout.test.js` (the store conformance suites), unchanged.
