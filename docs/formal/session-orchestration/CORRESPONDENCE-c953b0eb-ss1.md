# SnapshotStore (ss1) correspondence to c953b0eb

Issue #317: blob session storage across two workers and the hydrate / dehydrate / checkpoint / commit / sweep protocol.
Code at `c953b0eb` (branch `waldemort/issue-317-blob-store-a-failed-snapshot-probe-lets`, stacked on
`waldemort/rule-relaxed-batch-2026-12` at `80526dcd`, open PR #505).

- Mode `"main"` is bound to `03c00d0d` (main before PR #499; lines marked **main**).
- Mode `"pr499"` is bound to `80526dcd` (PR #499 items 1 and 2 in `blob-store.ts`, before item 3 in `session-manager.ts`; lines marked **pr499**).
- Mode `"fix"` is bound to `c953b0eb` (items 1, 2, and 3 together, with `_legacyPublishBlocker` checked before probing).

`SnapshotStore.tla` is a standalone directed model. It discharges `RuntimeLoss`'s assumption that the store head is
known on every probe and `TurnCommit`'s assumption of the snapshot-store CAS and idempotency contract.

| Model | Code (`packages/sdk/src/`) | Label |
|---|---|---|
| Shared epoch-0 blob `<sessionId>.tar.gz` (`storeHead`, `storeVer`, `storeEtag`, `storeContent`, `storeTurnKey`) | `blob-store.ts` `snapshotBlobName` 601-603 (`isLegacyEpoch(epoch) ? `${sessionId}.tar.gz` : ...`); `probeFromMetadata` 605-624 (`psver`, `psturnkey`, `pssha`, legacy when `< 1` or absent) | Code behavior |
| `KnownProbe` / `ProbeOutcomes` / `Strict404`: `"absent"` only on HTTP 404 with error code `BlobNotFound`; `"failed"` and `"other404"` throw | `blob-store.ts` `headSnapshot` 626-635 calls `isBlobNotFound(error)` 1250-1253 (`error?.statusCode === 404 && String(error?.details?.errorCode \|\| error?.code \|\| "") === "BlobNotFound"`); `probeSnapshot` 637-640. **main** `blob-store.ts` 624-633 checked only `error?.statusCode === 404` | Code behavior |
| `Hydrate(w)` (normal): downloads store head and updates local folder and commit marker (versioned sets `localMarker = storeVer`; legacy leaves `localMarker = 0`) | `blob-store.ts` `hydrate` 337-381 (legacy whole-dir restore, unmarked) and `hydrateSnapshot` 768-814 (atomic swap, returns `{ version, turnKey, contentHash, legacy }`); `session-lifecycle.ts` `markerFromHydrate` 189-196 and `resolveFromStore` | Code behavior |
| `StartTurn(w)`: preamble probes store head; if probe fails, turn cannot start; on success, creates/updates local folder and writes dirty turn sentinel | `session-lifecycle.ts` `runTurnPreamble` 298-374 calls `ctx.store.probeSnapshot` 303; `session-proxy.ts` writes `.ps-turn-inprogress` sentinel before body (`writeTurnSentinel`, `snapshot-protocol.ts` 226-234) | Code behavior |
| `LockLoss(w)` (bounded to 1): releases orchestration lock while worker keeps its local folder (`turn_running` -> `idle`) or its prepared conditional PUT (`commit_probed`) | Duroxide activity lock expiry / worker stall lets a second worker run the retry while the first worker still holds its local folder or an in-flight `commitSnapshot` HTTP request | Model simplification |
| `CommitProbe(w)`: HEAD probe, idempotent already-committed check (`version === baseVersion + 1 && turnKey === input.turnKey`), conflict check (`version !== baseVersion`), and conditional PUT prep (`ifNoneMatch: "*"` when absent, `ifMatch: head.etag` when present) | `blob-store.ts` `commitSnapshot` 642-693: `headSnapshot` 670, idempotent retry 672-683, `SnapshotConflictError` 684-686, `conditions` 691-693 (`ifMatch: head.etag` vs `ifNoneMatch: "*"`) | Code behavior |
| `CommitWrite(w)` success: atomic conditional `Put Blob` (`ifMatch` / `ifNoneMatch`) advances `psver`, `etag`, `psturnkey`, writes local snapshot marker and clears turn sentinel | `blob-store.ts` `commitSnapshot` 696-745 (`blob.upload` with `conditions` 696-706); `session-lifecycle.ts` `commitTurnSnapshot` 481-545 writes snapshot marker and clears sentinel on publish | Code behavior |
| `CommitWrite(w)` 409/412 rejection: leaves store untouched and returns worker to `idle` | `blob-store.ts` `commitSnapshot` 746-762 retries the loop up to `COMMIT_MAX_ATTEMPTS` (5) after a 412/409, re-reading `headSnapshot` to finish with idempotent success or `SnapshotConflictError`. The model ends the attempt in `idle` without modeling the in-place retry loop; store safety is unaffected because the rejected write modifies nothing | Model simplification |
| `Checkpoint(w)`: refuses dirty local dir (`~localDirty[w]`); probes `headSnapshot`; skips when versioned; with `FailClosedCheckpoint` keeps local dir and throws on probe error; in **main** falls through to unconditional legacy upload | `session-manager.ts` `checkpoint` 5130-5144 (`_legacyPublishBlocker` 4516-4519, called at 5137-5141); `blob-store.ts` `checkpoint` 387-454 (probe 398-406, fail-closed catch & rethrow 407-413, upload 432). **main** `blob-store.ts` 397-411 logged warning and uploaded anyway | Code behavior |
| `Dehydrate(w)`: refuses dirty local dir (`~localDirty[w]`); probes `headSnapshot`; deletes local dir without upload when versioned; with `FailClosedDehydrate` keeps local dir and throws on probe error; in **main** falls through to unconditional legacy upload and deletes local dir | `session-manager.ts` `dehydrate` 4495-4505 and `_dehydrateUnlocked` 4521-4764 (`_legacyPublishBlocker` 4542-4557); `blob-store.ts` `dehydrate` 237-331 (probe 249-258, fail-closed catch & rethrow 259-265, upload 301, local delete 316). **main** `blob-store.ts` 249-264 logged warning and uploaded anyway | Code behavior |
| `IdleSweepLocalDelete(w)`: marked local folder (`localMarker > 0`), or (in `Mode = "fix"`) an unmarked folder blocked by `_legacyPublishBlocker` (`localDirty[w]`), deletes locally without probing the store | `session-manager.ts` `sweepIdleSessions` 2724-2726 (`readSnapshotMarker`, `_legacyPublishBlocker`), committed marker delete 2762-2765, blocked dirty/cut dir delete 2772-2778 (no `probeSnapshot` call) | Code behavior |
| `IdleSweepProbe(w)` and `DrainStart(w)`: clean unmarked local folder (`localMarker = 0`, and `~localDirty` in `fix`) probes `probeSnapshot`; drain proceeds to `WorkerExit` afterwards | `session-manager.ts` `sweepIdleSessions` 2728-2732 (`probeSnapshot(sessionId)`); `worker.ts` idle sweep 1363-1376 and drain sweep 1575-1584 (`sweepIdleSessions(1)`) | Code behavior |
| `SweepDecide(w)` on failed probe: with `FailClosedSweep` (`Mode = "fix"`), skips session before teardown, keeps local folder and candidate entry, increments `evictionProbeSkips`, emits warning trace; in **main** / **pr499**, swallows probe error (`.catch(() => null)`) and falls through to `_legacyPublishBlocker` / `_dehydrateUnlocked` | `session-manager.ts` `sweepIdleSessions` 2731-2744 (`this.evictionProbeSkips += 1` 2735, `emitSessionManagerTrace(..., { level: "warn" })` 2736-2740, `return;` 2741, `_drainKeepsCut` re-check 2744), `evictionProbeSkipCount()` 5176-5178. **main** / **pr499** `session-manager.ts` 2750-2767 called `probeSnapshot(sessionId).catch(() => null)` | Code behavior |
| `SweepDecide(w)` on known probe: versioned head deletes stale unmarked dir; clean unmarked legacy/absent dir enters `_dehydrateUnlocked` (`sweep_ckpt` -> `sweep_deh`) | `session-manager.ts` `sweepIdleSessions` 2779-2785 (`probedHead?.exists && !probedHead.legacy`, `_dehydrateUnlocked(sessionId, "eviction")`) | Code behavior |
| `SweepLegacyCheckpoint(w)` -> `SweepLegacyDehydrate(w)`: `_dehydrateUnlocked` runs pre-dehydrate `store.checkpoint` (catching and logging errors) then `store.dehydrate` | `session-manager.ts` `_dehydrateUnlocked` 4559-4576 (`this.sessionStore.checkpoint(sessionId)` in try/catch) and 4684-4764 (`this.sessionStore.dehydrate(sessionId)`) | Code behavior |
| `WorkerExit(w)`: worker exits after drain sweep; when `~LocalSurvivesExit`, local folder is wiped (recording `drainLegacyLost` if a clean legacy-only folder had `storeHead = "none"` or differed from an older legacy head) | `worker.ts` `gracefulShutdown` 1575-1585 (`sweepIdleSessions(1)` followed by `this.stop()` and process exit on ephemeral container disk) | Code behavior |
| `Inv_VersionedNeverReplaced`, `Inv_NoCommittedTurnLost`, `Inv_HydrateOnlyCommitted`, `Inv_NoUploadAfterFailedProbe`, `Inv_SweepSkipsFailedProbe`, `Inv_NoSweepOverwrite`, `Inv_CasProtectsVersionedHead` | Requirements of issue #317 | Rule to evaluate |

Bounds: one session, two workers (`w1`, `w2`), `MaxCommits` 1 (or 2 from empty store), `MaxStarts = MaxCommits + 1`,
`MaxLegacyOps = 1`, `MaxSweeps = 2`, at most 1 bounded lock loss (`AllowLockLoss`). Every case uses
`CHECK_DEADLOCK TRUE` with an explicit terminal stutter `Done` enabled only when `lockOwner = "none"` and every worker
is in `{"idle", "exited"}`.

Not modelled:

- Item 4 of #317 (conditional `ifMatch` / `ifNoneMatch` on legacy `dehydrate`/`checkpoint` uploads to close the
  probe-to-upload race when a *successful* absent/legacy probe races a concurrent versioned commit).
- Epoch `>= 1` chains (`<sessionId>.e<n>.tar.br`), which are versioned-only and throw before any legacy upload
  (`blob-store.ts` 268-272, 415-419).
- Multi-session concurrency, wall-clock `evictAfterMs` timers, and workspace teardown deadlines (covered by
  `WorkerShutdown.tla` and `TurnCut.tla`).
- Non-snapshot 404 paths (`statArtifact`, `getSnapshotSizeBytes`), which are read-only.

Design limits (verified with witnesses):

- Permanent storage outage (`ss.outage-safe`, `wit.ss-outage-no-publish`): nothing is published while every probe fails.
- Failed drain probes on a legacy-only folder (`wit.ss-drain-legacy-lost`, control `ss.drain-survives-exit`): when the
  worker local folder does not survive process exit, a clean legacy-only folder with no blob copy (or newer local state
  than an older legacy blob) whose drain probes fail is lost on exit.

Test evidence:

- `packages/sdk/test/local/blob-store.test.js`: 10 tests (6 existing + 4 fail-closed regression tests from PR #499 for
  items 1 and 2).
- `packages/sdk/test/local/turn-lifecycle.test.js`: 36 tests (31 existing + 5 new regression tests for item 3 covering
  HTTP 503 skip, skip counting/tracing, recovery as versioned, recovery as legacy, end-to-end `SessionBlobStore` bare
  404, and dirty unmarked dir reclaim without probing).
- `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` (19 tests) and
  `packages/sdk/test/unit/session-workspace-release.test.mjs` (26 tests).
