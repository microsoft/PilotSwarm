# TurnConsistency correspondence to 9c9f6f01

This file maps every action and guard of `TurnConsistency.tla` to the code at `9c9f6f01`: issue 520's change on top of
`e5785173` (main after PR 505, "Rule-relaxed fixes batch: 8 issues"; orchestration 1.0.87; `@github/copilot-sdk` 1.0.34
and 2.0.6 side by side). Main at `e72cfe00` (release 0.8.25) changes no file under `packages/sdk/src`.

Every line number is a line of the file **at `9c9f6f01`, counted without its `// TLA+:` comment lines**.
At `e5785173` the files had no such lines, so a file that issue 520 did not change has the line numbers of `e5785173`.
Issue 520 changed the code of six files. Their later lines moved down:

| File | Lines of `e5785173` that keep their number | Shift after that |
|---|---|---|
| `session-proxy.ts` | 1 to 987 | 12 lines from 988 (the new message helper); 39 lines from 3159 (the first-turn discard); 53 lines from 3207 (after the recovery block) |
| `session-manager.ts` | 1 to 2765 | 8 lines from 2767; 12 lines from 4421 |
| `session-lifecycle.ts` | 1 to 58 | 1 line from 59; 7 lines from 151; 12 lines from 198; 13 lines from 203; 14 lines from 241; 15 lines from 304; 59 lines from 374 (the first-turn discard); 60 lines from 383 |
| `blob-store.ts` | 1 to 50 | 2 lines from 51; 38 lines from 766 (`discardSnapshot`) |
| `session-store.ts` | 1 to 25 | 2 lines from 26; 18 lines from 1027 (`discardSnapshot`) |
| `snapshot-protocol.ts` | 1 to 103 | 14 lines from 104; 21 lines from 144 |

## After the merge with PR 526 (batch 3)

The branch of issue 520 now follows PR 526, which merges eight other fixes. The rows below still describe `9c9f6f01`,
and their line numbers are the lines of that commit. On the merged code the lines moved.
`check-annotations.py` without `--lines` is the check there: the same files and the same actions.

| What the merge changed under this model | Where | In the model |
|---|---|---|
| A session folder that is discarded leaves its name by one rename and is deleted there (issue 317) | Every `rmSync` of a session folder that a row names is `removeLocalSessionDir` now (`session-store.ts` `discardLocalDir`). That includes `removeFolderOfEarlierUse`, the folder removal before the first-turn discard. | No change: the folder becomes `NoDir` in one step, as the rows say |
| An old-format restore swaps the folder in (issue 317) | `blob-store.ts` and `session-store.ts` `hydrate` | Proposed fix `legacy-swap` |
| An old-format upload is conditional on the head that its probe saw (issue 317) | `blob-store.ts` `uploadLegacyTar`, `session-store.ts` `writeLegacySnapshot` | Proposed fix `cond-upload` |
| The idle cleanup skips a session whose probe failed (issue 317 item 3) | `session-manager.ts` `sweepIdleSessions` | Flag `F317c` |
| A read no longer hides a final error (issue 466) | `client.ts` | Flag `F466` |

The default cases keep these four switches off, as they do on PR 526. Section 12 of the README lists the cases that run issue 520's checks with all four on, and says which switch acts in each.

## How to read it

- **Model** is the action, guard or definition in the model.
- **Code** is the file under `packages/sdk/src/`, the line (as counted above) and what the code does there.
- **Label** is one of three:
  - `Code behavior`: the model step is what the code does.
  - `Model simplification`: the model is coarser than the code; the row says how.
  - `Environment`: the step is a failure or a contract of something outside this repository.
- **Comment** says whether the code line carries the comment
  `// TLA+: docs/formal/session-consistency/TurnConsistency.tla <Action>[, <Action>]`, and with which actions.
  `check-annotations.py` in this folder compares the comments in the code with this column.

## SQL has no comment lines

The SQL of the modelled CMS procedures lives in migration files: `migrations/turn-control-0082.ts`,
`turn-control-0083.ts`, `turn-control-soft-delete-0107.ts` and `turn-control-attempt-fence-0109.ts`. Migration files
must not change after they shipped: `test/local/tool-composition-historical.test.js` pins each one byte for byte
(`test/fixtures/composition-migrations.json`). So the comment sits on the method of `cms.ts` that calls the
procedure, and the row below names the SQL line.

## Mode flags and the code they stand for

| Flag | TRUE is | FALSE is |
|---|---|---|
| `F317a` | `blob-store.ts` 261-266 (`dehydrate`) and 412 (`checkpoint`): a legacy upload stops when its probe fails (PR 505) | before PR 505 the catch logged and the upload went on |
| `F317b` | `blob-store.ts` 634: only 406 `BlobNotFound` means absent (PR 505) | before PR 505 any 406 read as absent |
| `F317c` | issue 317 item 3, branch `waldemort/issue-317-blob-store-a-failed-snapshot-probe-lets`: the sweep skips a session whose probe failed | main: `session-manager.ts` 2982 `.catch(() => null)` |
| `F376` | `session-manager.ts` 2987 and 4791: a folder with a dirty sentinel is never uploaded | before \#376 |
| `F386` | migration 0109 and `session-proxy.ts` 5383: the attempt id fences the turn start and the writeback (PR 505) | migrations 0082 and 0083 only |
| `F329` | `managed-session.ts` 1933, `session-proxy.ts` 6213-6229, `session-lifecycle.ts` 523, `session-manager.ts` 4349 | before \#329: the watchdog error was returned and committed as an ordinary error, and the dead handle was kept |
| `F175` | migration 0107: a delete closes the turn controls (PR 505) | before PR 505 |
| `F520a` | issue 520, `session-proxy.ts` 3227-3256: the lossy replay starts only after `attemptStoreRecovery` returned null (nothing stored); a failed recovery and a failed second open throw | before issue 520 one `try` covered the recovery and the second open, and its `catch` fell to the lossy replay |
| `F520b` | issue 520, `session-manager.ts` 4368 and 4432: an open with turn index 0 calls `_resetSessionState` with `keepStoredSnapshot`, so the reset is local | before issue 520 that reset deleted the stored snapshot (2799) |
| `F466` | issue 466, in progress: the parked orchestration reports `error` after its retries ran out, and a client's read that sees `error` writes nothing | main: `client.ts` 1500-1520 rewrites the row to `idle` or `running` |
| `OldB` | the workers that run a build without the 0109 client (they send no attempt id) | |

## The table

| Model | Code | Label | Comment |
|---|---|---|---|
| `Take`: the attempt's key `<<t, g>>`; `FailedAttempt(returned)`: `oG` grows only after a returned result | `orchestration/turn.ts` 567: the retry of an attempt that threw sends that attempt's key again (`reusedTurnKey`, 563-565); every other attempt gets a new GUID | Code behavior | yes: `Take`, `FailedAttempt` |
| `Take` guards `oT <= MaxTurn`, `hold = 0`; `Ack` | `orchestration/turn.ts` 619: the orchestration schedules one `runTurn` activity per attempt and waits for its result; duroxide gives the item to one worker under a lock | Code behavior | yes: `Take`, `Ack` |
| `Thrown`: with the lock, `FailedAttempt(FALSE)` (the same key and index); the thrown branch of `RunDead` keeps both too, until the lossy handoff | `orchestration/turn.ts` 663: the catch of a thrown activity keeps the attempt's key for the retry and counts the attempt (`state.retryCount++`, 683); 698-703 choose the connection-closed retry or the generic retry by the error's wording | Code behavior | yes: `Thrown`, `RunDead` |
| `FailedAttempt`: `oTry + 1 >= MaxTry` gives up: `TurnOver("gaveup", "error", returned)`; `OrchCms` with `oPend = "error"` closes an open Stop as `stopped`; a failed write sets `oDead` | `orchestration/turn.ts` 330: `handleGenericRetry` 324: after `MAX_RETRIES` (3, `orchestration/state.ts` 580) it writes `error` with `closeControls` (342-348) and the turn is over; else it releases affinity and retries (358-372). Nothing catches the write at 342: when its activity fails, the orchestration fails (finding F12). After thrown attempts only, the iteration did not grow: the next prompt gets the same turn index (finding F14) | Code behavior | yes: `FailedAttempt`, `TurnOver`, `OrchCms` |
| `Ack`, `res = "ok"`: `TurnOver("pub" or "unpub", "none", TRUE)` | `orchestration/turn.ts` 1369: `handleTurnResult` 1316: a completed result ends the turn; the orchestration writes no CMS state for it | Code behavior | yes: `Ack` |
| `Ack`, `res = "cancelled"`: reachable only for an attempt without the lock, so the orchestration never hears it | `orchestration/turn.ts` 1613: `case "cancelled": return` does not retry: the code relies on a cancelled result never being acknowledged (the same assumption as `TurnCut.tla`) | Code behavior | yes: `Ack` |
| `Ack`, `res = "stopped"`: `TurnOver("stopped", "idle", TRUE)` | `orchestration/turn.ts` 1617: a stopped result ends the turn | Code behavior | yes: `Ack` |
| `OrchCms` with `oPend = "idle"` | `orchestration/turn.ts` 1631: after a stopped turn the orchestration writes `idle` | Code behavior | yes: `OrchCms` |
| `Ack`, `res = "err"`: `FailedAttempt(TRUE)` (a new key, the index grows); `res = "loss"` or `"errc"`: a new key, the index grows, the count grows and wraps | `orchestration/turn.ts` 1681: a returned error counts one attempt; 1695-1700 choose the connection-closed retry or the generic retry | Code behavior | yes: `Ack`, `FailedAttempt` |
| `Ack`, `res = "loss"`: `oTry' = IF oTry + 1 > MaxTry THEN 0 ELSE oTry + 1`, never a give-up (witness `W_NoHandoff`) | `orchestration/turn.ts` 134: `handleConnectionClosedRetry` 128: up to 3 retries, then the lossy handoff (165-200) retries with the count reset to 0; with a store it never gives up | Code behavior | yes: `Ack` |
| the lossy handoff in `Ack` (returned losses) and in `RunDead` (thrown losses): `oTry' = 0`, and after thrown losses `oG' = oG + 1` (the kept key is dropped); mark `handoff` | `orchestration/turn.ts` 195: `ownedRetryOverrides(..., true)` (196; `orchestration/state.ts` 363-369): a `fresh` retry has count 0 and no thrown key, so the next attempt gets a new key | Code behavior | yes: `Ack`, `RunDead` |
| `Ack`: `oIx' = oIx + 1` after every result that the orchestration hears (`TurnOver(_, _, TRUE)`, `FailedAttempt(TRUE)`); `Thrown` keeps `oIx` | `orchestration/turn.ts` 785: the iteration grows after every returned result, a returned error included, before the result is handled. A result that a Workflow gate refused does not grow it (gates are not modelled). A thrown activity leaves through the catch at 660 and does not reach this line. The next dispatch sends the iteration as `turnIndex` | Code behavior | yes: `Ack` |
| `Ack`, `res = "fatal"`: `oPend' = "failed"`. `OrchCms` then writes `failed` and sets `oDead` with the mark `fatal`; a failed write sets `oDead` with the mark `orchWriteFailed` | `orchestration/turn.ts` 1662: a result with the missing-state prefix is fatal: the orchestration writes `failed` (a critical write of an activity) and throws (1663). The catch path does the same for a thrown error with that prefix (665-673) | Code behavior | yes: `Ack`, `OrchCms` |
| `Take` guards `at[w].pc = "idle"`, `sw[w] = "idle"`: one attempt or sweep per worker at a time | `session-manager.ts` 2895: the per-session lock of one worker process; `session-proxy.ts` 2540 runs the whole attempt under it; the sweep takes the same lock (`session-manager.ts` 2935) | Code behavior | yes: `Take` |
| `Probe`, `Decide` | `session-lifecycle.ts` 289: the preamble; called at `session-proxy.ts` 2601 | Code behavior | yes: `Probe` |
| `Decide`: `trusted == dd.ex /\ ~dd.sn` | `session-lifecycle.ts` 312: a folder with a turn sentinel is never trusted (the epoch is not modelled) | Code behavior | yes: `Probe` |
| `Probe`: the answer is the head; or the call fails (`Thrown`); or (before F317b) a failed probe reads as absent; or a stale head | `session-lifecycle.ts` 317: one probe; a failure throws out of the activity | Code behavior | yes: `Probe` |
| `Decide`: `p.key = KeyOf(a)` goes to `"rec"` | `session-lifecycle.ts` 330: the store bears this turn's key: already-committed recovery | Code behavior | yes: `Probe` |
| `Decide`: `p.k = "none"`: `warm` when trusted. Else the folder is removed and the warm handle dropped. `fr` records how the turn will start: `mlossy` (a marker with a saved version), `first`, or on a later turn `design` or `lossy` | `session-lifecycle.ts` 335: nothing stored: a trusted folder is used as it is; else `dropWarmSession` and `rmSync` (354) and a fresh start | Code behavior | yes: `Probe` |
| `Decide`: `markerLossy == dd.mk /\ dd.mv > 0` is `fr = "mlossy"`. `localProof`: no such marker, and the folder's sentinel is another turn's (`dd.sk # KeyOf(a)`) on a fresh chain (`dd.sf`): `fr = "design"`. Else the attempt goes to `"proof"` | `session-lifecycle.ts` 350: 349: a marker with a saved version means that saved turns were lost. 350-352: the sentinel is proof that nothing was saved when it is marked `freshChain`, names another turn key, and the marker has no saved version. The current orchestration sends no expected version | Code behavior | yes: `Probe` |
| `ProofRead`: with `RecProof(a)` the turn is `design`; without it, or when the read fails (`BCms`), it is `lossy` | `session-proxy.ts` 2640: 2638-2644: a fresh, not lossy preamble with no local proof reads the preceding turn's record. `unsavedFreshPredecessorRecorded` 1076: a failed read returns false (1088) | Code behavior | yes: `ProofRead` |
| `RecProof(a)`: the latest record of another key than this turn's (`rec`, else `recp`) has `q` and the turn index just before this one | `session-proxy.ts` 1076: 1093-1100: the latest `session.snapshot_unpublished` record that is not cancelled and not of this turn key. 1102-1109: its reason is a lost runtime or a Stop, with `freshChain`, base version 0, and the preceding turn index | Code behavior | yes: `ProofRead` |
| `Decide`: `p.k = "legacy"`: `warm` when trusted, else `"hyd"` | `session-lifecycle.ts` 360: a legacy head with a trusted folder runs warm. Its base is the marker's version when a marker exists, else 0 | Code behavior | yes: `Probe` |
| `Decide`: `same == dd.mk /\ dd.mv = p.v /\ dd.mc = p.c` (in the model a marker always has a content hash) | `session-lifecycle.ts` 379: warm only when the marker's version and content hash equal the probe's. When either side has no hash, equal versions are enough | Code behavior | yes: `Probe` |
| `Decide`, `OTHER`: `"hyd"` | `session-lifecycle.ts` 388: every other case restores from the store | Code behavior | yes: `Probe` |
| the read of `head` in `Probe`, `Cas`, `Sweep` and `SweepProbe` | `blob-store.ts` 628: one HEAD request on the session's blob | Code behavior | yes: `Probe`, `Cas`, `Sweep`, `SweepProbe` |
| `F317b`: only then a failed probe is not read as absent (`~F317b` disjuncts) | `blob-store.ts` 634: #317 item 2: only 406 `BlobNotFound` means absent (`isBlobNotFound` 1288); every other failure throws | Code behavior | yes: `Probe`, `Sweep`, `SweepProbe` |
| `Probe`, `Sweep`: the probe | `blob-store.ts` 639: the public probe | Code behavior | yes: `Probe`, `Sweep` |
| not modelled: `Probe` and `Sweep` follow the blob store's contract | `session-store.ts` 722: the filesystem store's probe reads the meta file and then tests the archive's path, with no lock (696-706). Between two processes it can answer "absent" while a head exists. This row is explanatory | Model simplification | yes: `Probe`, `Sweep` |
| `Hyd` | `session-lifecycle.ts` 247: drop the warm handle (252), download and replace the folder (253), write the marker (255), clear the sentinel (256); it does not compare the restored turn key with this turn's key (finding F1) | Code behavior | yes: `Hyd` |
| `Rec`: restores; this key at the head ends the turn with the saved result (`"tend"`); else the turn runs on what was restored | `session-lifecycle.ts` 211: drop, restore, marker, clear (213-217); the commit file's key decides (219-244); a saved cancelled result of an older build is not modelled | Code behavior | yes: `Rec` |
| `Dropped(w)` | `session-manager.ts` 4611: the warm handle is destroyed before the folder is replaced | Code behavior | yes: `Hyd`, `Rec`, `Adopt` |
| `Restored`: the folder becomes the head's content; a failed download is `Thrown`; an absent blob fails too | `blob-store.ts` 806: download (815), extract, replace the folder by a rename (830) | Code behavior | yes: `Hyd`, `Rec`, `Adopt` |
| `RestoreCrash` at `"hyd"`, `"rec"`, `"adopt"`, `"recov"`. The process dies after the rename and before the marker write: a clean folder with no marker. Or it dies between removing the old folder and the rename: no folder | `blob-store.ts` 830: the marker is written by the caller after `hydrateSnapshot` returns (`session-lifecycle.ts` 216, 255, 450) | Code behavior | yes: `RestoreCrash` |
| `Open`, no folder and a stored head: the folder becomes `HC(head)` with no marker; `RestoreCrash` at `"open"`: the whole content, or a part of it (`Junk`), with no marker and no sentinel | `blob-store.ts` 355: `hydrate` 339 is the legacy restore that `getOrCreate` calls (`session-manager.ts` 4465). It removes the folder and extracts the archive in place (366). It has no swap, no lock and no marker | Code behavior | yes: `Open`, `RestoreCrash` |
| `Restored` on the filesystem store | `session-store.ts` 822: extract and rename (865). This row is explanatory: the checked contract is the blob store's | Model simplification | yes: `Hyd`, `Rec`, `Adopt` |
| `Rec` to `"tend"` with `hc = "y"` (the turn end always runs) | `session-proxy.ts` 2603: the saved result is returned through `finishTurnControl(..., { alwaysEnd: true })` (2624); no model run, no writeback | Code behavior | yes: `Rec`, `TEnd` |
| `Open`, `OpenFail` | `session-proxy.ts` 3199: the warm session is reused, resumed or created | Code behavior | yes: `Open`, `OpenFail` |
| `Open`: `reuse` is false for a dead handle when `F329`; with a handle to reuse the SDK is not asked to resume, so no refusal is possible | `session-manager.ts` 4349: #329: a handle whose runtime exited is dropped and the session resumes from the folder | Code behavior | yes: `Open` |
| `Open`, `FirstTurn(a)`: a warm handle is discarded | `session-manager.ts` 4363: turn 0 resets a warm session (`_resetSessionState`) | Code behavior | yes: `Open` |
| `Open`, `OpenFail` with `FirstTurn(a)`, `Lossy` and `LossyFail`: the reset. With `F520b` it deletes nothing in the store: `LossyReset(w)` is false, and `deletes` is only the discard of the rows below. Without that discard the head is unchanged (marks `resetKept`, `lossyKept`) | `session-manager.ts` 4422: turn index 0 with a local folder or a stored snapshot (`exists`, 4406) resets the worker's state only: `_resetSessionState` with `keepStoredSnapshot` (4432; 4368 for a warm session). The lossy replay calls `getOrCreate` with `turnIndex: 0` and takes this branch | Code behavior | yes: `Open`, `OpenFail`, `Lossy`, `LossyFail` |
| `fs`, `Found(a, h)`: the stored snapshot that a first turn's preamble found: the probe's answer when the turn runs warm, else what it restored | `session-lifecycle.ts` 318: `ctx.foundSnapshot` is the probe's version and key (absent when nothing is stored); a restore replaces it with what it downloaded (254, and 215 for this turn's own commit). The code records it for every attempt and reads it only at a first turn | Model simplification | no |
| `Open`, `OpenFail` with `Discards(w)`; `DiscardFail`. `Wants(w)`: a first turn whose preamble found a snapshot. `Current(w)`: `~del /\ cms.hi <= a.ix`. `DiscardFail`: the read of the row fails (`BCms`), or the delete fails (`BStore`); the folder becomes `NoDir`, the warm handle is dropped, and the attempt is `Thrown` | `session-proxy.ts` 3195: the first-turn discard, before the first `getOrCreate` (3199). It runs when the preamble found a snapshot and the turn index is 0 (3179). It first removes the folder and drops the warm handle (`removeFolderOfEarlierUse`, 3182), as the open would. It reads the row with the critical retries (3183-3189): a turn high mark above 0 (3190), a deleted row or no row (3191) skip the discard. An error of the read or of the discard leaves the activity. The lossy replay (3267) is a later block and never passes this code. The code reads the row before the key check of `discardSnapshotOfEarlierUse`; a found snapshot under this turn's own key reaches this block only after an unreadable commit file, which the model has under fault `no-adopt` only. The model takes the read of the row and the delete as one step: the mark only grows and the delete is conditional, so the outcomes are those of that step at the moment of the read | Model simplification | yes: `Open`, `OpenFail`, `DiscardFail` |
| `Wants(w)`: `at[w].fs.key # KeyOf(at[w])`; `Discards(w)`: `Snap(head) = at[w].fs` | `session-lifecycle.ts` 409: `discardSnapshotOfEarlierUse`: nothing found, or a store without the method, returns false (411); a snapshot under this turn's key is never discarded (412); else one conditional delete of exactly the found version and key (413). `removeFolderOfEarlierUse` is at 430 | Code behavior | yes: `Open`, `OpenFail`, `DiscardFail` |
| `Discards(w)`: `SetHead(Gone(a))` only while `Snap(head) = at[w].fs`, as one step | `blob-store.ts` 770: `discardSnapshot`: a HEAD (771), the compare with the expected version and key (`isSameStoredSnapshot`, `snapshot-protocol.ts` 113), then a delete with `If-Match` on that HEAD's ETag (777). A 412 or a missing blob returns false (779); any other failure throws. The meta blob is deleted best effort (791) | Code behavior | yes: `Open`, `OpenFail` |
| `Discards(w)` on the filesystem store | `session-store.ts` 1031: under the commit lock (1033): probe, compare (1035), remove the files. Explanatory | Model simplification | yes: `Open`, `OpenFail` |
| not modelled: a store without `discardSnapshot` | `snapshot-protocol.ts` 164: the method is optional on the store contract; both stores of this repository have it. Without it nothing is discarded | Model simplification | no |
| `SetHead(Gone(a))` under `~F520b` (the code before issue 520): an unconditional delete (findings F2 and F11); with `BStore` the delete fails and the head stays, in `Open`, `OpenFail`, `Lossy` and `LossyFail` | `session-manager.ts` 2799: `_resetSessionState` 2774 deletes the stored snapshot only without `keepStoredSnapshot`. That is the explicit reset (`resetSessionState` 5417, called by the corrupted-transcript recovery, `session-proxy.ts` 5943), which is not modelled. Before issue 520 every reset ran this delete, in a `try` whose error is dropped (2798-2800) | Code behavior (of `F520b` FALSE) | no |
| `SetHead(Gone(a))` under `~F520b`, or the delete fails (`BStore`) and the head stays | `blob-store.ts` 540: deletes the tar and meta blobs (547-548), no condition. After issue 520 no modelled step of an attempt calls it | Code behavior (of `F520b` FALSE) | no |
| `SetHead(Gone(a))` under `~F520b`, on the filesystem store | `session-store.ts` 1020: removes the files. Explanatory | Model simplification | no |
| `Open`, `dd.ex`: the handle is reused, or the session resumes with the folder's content (`wm.c = dd.c`) | `session-manager.ts` 4459: resume from the local folder (4461) | Code behavior | yes: `Open` |
| `Open`, `~dd.ex` and a stored head: the legacy hydrate, then the resume; `OpenFail`: the setup fails after it and leaves what was restored with no marker | `session-manager.ts` 4465: no folder but a stored snapshot (`storedExists`): the legacy hydrate restores it, then the session resumes; a failed resume throws and leaves the folder | Code behavior | yes: `Open`, `OpenFail` |
| `OpenFail` (`BRt`): the setup throws after the folder exists and before the sentinel; the folder stays with no sentinel (a first turn: new, empty, no marker) | `session-manager.ts` 4533: every step of `getOrCreate` after the create (4436) or the resume (4461) can throw: the runtime start, or this catalog read. The sentinel is written later, by the caller (`session-proxy.ts` 3329) | Code behavior | yes: `OpenFail` |
| `Sent(dir, a, fresh)` in `Open`, `Recov` and `Lossy`: `sn' = TRUE`, the key `sk` and the fresh-chain mark `sf` (`FreshChain(a)`; never after a lossy replay) | `session-proxy.ts` 3329: the turn sentinel is written after `getOrCreate` and before any CMS write. Its `freshChain` (3334) is true when the preamble was fresh and not lossy and no lossy replay ran | Code behavior | yes: `Open`, `Recov`, `Lossy` |
| `Open`, `a.fr = "design"`: a later turn with proof that the session never saved a turn creates a fresh session and leaves the store alone | `session-proxy.ts` 3170: `emptyByDesign` 3166: the preamble discarded an uncommitted folder and found nothing stored, with proof (2628-2644: the sentinel's fresh-chain mark, or `unsavedFreshPredecessorRecorded` 1076). `_resetSessionStateForEpoch` (`session-manager.ts` 4447) removes local state only | Code behavior | yes: `Open` |
| `Open` to `"recov"`: the SDK refuses the resume (`BRefuse`), or there is no folder and nothing stored | `session-proxy.ts` 3210: `getOrCreate` failed with a missing session state or a lost live session: the activity tries the store before the lossy replay | Code behavior | yes: `Open`, `Recov` |
| `Recov`: the probe or the download fails: with `F520a` the attempt throws (`Thrown`, mark `guardThrew`); before issue 520 it went to `"lossy"`. Nothing stored: `"lossy"`. Else the folder is `Restored` and the session is opened again (3212) | `session-proxy.ts` 3227: `attemptStoreRecovery` is called outside any `try` of the fallback: an error of its probe or download is traced and thrown again (3227-3234), so the activity fails and the orchestration's catch retries the turn under the same key (`orchestration/turn.ts` 663). Only `null` goes on to the lossy replay (3230). The comment at 3186-3196 states the rule | Code behavior | yes: `Recov` |
| `Recov`, the second open. It works, and the turn goes on with the sentinel. Or the SDK refuses again (`BRefuse`). Or the setup fails for another reason (`BRt`). With `F520a` both failures throw (`Thrown`, mark `guardThrew`) and leave the folder `Restored`; before issue 520 both went to `"lossy"` | `session-proxy.ts` 3241: the second `getOrCreate` has its own `try` (3240). Its `catch` (3247) throws a new error with the text of `buildStoredSnapshotResumeFailureMessage` (995). That text says that the snapshot was kept. It never holds the missing-state prefix, and it holds no version number (a text with the word 401 reads as a credential failure, `orchestration/utils.ts` 309), so the orchestration takes its ordinary retry and not the fatal branch (`orchestration/turn.ts` 665-673). The new error keeps the caught one as its `cause` (3255). Three kinds of error pass through as they are (3249-3251): a package-tool binding error and an unavailable bound agent package, which the activity's outer catch returns as a final error, and a session lock timeout. The model's `BRt` failure is the wrapped kind | Code behavior | yes: `Recov` |
| `Lossy`: the session is opened as a first turn. With `F520b` the head is unchanged (mark `lossyKept` when one is stored by then); before issue 520, `SetHead(Gone(a))`, or that delete fails (`BStore`). A new folder with the sentinel (not a fresh chain), an empty memory, `fr' = "replayed"` | `session-proxy.ts` 3300: the lossy replay: `getOrCreate` with `turnIndex: 0` (3301), whose reset keeps the stored snapshot (`session-manager.ts` 4422-4436) | Code behavior | yes: `Lossy` |
| `LossyFail` (`BRt`): the replay's own session creation fails after its reset (which keeps the stored snapshot, `F520b`; before issue 520 it deleted, and that delete could fail too, `BStore`). The folder is gone, or new with no sentinel. The attempt goes to `"failw"` | `session-proxy.ts` 3316: the `catch` of the replay's `getOrCreate` (3309). The reset of `getOrCreate` ran before the failure. A failure after the SDK created the session (`session-manager.ts` 4436) leaves the folder | Code behavior | yes: `LossyFail` |
| `FailWrite`: the row gets state `failed` (no fence; a terminal state closes the controls), or the write fails (`BCms`), applied or not; `res' = "fatal"`. A cancelled attempt writes nothing and returns `cancelled`. With a folder the attempt goes on to `Cas`, else to `"ret"`; `hc = "n"`: no turn end | `session-proxy.ts` 2196: 2200 and 2215: a cancelled attempt returns `cancelled`. 2204-2213: a best-effort `updateSession({ state: "failed" })`. 2216: an error result with the missing-state prefix. It is the turn body's result, so the common end commits it when the folder has `workspace.yaml` (6271-6280). No turn started, so `finishTurnControl` returns at 2440 | Code behavior | yes: `FailWrite` |
| `Recov`: one probe; `exists: false` returns null (nothing stored); else `hydrateSnapshot` and the marker | `session-lifecycle.ts` 444: `attemptStoreRecovery`: a probe or download that throws leaves the function, and its caller lets the error fail the attempt (`session-proxy.ts` 3227-3234) | Code behavior | yes: `Recov` |
| `CmsRun`: `st' = "running"`, or the write fails (`BCms`) and the turn goes on | `session-proxy.ts` 5317: the pre-turn `updateSession state=running`, best effort, with no fence (finding F4d) | Code behavior | yes: `CmsRun` |
| `CmsRun`, `OrchCms`, `ClientWrite`: the row's state; a state other than `running` clears the active turn | `cms.ts` 2196: `cms_update_session` (`migrations/turn-control-0082.ts` 438): 460 clears `active_turn_index` when the state is not `running`; 471 `closeControls` closes every control | Code behavior | yes: `CmsRun`, `OrchCms`, `ClientWrite` |
| `TStart`: critical; a failed call is `Thrown`, applied or not | `session-proxy.ts` 5380: turn start, with retries; a failure fails the activity | Code behavior | yes: `TStart` |
| `TStart`: `Fenced(w) /\ a.cut` returns `"cancelled"` and sends nothing | `session-proxy.ts` 5383: #386: a cancelled attempt sends no turn start (5388 returns `cancelled`) | Code behavior | yes: `TStart` |
| `TStart`: `a.ix < cms.hi` is `Thrown` | `session-proxy.ts` 5391: a newer turn already started: the activity throws | Code behavior | yes: `TStart` |
| `TStart`: `stopNow` ends the turn with no model run and no writeback (`"unp"`, `res = "stopped"`, `hc = "y"`); a cancelled attempt returns `"cancelled"` | `session-proxy.ts` 5407: a Stop that reached the turn before the run (5416, 5418 re-read the cancellation); the body returns `stopped` before the writeback, the commit step leaves it unpublished and records that, and `earlyStop` runs the turn end | Code behavior | yes: `TStart` |
| `TStart`: `newc`: `act`, `hi` and (with 0109) `aid`; `stopNow`: an open Stop of this index, or any `stopped` outcome recorded for it | `cms.ts` 2260: `cms_turn_start` (`migrations/turn-control-attempt-fence-0109.ts` 35): 50 refuses `p_turn < turn_high`; 63 sets the active turn and the attempt id; 69 answers `cms_turn_is_stopped` (`turn-control-0082.ts` 62-69: any `stopped` outcome of that index in this lifetime; finding F14). The row is read without `deleted_at IS NULL` (46), so a deleted row takes the start (finding F13) | Code behavior | yes: `TStart` |
| `RunCut`: a cancelled attempt starts no run or its run is aborted; `res = "cancelled"` | `session-proxy.ts` 5757: a cancelled activity sends nothing (5757-5760); a run in flight is aborted by the cancellation poll (`latchCancelled` 2256) | Code behavior | yes: `RunCut` |
| `RunOk`, `RunErr`, `RunStop`, `RunDead` | `session-proxy.ts` 5819: the model run (5761 `runTurn` on the managed session) | Code behavior | yes: `RunOk`, `RunErr`, `RunStop`, `RunDead` |
| the run's outcomes: completed (`Ran`), a returned error (nothing added), stopped (`Junk`), runtime lost | `managed-session.ts` 1864: the turn run; its content is abstract (`Ran`, `Junk`) | Model simplification | yes: `RunOk`, `RunErr`, `RunStop`, `RunDead` |
| `RunStop`: `stop.s = "open"` for this turn | `managed-session.ts` 1922: the run is aborted on a Stop and returns `stopped` | Code behavior | yes: `RunStop` |
| `RunDead` with `F329`: `res = "loss"`; before it the watchdog error was returned as an ordinary error (`"errc"`) | `managed-session.ts` 1933: #329: a run whose runtime exited settles as a transport loss | Code behavior | yes: `RunDead` |
| `wm[w].st = "dead"` | `managed-session.ts` 2189: the handle reads the runtime watch bound at its creation | Code behavior | yes: `RunDead`, `Open` |
| `RtDie`: `wm.st' = "dead"`; a run in flight may leave `Junk` in the folder | `session-manager.ts` 2407: the runtime child's exit (`copilot-runtime-monitor.ts` 252 `child.once("exit")`, 271 `onUnexpectedExit`) | Code behavior | yes: `RtDie` |
| `RunDead` with `F329`: `wm' = NoWarm` | `session-proxy.ts` 5915: the transport-loss block drops the warm session (`invalidateWarmSession` 5919) | Code behavior | yes: `RunDead` |
| `RunDead`, thrown branch: the handle is dropped, nothing is written back or recorded; with the lock, `oTry` grows, and the key and the index stay until the lossy handoff | `session-proxy.ts` 6229: #329 review: a body that throws after its runtime was lost drops the warm session. It throws the connection-closed wording, so the orchestration takes that retry (`turn.ts` 698) | Code behavior | yes: `RunDead` |
| `wm' = NoWarm` | `session-manager.ts` 5387: destroys the warm handle; the folder stays | Code behavior | yes: `RunDead` |
| `CutBeforeSave`: at `"wb"` a cancelled attempt returns `"cancelled"` and saves nothing | `session-proxy.ts` 6065: T-1: the cancellation is read once more between the run and the writeback | Code behavior | yes: `CutBeforeSave` |
| `Wb`: best effort; a failed write is applied or not and leaves `hc = "u"` | `session-proxy.ts` 6109: the writeback of the turn's row state; a failure does not fail the turn (finding F3) | Code behavior | yes: `Wb` |
| `Wb`: `hc` is `"y"` or `"n"`; `AfterSave(hc)` | `session-proxy.ts` 6150: the writeback answers whether the turn has open controls; `false` skips the turn end | Code behavior | yes: `Wb` |
| `Wb`: `pass`: `cms.hi <= a.ix`, and with `F386` no other attempt of this index named itself | `cms.ts` 3375: `cms_complete_turn_writeback` (`migrations/turn-control-attempt-fence-0109.ts` 82): the guard at 137; a fenced write answers FALSE (207) | Code behavior | yes: `Wb` |
| `Wb`'s `next`: `"cas"` for `ok`, `err` and `errc`; `"unp"` for `stopped` and `loss` | `session-proxy.ts` 6280: the postamble | Code behavior | yes: `Cas`, `Unp` |
| `next` | `session-lifecycle.ts` 463: decides between a commit and an unpublished return | Code behavior | yes: `Cas`, `Unp` |
| `res = "stopped"` is never committed (fault `commit-stopped` removes it) | `session-lifecycle.ts` 479: a stopped turn is returned unpublished; its sentinel stays | Code behavior | yes: `Unp` |
| `res = "loss"` is never committed (`F329`) | `session-lifecycle.ts` 523: #329: a turn that lost its runtime is returned unpublished | Code behavior | yes: `Unp` |
| `Cas` | `session-lifecycle.ts` 541: writes the commit file (547), then the conditional commit with retries (553); the last failure throws (658) | Code behavior | yes: `Cas` |
| `Cas`, `landed`: `"adopt"`; `Adopt` restores the winner's snapshot | `session-lifecycle.ts` 559: restore-not-replay (559-570) | Code behavior | yes: `Adopt` |
| `Cl`: `mk`, `mv`, `mc` | `session-lifecycle.ts` 607: c3: the marker of the new version | Code behavior | yes: `Cl` |
| `Cl`: `sn' = FALSE`, and `sk` and `sf` are cleared | `session-lifecycle.ts` 614: c4: the sentinel is cleared | Code behavior | yes: `Cl` |
| `Cas`, `conflict`: `"unp"`, `pub = FALSE` | `session-lifecycle.ts` 625: a conflict leaves the turn unpublished (store wins) | Code behavior | yes: `Cas` |
| `Cas`: one step for the HEAD and the conditional write | `blob-store.ts` 644: HEAD (672); `landed` (674); `conflict` (686); the write is conditional on that HEAD's etag or on absence (693-699); a 412 or 409 evaluates again (754) | Model simplification | yes: `Cas` |
| `Cas` on the filesystem store | `session-store.ts` 727: under a lock file (756): `landed` (761), the rename of the meta file is the commit point (803). Explanatory | Model simplification | yes: `Cas` |
| `Adopt`: the winner's saved result replaces this attempt's (`res' = head.res`) | `session-proxy.ts` 6377: the activity returns the stored result | Code behavior | yes: `Adopt` |
| `Unp`: `unp' = unp \cup {at[w].id}`. `rec'` is this record: its turn index, its key, and `q` (stopped or lost runtime, `FreshChain(a)`, base 0); `recp'` keeps the latest record of another key. Or the write fails (`BCms`) | `session-proxy.ts` 6296: the `session.snapshot_unpublished` record, best effort (finding F9). It carries `freshChain` (6313), the base version, the turn index and the turn key | Code behavior | yes: `Unp` |
| `AfterSave(hc)`; `TEnd`: `a.cut` is `Thrown` | `session-proxy.ts` 2436: `shouldEnd` (2444); a cancelled activity throws before the turn end (2447) | Code behavior | yes: `TEnd` |
| `TEnd`: a failed call is `Thrown`, applied or not | `session-proxy.ts` 2404: three tries, then the activity fails | Code behavior | yes: `TEnd` |
| `TEnd`: `stop2`, `cms2`, `res2`; no attempt fence (finding F4b) | `cms.ts` 2295: `cms_turn_end` (`migrations/turn-control-0083.ts` 196): each open control gets its outcome; 241 clears the active turn when it is this turn | Code behavior | yes: `TEnd` |
| `OrchCms`: the write lands, or (`BCms`) it fails, applied or not, and `oDead' = TRUE` | `session-proxy.ts` 7755: the orchestration's state write. It uses `cmsRetryCritical` (7766) and throws when its retries run out; the orchestration yields it with no `try` (`turn.ts` 342, 1631) | Code behavior | yes: `OrchCms` |
| `StopAdd`: accepted only when `cms.act # 0 /\ cms.hi = cms.act`; `stop.p` is the latest prompt that was dispatched then | `cms.ts` 2242: `cms_turn_control_add` (`migrations/turn-control-0083.ts` 101): 171 answers `no_turn` when no turn is active | Code behavior | yes: `StopAdd` |
| `Wb`, `errText`: a failed attempt's writeback also writes its own error text. Over the `error` of a newer writer the state stays and the text changes (mark `staleErrorText`, finding F4e) | `migrations/turn-control-attempt-fence-0109.ts` 129: the writeback sets `last_error` from its own result whenever its fence passes. The give-up's text is `Failed after N attempts` (`orchestration/turn.ts` 342-345) | Code behavior | no |
| `Delete`: `del' = TRUE`, `hold' = 0`, `oPend' = "none"` in one step | `client.ts` 737: two calls: the row's soft delete (737), then the orchestration's cancellation (768) in a `try` that drops its error. An attempt that runs goes on until it reads the cancellation; one more result can be recorded between the two calls | Model simplification | yes: `Delete` |
| `Delete` with `F175`: the open control is closed and the active turn cleared | `cms.ts` 2366: `cms_soft_delete_session` (`migrations/turn-control-soft-delete-0107.ts` 26): 44 closes the controls | Code behavior | yes: `Delete` |
| `ClientReadStatus`: the row that was read said `error` or `failed`, and the orchestration is running. The client decides its repair (`cr.to`) from the status it sees now | `client.ts` 1506: `_getSessionInfo` compares the row it read earlier (1414) with the status it read after it (1423). An `error` row beside a running orchestration is rewritten to the published status, or to `running` when that status is an error too (1508-1513). #466 changes the second case to no write | Code behavior | yes: `ClientReadStatus` |
| `ClientReadRow` (`BRead`): the row's state and version are read first (`cr.ph = "row"`, `cr.rv`) | `client.ts` 1414: the first of two reads; the orchestration can move before the second | Code behavior | yes: `ClientReadRow` |
| `ClientReadStatus`: `seen` is what the orchestration publishes at that later moment. It is `running` while an attempt is dispatched or redelivered. It is `error` in a retry's wait and, with #466, after a give-up. It is `idle` when parked | `client.ts` 1423: the second read. The status comes from `publishStatus` in `orchestration/turn.ts` (537 running, 137 and 337 error) and from the park in `orchestration/queue.ts` (991-997) | Code behavior | yes: `ClientReadStatus` |
| `ClientWrite`: the state `cr.to`, with no condition; `idle` clears the active turn (findings F10, F10b, F10c) | `client.ts` 1514: the repair is a plain `updateSession` sent after the two reads; its error is dropped (1520) | Code behavior | yes: `ClientWrite` |
| `ObserveCut`: `cut' = TRUE`, at any point after the lock is lost, or never | `session-proxy.ts` 2278: reads `activityCtx.isCancelled()` and latches it (`latchCancelled` 2256); duroxide sets it at a later lock renewal | Code behavior | yes: `ObserveCut` |
| `Sweep` (`BSweep`) | `worker.ts` 1366: the idle eviction timer | Code behavior | yes: `Sweep` |
| a drain is: no new `Take`, a `Sweep`, then a `Crash` (with `DiskLoss`) | `worker.ts` 1488: the shutdown's sweep (1579) and exit; the order of its steps and its deadline are in `WorkerShutdown.tla` | Model simplification | yes: `Sweep`, `Crash` |
| `Sweep`: guard `tch[w]`; `wm' = NoWarm` | `session-manager.ts` 2918: candidates are the sessions this process holds or touched (2926) | Code behavior | yes: `Sweep` |
| `Sweep` guard `at[w].pc = "idle"` | `session-manager.ts` 2935: a session in a turn is skipped | Code behavior | yes: `Sweep` |
| `Sweep`: `dd.mk` is `gone` | `session-manager.ts` 2971: a folder with a marker is deleted locally | Code behavior | yes: `Sweep` |
| `Sweep`: the probe; a failed probe goes on as "not versioned" (`~F317c`) | `session-manager.ts` 2981: #317 item 3 (open on main): `.catch(() => null)` (2982) swallows the failure | Code behavior | yes: `Sweep` |
| `Sweep`: `head.k = "ver"` is `gone` | `session-manager.ts` 2984: a versioned head: the unmarked folder is deleted | Code behavior | yes: `Sweep` |
| `Sweep`, `legacy`: `dd.sn /\ F376` is `gone` | `session-manager.ts` 2987: #376: a folder with a dirty sentinel is deleted, never uploaded (`_legacyPublishBlocker` 4791) | Code behavior | yes: `Sweep` |
| `Sweep`: `sw' = "lp"` (`"lpx"` when the sweep's probe failed over a versioned head: a history mark for issue 317 as filed) | `session-manager.ts` 2996: the legacy dehydrate of a clean unmarked folder | Code behavior | yes: `Sweep`, `SweepProbe`, `SweepUpload` |
| `SweepProbe`, `SweepUpload`: one probe and one upload stand for the checkpoint (4825) and the dehydrate (4977) | `session-manager.ts` 4796: two store calls, each with its own probe; `SnapshotStore.tla` of issue 317 has both | Model simplification | yes: `SweepProbe`, `SweepUpload` |
| `SweepProbe`, `SweepUpload` | `blob-store.ts` 239: the legacy upload | Code behavior | yes: `SweepProbe`, `SweepUpload` |
| `SweepProbe`: `head.k = "ver"` releases the folder only (fault `no-store-fence` removes it) | `blob-store.ts` 252: the store's fence against a versioned head (253-260) | Code behavior | yes: `SweepProbe` |
| `SweepProbe` with `F317a`: a failed probe stops the upload (`sw' = "idle"`) | `blob-store.ts` 266: #317 item 1 | Code behavior | yes: `SweepProbe` |
| `SweepUpload`: an unconditional write of a legacy head (finding F5); with `BLost` the write lands and the folder stays; `sw = "upn"` and `"upl"` exist only with the proposed fix `cond-upload` | `blob-store.ts` 303: the PUT has no condition | Code behavior | yes: `SweepUpload` |
| `SweepProbe`, `SweepUpload` | `blob-store.ts` 389: the same probe (401), stop (414) and upload (434) as `dehydrate` | Code behavior | yes: `SweepProbe`, `SweepUpload` |
| `SweepProbe`, `SweepUpload` on the filesystem store | `session-store.ts` 898: `hasVersionedSnapshot` (900) is the fence. The archive is renamed at 936; the rename of the meta file at 939 is what replaces the head. Explanatory | Model simplification | yes: `SweepProbe`, `SweepUpload` |
| `LockLoss`: `hold' = 0` while the attempt goes on | duroxide: an activity lock that is not renewed in time lapses and the item is delivered again (provider contract; not in this repository) | Environment | no |
| `Ack`: only the attempt with `at[w].id = hold` is heard | duroxide: the acknowledgement of a work item checks the lock token; a stale one fails (provider contract) | Environment | no |
| `Crash`, `RestoreCrash`: a worker process dies between two steps; `DiskLoss`: its folder is gone | a pod is killed; the session folder is on an `emptyDir` volume | Environment | no |
| `Probe`, stale answer (`BStale`): the head before the last write | a store with weak read consistency; Azure Blob Storage reads are strongly consistent, so this is a rule to evaluate, not a code path | Environment | no |
| `Cas`, lost reply (`BLost`): the write lands and the caller sees a failure | a network failure after the store applied the write | Environment | no |
| `BCms` disjuncts: the call fails after its retries, applied or not | `cms-retry.ts`: `cmsRetryBestEffort` and `cmsRetryCritical` | Environment | no |
| `Fault` values | each removes one protection, to show that its promise can fail; none is a code path | Model simplification | no |
| `Fix` values | proposed fixes that are NOT in the code; each closes one finding | Model simplification | no |
| `Quiescent`, `Done` | the end of the modelled behavior | Model simplification | no |
| `Open`, `Recov`: the SDK refuses the resume (`BRefuse`) | the Copilot SDK answers `Session not found` for a folder that it cannot resume; `managed-session` and the SDK decide, not this repository's code | Environment | no |
| `Contents`, `Ran`, `Junk`, `Base` | the conversation is reduced to three facts. How many completed runs of each turn does it hold? Does it hold part of a run that no result accounts for? Does it hold what was saved before the first modelled prompt? | Model simplification | no |
| `oDead` | the orchestration failed; a client's read then shows the session as failed from the orchestration's status and repairs the row (`client.ts` 1481), which is not modelled | Model simplification | no |
| `ClientReadRow` (`BRead`) | a client calls `getSession` at any time | Environment | no |
| `head.w`, `cms.wa`, `cms.ws`, `cms.rv`, `Wid`, `Mark`, `Gone`, `Rv`, `stop.p`, `gh` | history variables for the checks. They hold who last wrote the head and the row, the row's version, and the latest prompt that was dispatched when a Stop was sent. `gh` holds marks of events (`GhostFlags`). No code reads them | Model simplification | no |
| `Path_...` checks and `Prop_Path_NoFatalOverSnapshot` | promise checks narrowed to one path, so that a counterexample takes the path that its finding names; none is a code path | Model simplification | no |
| `ClientReadStatus`: `seen` | the published status is derived from the orchestration's variables. Between two attempts of a prompt that failed before, both `error` and `running` are allowed; the code publishes one of them | Model simplification | no |

## Two Copilot SDK versions side by side (PR 455)

PR 455 lets one worker run sessions on `@github/copilot-sdk` 1.0.34 and on 2.0.6, chosen per session
(`session-manager.ts` `resolveSdkVersionForActivity` 2038). While a session keeps one SDK version and one model, it
changes no step of this model:

- Both versions keep the session's files in the same session folder (`COPILOT_HOME`, `session-manager.ts`
  2290-2300), so `d` is one folder whatever the version.
- The runtime child of either version is watched by the same monitor (`runtimeMonitor`, `session-manager.ts` 1293),
  so `RtDie`, `RunDead` and the dead-handle drop in `Open` are the same.
- A change of the version changes the session's client key. The warm handle is then destroyed and the session
  resumes from the folder (the comment at `session-manager.ts` 2296-2300). In the model that is `Open` on a folder:
  the memory equals the folder (`Inv_MemoryIsDir`).
- The resume call differs only in its configuration (`_resumeCopilotSession` 2466).

| Case | In the model |
|---|---|
| One runtime child per SDK version on a worker | Not modelled: for one session only one child is in use at a time. |
| The session is bound to another version or model between two turns | Not a step. It drops a live warm handle, and the resume that follows can be refused (`BRefuse`). Before issue 520 that was the way into finding F11; now the guard fails the attempt and keeps the stored snapshot. The README lists it as a limit. |

## What changed in the code after the model was first drafted

The model was drafted on `bb54dcfc` and re-bound to `e5785173` on 2026-12-12 after PR 455 and PR 505 merged. The
re-bind changed the defaults of four mode flags (`F317a`, `F317b`, `F386`, `F175` are TRUE on main now) and the
migration numbers (the attempt fence is 0109, the soft delete 0107). Every line above was read again at `e5785173`.

Issue 520 (2026-12-12 and 2026-12-13 PST) changed the code that `Open`, `OpenFail`, `Recov`, `Lossy` and `LossyFail`
stand for, and added the code of `DiscardFail`. The model was re-bound to that change, `9c9f6f01`. The two proposed fixes
`lossy-guard` and `first-reset` became the mode flags `F520a` and `F520b`, TRUE on the bound code. The rows of those
six actions were written again from the new code. Every other row is the row of `e5785173`: its code did not change,
and its line numbers were moved by the shifts in the table at the top. One comment left the code: the unconditional
delete of `_resetSessionState` (`session-manager.ts` 2799) is no modelled step of an attempt any more. The comments of
the two stores moved from `delete` (`blob-store.ts` 540, `session-store.ts` 1020) to `discardSnapshot`.
