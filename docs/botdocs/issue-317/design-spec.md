# Design Spec: Fail-Closed Snapshot Probe and Eviction Sweep

Status: Implemented · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

A transient storage error during a snapshot check lets a stale worker overwrite a committed session snapshot with older local files.
When that happens, the session loses its newest turns and silently rolls back on the next turn.
This fix fails closed on unknown snapshot checks in the blob store and idle sweep.
A new formal model verifies the protocol across two workers.

## Background

The session store archives local session folders to Azure Blob Storage and restores them on another worker.
Modern turns commit versioned snapshots with conditional writes, while legacy eviction and checkpoint paths still upload unversioned archives to the same epoch-0 blob name.
The idle eviction sweep and drain sweep reclaim old local folders without waking the orchestration.

| Term | Meaning |
|---|---|
| `headSnapshot` / `probeSnapshot` | Reads blob properties of `<sessionId>.tar.gz` to tell whether the store head is absent, legacy, or versioned. |
| `dehydrate` / `checkpoint` | Legacy store paths that upload an unversioned archive; `dehydrate` also removes the local folder. |
| `sweepIdleSessions` | Reclaims idle or draining local folders; deletes marked or blocked folders locally and probes clean unmarked folders before legacy dehydrate. |
| Versioned head | A snapshot blob carrying `psver >= 1`, `psturnkey`, and `pssha` metadata from a committed turn. |
| `BlobNotFound` | The Azure Blob Storage error code that proves an HTTP 404 response means the target blob does not exist. |

## Repro

Session `s-317` starts as a legacy session on Worker A, leaving a clean unmarked folder on disk.
Worker B then runs turn 1 under the lifecycle protocol and commits version 1 (`psver=1`, `psturnkey=t1`) to `s-317.tar.gz`.
Later, Worker A runs its idle eviction sweep while Azure Storage throttles HEAD requests with HTTP 503.

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A runs `sweepIdleSessions`. `probeSnapshot("s-317")` rejects with HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | The sweep catches the 503, converts it to `null`, and enters legacy dehydrate. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | Legacy dehydrate calls `checkpoint("s-317")`. `headSnapshot` gets HTTP 503, logs a warning, and uploads the stale folder anyway. | Legacy (`version=0`, stale) | Stale, unmarked copy |
| 4 | Legacy dehydrate calls `dehydrate("s-317")`. `headSnapshot` sees a legacy blob (`version=0`), uploads the stale folder again, and deletes Worker A local files. | Legacy (`version=0`, stale) | Deleted |
| 5 | Worker B finishes turn 2 (`baseVersion=1`) and tries to commit. Store head is `version=0`, so commit hits `SnapshotConflictError`. | Legacy (`version=0`, stale) | Deleted |

The caller observes warning logs and a `session.snapshot_unpublished` event on Worker B.
On the next turn, the preamble hydrates the stale legacy blob and silently rolls the session back.

## Why It Happens

Three fail-open fallbacks stack together across the store and the session manager.
First, before PR `#499`, `dehydrate` and `checkpoint` caught every probe error, logged a warning, and fell through to an unconditional upload.
Because epoch 0 maps both legacy uploads and versioned commits to `<sessionId>.tar.gz`, that upload replaced the committed blob and stripped `psver`, `psturnkey`, and `pssha`.

Second, before PR `#499`, `headSnapshot` treated every HTTP 404 response as a missing blob.
A gateway 404 or `ContainerNotFound` 404 returned `{ exists: false, version: 0 }` and bypassed the fence without throwing.

Third, `sweepIdleSessions` still calls `probeSnapshot(sessionId).catch(() => null)` on every unmarked folder.
When storage rejects the probe, the sweep treats the error as "not versioned", disconnects any warm handle, and enters `_dehydrateUnlocked("eviction")`.
PR `#499` (already in base branch `waldemort/rule-relaxed-batch-2026-12`) fixed the first two defects in the blob store.
This stacked change finishes item 3 in the session manager and adds the formal model.

Exact code locations appear in the Source References table below.

## The Fix

If `headSnapshot` throws, `dehydrate` and `checkpoint` log a warning, keep local files untouched, and rethrow without uploading (PR `#499`).
`headSnapshot` returns absent on HTTP 404 only when the Azure error code (`details.errorCode` or `code`) is `BlobNotFound` (PR `#499`).
Inside `sweepIdleSessions`, an unmarked folder blocked by `_legacyPublishBlocker` (dirty turn sentinel or cut turn mark) deletes locally without probing.
If `probeSnapshot` throws for a clean unmarked folder, the sweep skips that session before teardown. It keeps the local folder and candidate entry, counts the skip, and logs a warning trace.

### Same Repro With the Fix (HTTP 503)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A runs `sweepIdleSessions`. `probeSnapshot("s-317")` rejects with HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** The sweep catches the 503, increments `evictionProbeSkipCount()`, logs a warning trace, and returns. Neither `checkpoint` nor `dehydrate` runs. | Versioned (`psver=1`, `t1`) | Preserved; stays a candidate |
| 3 | Worker B finishes turn 2 (`baseVersion=1`) and commits version 2 (`t2`). | Versioned (`psver=2`, `t2`) | Stale, unmarked copy |
| 4 | Later, storage recovers. Worker A runs `sweepIdleSessions`, probes version 2, and deletes its stale unmarked folder without uploading. | Versioned (`psver=2`, `t2`) | Reclaimed safely |

### Second Path With the Fix (Non-`BlobNotFound` HTTP 404)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| 1 | Worker A runs `sweepIdleSessions` on a clean unmarked folder. A gateway returns HTTP 404 with no error code (or `ContainerNotFound`). | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** `headSnapshot` checks `isBlobNotFound(error)`, sees `false`, and rethrows the 404 error. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | **Changed:** `sweepIdleSessions` skips the session, increments `evictionProbeSkipCount()`, emits a warning trace, and makes no legacy upload. | Versioned (`psver=1`, `t1`) | Preserved; stays a candidate |

### Formal Model Overview (Plain English)

We add a dedicated model (`SnapshotStore.tla`) in the session-orchestration formal packet to check blob snapshot storage across two workers.
A reader does not need to know TLA+ to read what the model checks.

| Model Part | What It Models |
|---|---|
| Actors and state | One session, two workers (`w1`, `w2`), and one shared blob head (`none`, `legacy`, or `versioned`). Each worker holds a local folder and optional commit marker. |
| Probe outcomes | `known` (legacy or versioned), `absent` (HTTP 404 `BlobNotFound`), or `failed` (transient error such as 503/timeout, or a non-`BlobNotFound` HTTP 404). |
| Actions | Versioned `commitSnapshot` (`ifMatch` / `ifNoneMatch`), `hydrate`, `dehydrate`, `checkpoint`, idle sweep, and drain sweep with worker exit. A bounded lock loss lets both workers hold local folders. |
| Modes compared | `main` (before PR `#499`), `pr499` (items 1 and 2 only), and `fix` (items 1, 2, and 3). |
| Properties checked | Versioned head is never replaced by legacy or older content; no committed turn is lost; `hydrate` returns only committed content; no upload follows a failed probe; the sweep skips on a failed probe. |

#### Overwrite Traces in Mode `main`

Mode `main` admits the `#317` two-failed-probe sweep trace. In that trace, Worker A holds a stale unmarked folder, both probes fail, and the stale folder overwrites version 1.
In our run with `-workers 2`, the two mode-`main` cases printed these shortest counterexamples (another trace of equal depth is possible with multiple TLC workers):

| Case | Counterexample TLC Prints | Store Head After Violation |
|---|---|---|
| `comparison.ss-main-overwrite` (5 states) | Worker `w1` commits version 1 (`content=2`), then direct legacy `Checkpoint(w1)` (the frozen legacy checkpoint-activity path) hits a failed probe and uploads legacy over version 1. | `legacy` (v0; version metadata stripped) |
| `comparison.ss-main-sweep-overwrite` (8 states) | `w1` hydrates legacy `1` into an unmarked folder, starts an idle sweep that probes `legacy`, and enters legacy dehydrate. `w2` commits version 1 (`content=2`). `w1`'s `SweepLegacyCheckpoint` probe fails and uploads stale content `1` over version 1. | `legacy` (v0, stale content `1`; turn 1 lost) |

In mode `pr499`, store safety invariants pass, but `comparison.ss-pr499-sweep-swallows` still fails `Inv_SweepSkipsFailedProbe`.
In mode `fix`, every safety invariant holds across all reachable interleavings.

## What the Fix Does Not Cover

| Remaining Case | Concrete Example | Status |
|---|---|---|
| Probe-to-upload race on legacy writes | Worker A probes `BlobNotFound` (succeeds), then Worker B commits version 1 before Worker A unconditional `uploadFile` lands. | Out of scope for `#317` items 1-3; tracked as optional item 4 (conditional legacy upload with `ifMatch` / `ifNoneMatch`). Not modeled as a concurrent legacy race in `SnapshotStore.tla`. |
| Permanent storage outage (design limit) | Every probe fails forever. No commit and no legacy upload lands while storage is down; clean unmarked folders remain on disk. | Intentional fail-closed design limit; verified with `ss.outage-safe` and witness `wit.ss-outage-no-publish`. |
| Legacy-only folder during worker drain with failed probes (design limit) | A legacy folder has no blob copy or newer local files than an older legacy blob. Its drain probe fails during `gracefulShutdown`, and the pod exits with ephemeral disk. | Intentional fail-closed trade-off to protect versioned snapshots; verified with witness `wit.ss-drain-legacy-lost` and control `ss.drain-survives-exit`. |
| Non-snapshot 404 checks in `SessionBlobStore` | `statArtifact` and `getSnapshotSizeBytes` still treat HTTP 404 broadly. | Out of scope; those paths are read-only and cannot overwrite committed snapshots. |
| Multi-epoch chains, multi-session interference, and wall-clock eviction timers | Epoch `>= 1` blobs use separate keys (`<id>.e<n>.tar.br`), and idle eviction runs on `evictAfterMs`. | Outside `SnapshotStore.tla` scope; epoch `>= 1` already throws before any legacy upload in `blob-store.ts`. |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Swallow probe error in `dehydrate`/`checkpoint` and return without uploading (PR `#499`) | Hides storage failures from callers (`SessionManager` retries and eviction accounting) and makes callers think dehydration succeeded. |
| Check only `error.code === "BlobNotFound"` (PR `#499`) | Real `@azure/storage-blob` `RestError` objects place the service error code in `error.details.errorCode`, while `error.code` may be `"RestError"` or absent. Checking `error?.details?.errorCode \|\| error?.code` matches `isArtifactCreateConflict`. |
| Add conditional `ifMatch`/`ifNoneMatch` to legacy uploads now | Exceeds the owner-approved scope for items 1-3 of `#317`; tracked as follow-up (item 4). |
| Keep `probeSnapshot(...).catch(() => null)` in `sweepIdleSessions` and rely only on `blob-store.ts` | Still disconnects warm handles, releases workspaces, triggers redundant failing `checkpoint` and `dehydrate` probes, and fails open on custom stores without the blob fence. |
| Probe before checking `_legacyPublishBlocker` in `sweepIdleSessions` | Holds dirty or cut first-turn folders, warm handles, workspaces, and background shells during a storage outage even though both branches delete them without upload. Checking `_legacyPublishBlocker` first preserves `#376` and `#382` reclaim behavior. |
| Change `sweepIdleSessions` return type to `{ reclaimed, skipped }` | Breaks existing callers and tests expecting `Promise<number>`. Adding a read-only `evictionProbeSkipCount()` method preserves compatibility. |
| Fold storage probe modeling into `RuntimeLoss.tla` or `TurnCommit.tla` | Explodes existing model state spaces and violates the directed-model architecture of `docs/formal/session-orchestration/`. |

## Compatibility and Risks

| Surface | Compatibility |
|---|---|
| SDK exports, `sweepIdleSessions` return type, event shapes, blob keys, metadata | Unchanged (`evictionProbeSkipCount()` is purely additive). |
| Live Azure Storage Blob and test fakes | Live Azure returns 404 with `details.errorCode: "BlobNotFound"`; fakes without `getProperties` throw `TypeError` (updated in PR `#499`). |
| Outage and drain behavior | Clean unmarked folders wait on disk; marked and blocked dirty/cut folders still reclaim locally without probing. |

- Public SDK exports, method signatures, `sweepIdleSessions` return type (`Promise<number>`), event types, blob naming, and stored metadata formats stay unchanged.
- `SessionManager.evictionProbeSkipCount()` is purely additive.
- Live Azure Storage Blob returns HTTP 404 with `details.errorCode: "BlobNotFound"` for missing blobs, so empty-store behavior is preserved.
- Any unit test fake `containerClient` that omits `getProperties` throws `TypeError` instead of falling through to legacy upload. All three such fakes in this repository were updated in PR `#499` under the owner relaxation below.
- During a storage outage, clean unmarked idle sessions remain on disk (with warm handles and workspaces untouched) until a later sweep succeeds. Marked folders and dirty or cut unmarked folders (`_legacyPublishBlocker`) still reclaim locally and release workspaces with zero storage probes.
- During `gracefulShutdown` (`sweepIdleSessions(1)`), a failed probe leaves a clean unmarked folder on disk. If disk is ephemeral and no up-to-date legacy blob exists, that local state is lost on exit.
- Re-checking `_drainKeepsCut` after the probe preserves cut-session protection when a drain starts mid-probe.

## Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` (PR `#499`, already in base `waldemort/rule-relaxed-batch-2026-12`) | Three existing tests in `packages/sdk/test/local/blob-store.test.js` used fake blob clients without `getProperties`, which previously passed only because `dehydrate` swallowed `TypeError`. | `packages/sdk/test/local/blob-store.test.js` lines 31-51, 85-96, and 115-133: added `getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }`. Zero assertions changed. | Approved by Affan Dar on 2026-12-11 (PST) for items 1 and 2 of `#317`. |
| `existing-test-edit` (this stacked PR, item 3) | Authorized only if an existing test pinned the old `sweepIdleSessions` fail-open probe behavior. None did, so zero existing tests are edited in this PR. | None in this PR (new regression tests only). | Approved by Affan Dar on 2026-12-12 (PST) in the Blackfinger session that started this run. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `dehydrate` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:237-331` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `checkpoint` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:387-454` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Epoch-0 blob name mapping and `isBlobNotFound` in `headSnapshot` | `pilotswarm` | `packages/sdk/src/blob-store.ts:601-603`, `packages/sdk/src/blob-store.ts:626-635`, `packages/sdk/src/blob-store.ts:1250-1253` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Versioned CAS `commitSnapshot` (`ifMatch` / `ifNoneMatch`) | `pilotswarm` | `packages/sdk/src/blob-store.ts:642-766` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `hydrateSnapshot` and legacy `hydrate` | `pilotswarm` | `packages/sdk/src/blob-store.ts:337-381`, `packages/sdk/src/blob-store.ts:768-814` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `sweepIdleSessions` pre-probe blocker check and fail-closed probe skip | `pilotswarm` | `packages/sdk/src/session-manager.ts:2689-2795`, `packages/sdk/src/session-manager.ts:5176-5178` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| `_legacyPublishBlocker`, `dehydrate`, `_dehydrateUnlocked`, `checkpoint` | `pilotswarm` | `packages/sdk/src/session-manager.ts:4495-4764`, `packages/sdk/src/session-manager.ts:5130-5144` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Idle and drain sweep callers in worker | `pilotswarm` | `packages/sdk/src/worker.ts:1363-1376`, `packages/sdk/src/worker.ts:1575-1585` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Store-wins preamble and `SnapshotConflictError` unpublish handling | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:298-374`, `packages/sdk/src/session-lifecycle.ts:481-585` | `c953b0eb996ba73319e79bfc1d63e6531ce73349` |
| Existing fake blob clients updated in PR `#499` | `pilotswarm` | `packages/sdk/test/local/blob-store.test.js:31-51`, `packages/sdk/test/local/blob-store.test.js:85-96`, `packages/sdk/test/local/blob-store.test.js:115-133` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
