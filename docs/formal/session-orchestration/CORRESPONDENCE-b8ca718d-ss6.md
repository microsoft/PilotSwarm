# SnapshotStore (ss6) correspondence to b8ca718d

Issue #520 (PR 525 fix round 3): removes pre-open compatibility deletes so every non-conditional path runs main's turn-0 reset inside `getOrCreate`, fixes remaining model-to-code boundaries (`FtRestore`, `FtRemoveDir`, `FtOpenRecover*`, `FtOpenRetry`, `FtLossyOpen`, `FtWriteSentinel`, `FtTurnStart`), checks D4 after reaped filesystem locks, binds replacement-orphan/crash/in-flight witnesses, and narrows Fix A to `tarFile`-named snapshots.
Code at `b8ca718d` (branch `waldemort/issue-520-a-refused-resume-ends-in-a-lossy-replay`, which includes main at `498c7bf0`).

This file supersedes `CORRESPONDENCE-75b59a9e-ss5.md` and `CORRESPONDENCE-0d7b8b2b-ss4.md` for all issue #520 steps. `CORRESPONDENCE-c7a887ef-ss3.md` stays the binding of earlier issue #317 steps.

| Mode | Code |
|---|---|
| `"fix"` and earlier | As in `CORRESPONDENCE-c7a887ef-ss3.md`. |
| `"pr525"` | `bcca8481`: PR 525 as first published. |
| `"d520"` | `b8ca718d`: strict filesystem unlinks, Fix A (`MetaBeforeArchive` for `tarFile`-named snapshots), and simplified Fix B (`CompatDiscard`: non-conditional paths run main's best-effort turn-0 reset inside `getOrCreate` after `ensureClient`). |

| Constant | Meaning |
|---|---|
| `Store = "blob"` | `SessionBlobStore` (`blob-store.ts`). Conditional discard (`FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand`). |
| `Store = "fs"` | `FilesystemSessionStore` (`session-store.ts`). Physical `fsMeta`, `fsTars[0..MaxVer]`, `fsEpochLeftover`, scoped `fsLockHolder`, ordered unlinks (`FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`), two-step commit (`FsCommitRenameTar`, `FsCommitRenameMeta`). |
| `Store = "custom-legacy"` | Custom `SessionStateStore` without versioned methods: skips preamble, runs main's turn-0 reset at `FtOpen`. |
| `Store = "custom-nodiscard"` | Custom `VersionedSnapshotStore` omitting optional `discardSnapshot`: runs preamble, skips pre-open discard, runs main's turn-0 reset at `FtOpen`. |
| `Store = "no-snapshot"` | Built-in store with turn-0 payload omitting `input.snapshot`: skips preamble, runs main's turn-0 reset at `FtOpen`. |

New definitions of this batch: `FtTake`, `FtProbe`, `FtRestore`, `FtRemoveDir`, `FtReadRow`, `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand`, `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `FtOpen`, `FtOpenRecoverProbe`, `FtOpenRecoverHydrate`, `FtOpenRetry`, `FtLossyOpen`, `FtWriteSentinel`, `FtTurnStart`, `FtStopTurn`, `FtEnd`, `FtCrash`, `FtKeyChange`, `FsCommitRenameTar`, `FsCommitRenameMeta`, `SameAsFound`, `UnlinkThrows`, `MetaBeforeArchive`, `CompatDiscard`, `NoHead`.

`check-annotations.py` in this folder compares the last column with the `// TLA+:` comments in the code.
A row's line is the code line that its comment sits above.

| Model | Code (`packages/sdk/src/`) | Label | Comment |
|---|---|---|---|
| `FtTake(w)`: activity entry for turn 0 (`CustomLegacy` and `NoSnapshot` bypass preamble directly to `FtOpen`) | `session-proxy.ts` 2620-2640: `runTurn` with `input.turnIndex === 0` | Model simplification (Duroxide activity lock) | no |
| `FtProbe(w)`: ONE store `probeSnapshot` call, recording `wProbeOwnKey` (`recoverAlreadyCommitted` vs `resolveFromStore` branch) | `session-lifecycle.ts` 327: `runTurnPreamble` `probeSnapshot` and `ctx.foundSnapshot` | Code behavior | yes: `FtProbe` |
| `FtRestore(w)`: `recoverAlreadyCommitted` (only when `wProbeOwnKey` is true; can adopt or degrade to `hydrated` under `"own-key-rerun"`) | `session-lifecycle.ts` 214: `recoverAlreadyCommitted` 214-249 | Combined step (download + extract + atomic swap + marker/commit-file read) | yes: `FtRestore` |
| `FtRestore(w)`: `resolveFromStore` (foreign/legacy HEAD, including foreign HEAD followed by own-key download: always returns `hydrated`, never adopts) | `session-lifecycle.ts` 252: `resolveFromStore` 252-279 | Combined step (download + extract + atomic swap + marker write) | yes: `FtRestore` |
| `FtRemoveDir(w)`: drop warm session and rename-delete local folder; can fail before rename | `session-lifecycle.ts` 454: `removeFolderOfEarlierUse` 454-457 | Code behavior | yes: `FtRemoveDir` |
| `FtRemoveDir(w)`, `FtReadRow(w)`: gated by `conditionalDiscardActive`; local folder removal and independent CMS `catalog.getSession` read | `session-proxy.ts` 3261: first-turn conditional discard block 3261-3281 | Code behavior | yes: `FtRemoveDir`, `FtReadRow` |
| `FtDiscardHead(w)`, `FtDiscardDelete(w)`, `FtDiscardFsProbe(w)`, `FtDiscardFsUnlink(w)`: conditional store discard (returns `false` without `discardSnapshot`) | `session-lifecycle.ts` 429: `discardSnapshotOfEarlierUse` 429-440 | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFsProbe`, `FtDiscardFsUnlink` |
| Same conditional discard at its call site in `runTurn` | `session-proxy.ts` 3279: `await discardSnapshotOfEarlierUse(lifecycle)` | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `FtDiscardFsProbe`, `FtDiscardFsUnlink` |
| Blob store discard: separate HEAD, `If-Match` DELETE, and delayed in-flight delivery after crash | `blob-store.ts` 850: `discardSnapshot` 850-886 | Code behavior | yes: `FtDiscardHead`, `FtDiscardDelete`, `InflightDeleteLand` |
| `FtDiscardHead(w)` + `SameAsFound(w)`: Blob HEAD, compare, and missing-ETag refusal | `blob-store.ts` 852: `headSnapshot` 852 and ETag guard 854 | Code behavior | yes: `FtDiscardHead`, `SameAsFound` |
| `SameAsFound(w)`: exact version and turn-key match | `snapshot-protocol.ts` 114: `isSameStoredSnapshot` 114-116 | Code behavior | yes: `SameAsFound` |
| `FtDiscardDelete(w)`, `InflightDeleteLand`: Blob `If-Match` DELETE (412 vs 404, transient throw, lost reply + client retry, or delayed wire delivery after crash) | `blob-store.ts` 859: `blob.delete({ conditions: { ifMatch: head.etag } })` 859-869 | Code behavior | yes: `FtDiscardDelete`, `InflightDeleteLand` |
| `FtDiscardFsProbe(w)`, `FsLockReap(w)`, `FtDiscardFsUnlink(w)`, `SameAsFound(w)`: physical FS discard under scoped `fsLockHolder`, ordered unlinks (`MetaBeforeArchive` for `tarFile` snapshots), ENOENT continuation, non-ENOENT throw before/after reap, reader-visible D4 even after reap, replacement-orphan witness | `session-store.ts` 1206: `discardSnapshot` 1206-1239 | Code behavior (`fsEpochLeftover` abstracts epoch enumeration; fixed-name legacy two-file window not modelled) | yes: `FtDiscardFsProbe`, `FsLockReap`, `FtDiscardFsUnlink`, `SameAsFound` |
| `FsCommitRenameTar(w)`, `FsCommitRenameMeta(w)`: physical two-step FS commit under scoped `fsLockHolder` | `session-store.ts` 851: `commitSnapshot` 851-944 | Combined tail (`FsCommitRenameMeta` combines temp-meta write, atomic rename and best-effort GC) | yes: `FsCommitRenameTar`, `FsCommitRenameMeta` |
| `FtOpen(w)`, `FtOpenRetry(w)`, `FtLossyOpen(w)`: `getOrCreate(0)` — pre-reset `ensureClient` failure, main's best-effort delete on `CompatReset` (with no-op option and post-delete create failure), or local-only reset on conditional path | `session-manager.ts` 4541: `getOrCreate` turn-0 reset 4483, 4541-4560 | Code behavior | yes: `FtOpen`, `FtOpenRetry`, `FtLossyOpen` |
| `FtOpenRecoverProbe(w)`, `FtOpenRecoverHydrate(w)`: separate probe and hydrate inside `attemptStoreRecovery` | `session-lifecycle.ts` 470: `attemptStoreRecovery` 470-479 | Code behavior | yes: `FtOpenRecoverProbe`, `FtOpenRecoverHydrate` |
| Same at call site in `runTurn` | `session-proxy.ts` 3316: `attemptStoreRecovery` call 3316-3324 | Code behavior | yes: `FtOpenRecoverProbe`, `FtOpenRecoverHydrate` |
| `FtOpenRetry(w)`: retried `getOrCreate` after `attemptStoreRecovery`; assigns `lifecycleBaseVersion = recoveredVersion` only on success | `session-proxy.ts` 3332: retried `getOrCreate` 3332-3350 | Code behavior | yes: `FtOpenRetry` |
| `FtLossyOpen(w)`: nested lossy `getOrCreate(0)` when `attemptStoreRecovery` returns `null` | `session-proxy.ts` 3394: nested lossy `getOrCreate(0)` 3394-3401 | Code behavior | yes: `FtLossyOpen` |
| `FtWriteSentinel(w)`: local dirty turn sentinel written right after `getOrCreate`, before CMS admission | `session-proxy.ts` 3427: `writeTurnSentinel` 3427-3435 | Code behavior | yes: `FtWriteSentinel` |
| `StartTurn(w)`, `FtTurnStart(w)`: `lockCut()` and CMS `catalog.turnStart` admission | `session-proxy.ts` 5514: `lockCut()` and `catalog.turnStart` 5514-5529 | Code behavior (`StartTurn` retains ss1-ss3 combined turn>1 start) | yes: `StartTurn`, `FtTurnStart` |
| `FtStopTurn(w)`, `FtEnd(w)`, `FtCrash(w)`, `FtKeyChange`: stopped first turn, failed attempt retry, crash between steps, key rotation | `session-proxy.ts` and `orchestration/turn.ts` | Environment | no |
