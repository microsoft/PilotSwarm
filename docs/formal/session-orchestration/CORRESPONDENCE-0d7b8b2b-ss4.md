# SnapshotStore (ss4) correspondence to 0d7b8b2b

Issue #520 (PR 525): the conditional delete of a stored snapshot, `discardSnapshot`, and the first turn that uses it.
Code at `0d7b8b2b` (branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay`, which includes main at `6f89252e`).

This file binds the steps that batch ss4 added to `SnapshotStore.tla`. `CORRESPONDENCE-c7a887ef-ss3.md` stays the
binding of every other step of the model. Its rows name the same functions; its line numbers are those of `c7a887ef`.

| Mode | Code |
|---|---|
| `"fix"` and the modes before it | As in `CORRESPONDENCE-c7a887ef-ss3.md`. The first turn of a session is not a step of its own there. |
| `"pr525"` | `bcca8481`: PR 525 as published. The first turn discards the snapshot of an earlier use. |
| `"d520"` | `0d7b8b2b`: plus the fix that this model's first run gave (`UnlinkThrows`: the filesystem discard throws on an unlink error). |

| Constant | Meaning |
|---|---|
| `Store = "blob"` | `SessionBlobStore` (`blob-store.ts`). Each store call is a network call with three outcomes. |
| `Store = "fs"` | `FilesystemSessionStore` (`session-store.ts`). A commit, a legacy write and a discard each check and write under the CAS lock. Modes `"pr525"` and `"d520"` only. |
| `Proposed` | One fix that is not in the code: `"found-etag"`, `"fs-legacy-bound"`, `"first-base-0"` or `"commit-no-head"`. |

New definitions of this batch: `FtTake`, `FtProbe`, `FtRow`, `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFs`, `FtEnter`, `FtEnd`, `FtCrash`, `FtKeyChange`, `SameAsFound`, `UnlinkThrows`, `NoHead`, `InGap`.

`check-annotations.py` in this folder compares the last column with the `// TLA+:` comments in the code.
A row's line is the code line that its comment sits above.

| Model | Code (`packages/sdk/src/`) | Label | Comment |
|---|---|---|---|
| `Earlier`, `Init` in modes `"pr525"` and `"d520"`: the initial head and the initial local folder are what an earlier use of the session id left. They are not saved turns of this session | A restarted system session keeps its id, and a client can reuse one. Session delete and restart do not delete the stored snapshot | Environment | no |
| `FtTake(w)`: an attempt takes the first prompt under the orchestration's lock | `session-proxy.ts` 2675: the `runTurn` activity with `input.turnIndex === 0`, before its preamble | Model simplification (the lock is the Duroxide activity lock, as in `StartTurn`) | no |
| `FtProbe(w)`: the preamble of a first turn. It records what it found stored: nothing, or the version and turn key that its probe or its restore reported | `session-lifecycle.ts` 325: `runTurnPreamble` 293-405 sets `ctx.foundSnapshot` from the probe; `resolveFromStore` 257 and `recoverAlreadyCommitted` 217 set it from the restore; `storedRef` 207-209 | Code behavior. The probe, the decision and the restore are one step, as in `StartTurn` | yes: `FtProbe` |
| `FtProbe(w)`, the head bears this turn's key: restore that save, run no body, discard nothing | `session-lifecycle.ts` `runTurnPreamble` 338-340, `recoverAlreadyCommitted` 211-247; `session-proxy.ts` 2678-2702 returns the saved result | Code behavior | no |
| `FtRow(w)`: the attempt found a stored snapshot. It removes the local folder, then reads the session's row. A later turn has started: no discard. A failed read fails the attempt | `session-proxy.ts` 3257: the block 3257-3277; folder 3260; row read 3261-3267 (`cmsRetryCritical` throws after its retries); `laterTurnStarted` 3268 | Code behavior. A deleted row (3269) also skips the discard: not modelled | yes: `FtRow` |
| `FtRow(w)`, the folder removal | `session-lifecycle.ts` 452: `removeFolderOfEarlierUse` 452-455 (`removeLocalSessionDir`: one rename, then the delete) | Code behavior | yes: `FtRow` |
| `FtDiscardHead(w)`, `FtDiscardDelete(w)`, `FtDiscardFs(w)`: the call of the store's conditional delete | `session-lifecycle.ts` 427: `discardSnapshotOfEarlierUse` 427-438 (store call 431) | Code behavior. Line 430 refuses a snapshot under the turn's own key before any store call: not modelled (see "Not modelled") | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFs` |
| The same, at its call site | `session-proxy.ts` 3275: `await discardSnapshotOfEarlierUse(lifecycle)` | Code behavior. A thrown error fails the attempt (`FtEnd`) | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFs` |
| Blob store, the two steps of the discard | `blob-store.ts` 850: `discardSnapshot` 850-886 | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete` |
| `FtDiscardHead(w)` with `SameAsFound(w)`: the discard's own HEAD and the compare. A failed HEAD throws. Another snapshot, or none, deletes nothing | `blob-store.ts` 852: `headSnapshot` 852; compare and "no ETag" 854 | Code behavior | yes: `FtDiscardHead`, `SameAsFound` |
| `SameAsFound(w)`: the same version and the same turn key. An old-format snapshot is version 0 with no key | `snapshot-protocol.ts` 114: `isSameStoredSnapshot` 114-116 | Code behavior | yes: `SameAsFound` |
| `FtDiscardDelete(w)`, blob: the DELETE with `If-Match` on the ETag of that HEAD. 412 or 404 `BlobNotFound` returns false. Any other error throws | `blob-store.ts` 859: `blob.delete` 859; refused 861-867; rethrown 868 | Code behavior | yes: `FtDiscardDelete` |
| `FtDiscardDelete(w)`, the reply is lost: the storage client sends the DELETE again with the same condition (`ft_delete_retry`), or the caller never learns it | The retry policy of the Azure storage client. A repeated DELETE finds no blob: 404, so the discard returns false | Environment | no |
| The blob store's `meta.json` mirror and size cache | `blob-store.ts` 870-880 | Not modelled (informational, best effort) | no |
| Filesystem store: `FtDiscardFs(w)` is the compare and the unlinks under the CAS lock. `FtDiscardDelete(w)` is the unlinks after a lost lock. `UnlinkThrows`: an unlink error other than "no such file" throws. The archive goes first: when its unlink fails the snapshot is still stored; when a later unlink fails no readable snapshot stays | `session-store.ts` 1206: `discardSnapshot` 1206-1231: `withCasLock` 1208, probe 1209, compare 1210, the files 1215-1219, unlinks 1220-1226, the rule for errors 1224 | Code behavior. An epoch chain (the same two files, then its leftovers at 1228) is not modelled. After a lost lock the code unlinks the paths that its probe named and returns true also when nothing was there; the model removes what is stored, which is the same effect on the store | yes: `FtDiscardFs`, `FtDiscardDelete`, `SameAsFound` |
| Hostile `"fs-lock-lost"`: the lock is taken from a holder that stalls for 60 seconds | `session-store.ts` `withCasLock` 750-791: a lock folder older than 60 s is renamed away 767-771 | Code behavior (issue 527) | no |
| `FtEnter(w, base)`: the open of a first turn creates an empty conversation and keeps the stored snapshot | `session-manager.ts` 4539: `getOrCreate` for turn index 0, 4539-4551; `_resetSessionState` with `keepStoredSnapshot` 4549 (and 4483 for a warm session) | Code behavior | yes: `FtEnter` |
| `FtEnter(w, base)`: the save base of the first turn stays the version that the preamble returned | `session-proxy.ts` 2703 sets `lifecycleBaseVersion` from the preamble; nothing changes it before the commit reads it at 6433 | Code behavior. This is the open finding `find.ss-d520-stale-base-*`. `Proposed = "first-base-0"` sets the base to 0; `Proposed = "commit-no-head"` (`NoHead`) changes the commit's rule | no |
| `FtEnter(w, base)` and `StartTurn(w)`: the turn start writes the row's turn high mark (`turnHigh`). It refuses a first attempt when a later turn has started, and an attempt that lost its lock | `session-proxy.ts` 5503: `lockCut()` 5503, `catalog.turnStart` 5504, the stale answer throws 5516-5518 | Code behavior. `StartTurn` writes the mark in its one step | yes: `StartTurn`, `FtEnter` |
| `FtEnd(w)`: the attempt ends before its body. The orchestration retries the turn under the same key | A thrown error of the steps above fails the activity | Environment | no |
| `FtCrash(w)` (hostile `"crash"`): the process dies between two steps of the first turn's start | Any two awaits of `session-proxy.ts` 2675-3280 | Environment | no |
| `FtKeyChange` (hostile `"key-change"`): the orchestration sends the first prompt again under a new turn key while an attempt under the first key is alive | `orchestration/turn.ts`: a thrown attempt keeps its key for three attempts; a handoff gives the prompt a new key | Environment. `TurnConsistency` models the orchestration's side (findings F16 and F18) | no |
| `LockLoss(w)` in the phases of a first turn's start, and in `"commit_loop"` | As `LockLoss` in `CORRESPONDENCE-c7a887ef-ss3.md`: the activity lock expires and the attempt goes on | Model simplification | no |
| `CommitWrite(w)` and `CommitProbe(w)` with hostile `"cas-loop"`: a commit whose condition failed probes again in place | `blob-store.ts` `commitSnapshot`: the loop 748-841; 412 or 409 continues it 832-838 | Code behavior. Without the hostile kind a rejected commit ends, as in the first pass | no |
| Filesystem store: `CommitProbe(w)` and `CommitWrite(w)` are one step (`InGap`) | `session-store.ts` 851: `commitSnapshot` 851-944 checks and writes inside `withCasLock` 880-940 | Code behavior | yes: `CommitProbe`, `CommitWrite`, `InGap` |
| Filesystem store: `LegacyStep(w)` writes when no versioned snapshot is stored, whatever its first check saw | `session-store.ts` `writeLegacySnapshot` 1090-1103: the check under the lock 1097 | Code behavior. `Proposed = "fs-legacy-bound"` binds the write to the first check | no |
| `DiscardFlags`, `cameBack`, `OldFlag` (a legacy probe that is older than a discard) and the other flags in `gh` | No code | Model only (read by no guard) | no |
