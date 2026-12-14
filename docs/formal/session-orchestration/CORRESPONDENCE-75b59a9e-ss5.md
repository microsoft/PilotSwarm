# SnapshotStore (ss5) correspondence to 75b59a9e

Issue #520 (PR 525 fix round 2): split-step first-turn discard, physical filesystem files and unlink ordering (Fix A / P1), compatibility paths for stores without conditional discard and payloads without snapshot coordinates (Fix B / P2), and strengthened witnesses.
Code at `75b59a9e` (branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay`, which includes main at `498c7bf0`).

This file supersedes `CORRESPONDENCE-0d7b8b2b-ss4.md` for all issue #520 first-turn and filesystem steps. `CORRESPONDENCE-c7a887ef-ss3.md` stays the binding of every earlier issue #317 step.

| Mode | Code |
|---|---|
| `"fix"` and earlier | As in `CORRESPONDENCE-c7a887ef-ss3.md`. |
| `"pr525"` | `bcca8481`: PR 525 as first published (filesystem discard swallowed unlink errors and unlinked archive before metadata). |
| `"d520"` | `75b59a9e`: strict unlinks, Fix A (`MetaBeforeArchive`: metadata unlinked before versioned archive; leftover epoch-0 legacy archive unlinked first), and Fix B (`CompatDiscard`: custom legacy delete on turn-0 open; guarded fallback delete on versioned stores without `discardSnapshot`; turn-0 probe/discard when payload omits `snapshot`). |

| Constant | Meaning |
|---|---|
| `Store = "blob"` | `SessionBlobStore` (`blob-store.ts`). Separate HEAD and `If-Match` DELETE calls, each with success, failure, lost reply, or delayed in-flight delivery after crash (`InflightDeleteLand`). |
| `Store = "fs"` | `FilesystemSessionStore` (`session-store.ts`). Physical `fsMeta`, `fsTars[0..MaxVer]`, `fsEpochLeftover`, scoped `fsLockHolder` (unlocked readers and CMS run freely), ordered per-file unlinks (`FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`), and two-step commit (`FsCommitRenameTar`, `FsCommitRenameMeta`). |
| `Store = "custom-legacy"` | Custom `SessionStateStore` without versioned methods: `getOrCreate(0)` deletes stored snapshot (`FtOpen` with `CompatDiscard`). |
| `Store = "custom-nodiscard"` | Custom `VersionedSnapshotStore` omitting optional `discardSnapshot`: guarded fallback to `delete()` (`FtDiscardFallback` with `CompatDiscard`). |

New definitions of this batch: `FtTake`, `FtProbe`, `FtRestore`, `FtRemoveDir`, `FtReadRow`, `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand`, `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `FtDiscardFallback`, `FtOpen`, `FtOpenRecover`, `FtTurnStart`, `FtStopTurn`, `FtEnd`, `FtCrash`, `FtKeyChange`, `FsCommitRenameTar`, `FsCommitRenameMeta`, `SameAsFound`, `UnlinkThrows`, `MetaBeforeArchive`, `CompatDiscard`, `NoHead`.

`check-annotations.py` in this folder compares the last column with the `// TLA+:` comments in the code.
A row's line is the code line that its comment sits above.

| Model | Code (`packages/sdk/src/`) | Label | Comment |
|---|---|---|---|
| `FtTake(w)`: activity entry for turn 0 under the orchestration lock (custom legacy stores bypass preamble directly to `FtOpen`) | `session-proxy.ts` 2620-2640, 2675: `runTurn` with `input.turnIndex === 0` | Model simplification (Duroxide activity lock) | no |
| `FtProbe(w)`: ONE store metadata read (`probeSnapshot`), separate from download/install. Records `foundSnapshot` for warm/absent paths | `session-lifecycle.ts` 327: `runTurnPreamble` `probeSnapshot` (325) and `ctx.foundSnapshot` (327) | Code behavior | yes: `FtProbe` |
| `FtRestore(w)`: ONE store download + atomic local install (`recoverAlreadyCommitted`). Models both normal own-key adoption and degraded `hydrated` rerun (`"own-key-rerun"`, SS4-3) | `session-lifecycle.ts` 214: `recoverAlreadyCommitted` 214-249 | Code behavior | yes: `FtRestore` |
| `FtRestore(w)`: ONE store download + atomic local install (`resolveFromStore`). Updates `ctx.foundSnapshot` from downloaded metadata; can see a head changed since `FtProbe`, fail on missing blob, or fail FS hash integrity | `session-lifecycle.ts` 252: `resolveFromStore` 252-279 | Code behavior | yes: `FtRestore` |
| `FtRemoveDir(w)`: drop warm handle and rename-delete local folder, separate from CMS read | `session-lifecycle.ts` 467: `removeFolderOfEarlierUse` 467-470 | Code behavior | yes: `FtRemoveDir` |
| `FtRemoveDir(w)`, `FtReadRow(w)`: turn-0 compatibility probe when payload omits `snapshot`, local folder removal, and independent CMS `catalog.getSession` read (checks `turnHigh > 0`, deleted/missing row, and own-key guard; CMS failure independent of store) | `session-proxy.ts` 3257: first-turn discard block 3257-3298 | Code behavior | yes: `FtRemoveDir`, `FtReadRow` |
| `FtDiscardHead(w)`, `FtDiscardDelete(w)`, `FtDiscardFsProbe(w)`, `FtDiscardFsUnlink(w)`, `FtDiscardFallback(w)`: dispatch to conditional `discardSnapshot` or guarded `delete()` fallback for custom versioned stores without `discardSnapshot` (Fix B) | `session-lifecycle.ts` 429: `discardSnapshotOfEarlierUse` 429-453 | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFsProbe`, `FtDiscardFsUnlink`, `FtDiscardFallback` |
| Same dispatch at its call site in `runTurn` | `session-proxy.ts` 3296: `await discardSnapshotOfEarlierUse(firstTurnDiscardCtx)` | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFsProbe`, `FtDiscardFsUnlink`, `FtDiscardFallback` |
| Blob store discard: two separate network calls plus delayed in-flight DELETE after caller crash | `blob-store.ts` 850: `discardSnapshot` 850-886 | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand` |
| `FtDiscardHead(w)` + `SameAsFound(w)`: Blob HEAD, version/turnKey compare, and missing-ETag refusal (`"missing-etag"`) | `blob-store.ts` 852: `headSnapshot` 852 and ETag guard 854 | Code behavior | yes: `FtDiscardHead`, `SameAsFound` |
| `SameAsFound(w)`: exact version and turn-key match (legacy = version 0, empty key) | `snapshot-protocol.ts` 114: `isSameStoredSnapshot` 114-116 | Code behavior | yes: `SameAsFound` |
| `FtDiscardDelete(w)`, `InflightDeleteLand`: Blob `If-Match` DELETE (412 ETag mismatch vs 404 gone, transient throw, lost reply + client retry, or crash with wire-delayed delivery) | `blob-store.ts` 859: `blob.delete({ conditions: { ifMatch: head.etag } })` 859-869 | Code behavior | yes: `FtDiscardDelete`, `InflightDeleteLand` |
| `FtDiscardFsProbe(w)`, `FsLockReap(w)`, `FtDiscardFsUnlink(w)`, `SameAsFound(w)`: physical FS discard under scoped `fsLockHolder`, ordered per-file unlinks (`MetaBeforeArchive`: legacyTar -> meta -> curTar at epoch 0; meta -> curTar -> epochLeftover in epoch chains; curTar -> meta for legacy snapshots), ENOENT continues, non-ENOENT throws under `UnlinkThrows` (intact lock or after `FsLockReap`), independent reader-visible check for `Inv_DiscardReportIsTrue`, `Inv_FsNoStaleMeta`, `Inv_FsNoTornSnapshot` | `session-store.ts` 1206: `discardSnapshot` 1206-1239 (`withCasLock`, `probeUnlocked`, ordered `files`, strict unlink loop, epoch leftovers) | Code behavior | yes: `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `SameAsFound` |
| `FsCommitRenameTar(w)`, `FsCommitRenameMeta(w)`: physical two-step FS commit under scoped `fsLockHolder` (`renameSync` tar at 923, `faultPoint("store.commit.tar-renamed")` at 924, atomic `meta.json` rename at 927); unlocked readers and CMS run freely in between | `session-store.ts` 851: `commitSnapshot` 851-944 | Code behavior | yes: `FsCommitRenameTar`, `FsCommitRenameMeta` |
| `FtOpen(w)`: `getOrCreate(0)` calls `store.exists`, resets local state (and deletes stored snapshot ONLY when `!supportsVersionedSnapshots(this.sessionStore)` — Fix B), creates empty SDK folder; can fail outright or enter `FtOpenRecover` | `session-manager.ts` 4539: `getOrCreate` turn-0 reset 4483, 4539-4554 | Code behavior | yes: `FtOpen` |
| `FtOpenRecover(w)`: failed-open recovery (`attemptStoreRecovery`) probes and hydrates any intervening snapshot | `session-lifecycle.ts` 483: `attemptStoreRecovery` 483-492 | Code behavior | yes: `FtOpenRecover` |
| `FtOpenRecover(w)`: assigns `lifecycleBaseVersion = recoveredVersion` before retrying turn-0 open | `session-proxy.ts` 3332: `attemptStoreRecovery` call 3332-3365 | Code behavior | yes: `FtOpenRecover` |
| `StartTurn(w)`, `FtTurnStart(w)`: dirty turn sentinel, `lockCut()` and CMS `catalog.turnStart` (separate from `FtOpen`) | `session-proxy.ts` 5525: `lockCut()` and `catalog.turnStart` 5525-5540 | Code behavior | yes: `StartTurn`, `FtTurnStart` |
| `FtStopTurn(w)`, `FtEnd(w)`, `FtCrash(w)`, `FtKeyChange`: stopped first turn (counts, saves nothing), failed attempt retry, crash between any two non-atomic steps, and turn-0 key rotation | `session-proxy.ts` and `orchestration/turn.ts` | Environment | no |
