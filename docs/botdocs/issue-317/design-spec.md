# Design Spec: Fail-Closed Snapshot Probe and Eviction Sweep

Status: Proposed · Stacked on: `waldemort/rule-relaxed-batch-2026-12` (PR `#505`, `80526dcd3`) · Issue: Fixes `#317`

## Summary

A transient storage error during a snapshot check lets a stale worker overwrite a committed session snapshot with older local files.
When that happens, the session loses its newest turns and silently rolls back on the next turn.
This fix fails closed on unknown snapshot checks in the blob store and idle sweep. A new formal model verifies the protocol across two workers.

## Background

The session store archives local session folders to Azure Blob Storage and restores them on another worker.
Modern turns commit versioned snapshots with conditional writes, while legacy eviction and checkpoint paths still upload unversioned archives to the same epoch-0 blob name.
The idle eviction sweep and drain sweep reclaim old local folders without waking the orchestration.

| Term | Meaning |
|---|---|
| `headSnapshot` / `probeSnapshot` | Reads blob properties of `<sessionId>.tar.gz` to tell whether the store head is absent, legacy, or versioned. |
| `dehydrate` / `checkpoint` | Legacy store paths that upload an unversioned archive; `dehydrate` also removes the local folder. |
| `sweepIdleSessions` | Reclaims idle or draining local folders; deletes marked folders and probes unmarked ones before legacy dehydrate. |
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
PR `#499` (already in the base branch `waldemort/rule-relaxed-batch-2026-12`) fixed the first two defects in the blob store.
This stacked change finishes item 3 in the session manager and adds the formal model.

Exact code locations appear in the Source References table below.

## The Fix

If `headSnapshot` throws, `dehydrate` and `checkpoint` log a warning, keep local files untouched, and rethrow without uploading (PR `#499`).
`headSnapshot` returns absent on HTTP 404 only when the Azure error code is `BlobNotFound` (PR `#499`).
If `probeSnapshot` throws in `sweepIdleSessions` for an unmarked folder, the sweep skips that session before teardown. It keeps the local folder and candidate entry, counts the skip, and logs a warning trace.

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
| 1 | Worker A runs `sweepIdleSessions` on an unmarked folder. A gateway returns HTTP 404 with no error code (or `ContainerNotFound`). | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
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

#### Overwrite Trace Found by the Model in Mode `main`

The model checker reproduces the `#317` overwrite automatically in mode `main` without forcing the steps:

| Step | Plain-English Event | Store Head After Step |
|---|---|---|
| 1 | Store starts with legacy content `1`. Worker `w1` hydrates it into an unmarked local folder. | `legacy` (content `1`) |
| 2 | Worker `w2` runs turn 1, probes the legacy head, and commits version 1 with conditional `ifMatch`. | `versioned` (v1, content `2`) |
| 3 | Worker `w1` runs the idle sweep on its stale unmarked folder. The probe fails, and mode `main` swallows the failure. | `versioned` (v1, content `2`) |
| 4 | Worker `w1` enters legacy dehydrate. The `checkpoint` probe fails, and mode `main` uploads stale content `1` anyway. | `legacy` (v0, content `1` — v1 lost) |

In mode `pr499`, the store head stays safe, but the sweep still fails the skip invariant because it enters legacy dehydrate after the failed probe.
In mode `fix`, every safety invariant holds across all reachable interleavings.

## What the Fix Does Not Cover

| Remaining Case | Concrete Example | Status |
|---|---|---|
| Probe-to-upload race on legacy writes | Worker A probes `BlobNotFound` (succeeds), then Worker B commits version 1 before Worker A unconditional `uploadFile` lands. | Out of scope for `#317` items 1-3; tracked as optional item 4 (conditional legacy upload with `ifMatch` / `ifNoneMatch`). Not modeled as a concurrent legacy race in `SnapshotStore.tla`. |
| Permanent storage outage (design limit) | Every probe fails forever. No commit and no legacy upload lands while storage is down; local folders remain on disk. | Intentional fail-closed design limit; verified with a dedicated witness in `SnapshotStore.tla`. |
| Legacy-only folder during worker drain with failed probes (design limit) | A pre-protocol legacy session has no copy in blob storage, its probe fails during `gracefulShutdown`, and the pod exits with ephemeral disk. | Intentional fail-closed trade-off to protect versioned snapshots; verified with a dedicated witness in `SnapshotStore.tla`. |
| Non-snapshot 404 checks in `SessionBlobStore` | `statArtifact` and `getSnapshotSizeBytes` still treat HTTP 404 broadly. | Out of scope; those paths are read-only and cannot overwrite committed snapshots. |
| Multi-epoch chains, multi-session interference, and wall-clock eviction timers | Epoch `>= 1` blobs use separate keys (`<id>.e<n>.tar.br`), and idle eviction runs on `evictAfterMs`. | Outside `SnapshotStore.tla` scope; epoch `>= 1` already throws before any legacy upload in `blob-store.ts`. |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Keep `probeSnapshot(...).catch(() => null)` in `sweepIdleSessions` and rely only on `blob-store.ts` | Still disconnects warm handles, releases workspaces, triggers redundant failing `checkpoint` and `dehydrate` probes, and fails open on any custom store without the blob fence. |
| Delete the unmarked local folder when `probeSnapshot` fails | Destroys the only copy of a legacy-only session during a transient storage error. |
| Change `sweepIdleSessions` return type to `{ reclaimed, skipped }` | Breaks existing callers and tests that expect `Promise<number>`. Adding a read-only `evictionProbeSkipCount()` method preserves full compatibility. |
| Fold storage probe modeling into `RuntimeLoss.tla` or `TurnCommit.tla` | Explodes the state space of existing models and violates the directed-model architecture of `docs/formal/session-orchestration/`. |

## Compatibility and Risks

- Public SDK exports, method signatures, `sweepIdleSessions` return type (`Promise<number>`), event types, blob naming, and stored metadata formats stay unchanged.
- `SessionManager.evictionProbeSkipCount()` is purely additive.
- During a storage outage, unmarked idle sessions remain on local disk until a later sweep succeeds. Marked sessions (`committedMarker` present) still reclaim locally with zero storage probes.
- During `gracefulShutdown` (`sweepIdleSessions(1)`), a probe failure leaves an unmarked folder on disk; if the pod disk is ephemeral and the session was legacy-only with no blob copy, that local state is lost on exit.
- Probing before warm-handle disconnect avoids disconnecting idle sessions during transient probe errors. Re-checking `_drainKeepsCut` after the probe keeps cut sessions when drain starts mid-probe.

## Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` (PR `#499`, already in base `waldemort/rule-relaxed-batch-2026-12`) | Three existing tests in `packages/sdk/test/local/blob-store.test.js` used fake blob clients without `getProperties`, which previously passed only because `dehydrate` swallowed `TypeError`. | `packages/sdk/test/local/blob-store.test.js` lines 31-51, 85-96, and 115-133: added `getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }`. Zero assertions changed. | Approved by Affan Dar on 2026-12-11 (PST) for items 1 and 2 of `#317`. |
| `existing-test-edit` (this stacked PR, item 3) | Authorized only if an existing test pinned the old `sweepIdleSessions` fail-open probe behavior. None did, so zero existing tests are edited in this PR. | None in this PR (new regression tests only). | Approved by Affan Dar on 2026-12-12 (PST) in the Blackfinger session that started this run. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `dehydrate` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:249-265`, `packages/sdk/src/blob-store.ts:301` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `checkpoint` fail-closed probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:398-413`, `packages/sdk/src/blob-store.ts:432` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Epoch-0 blob name mapping and `isBlobNotFound` in `headSnapshot` | `pilotswarm` | `packages/sdk/src/blob-store.ts:601-603`, `packages/sdk/src/blob-store.ts:626-635` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Versioned CAS `commitSnapshot` (`ifMatch` / `ifNoneMatch`) | `pilotswarm` | `packages/sdk/src/blob-store.ts:642-766` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `hydrateSnapshot` and legacy `hydrate` | `pilotswarm` | `packages/sdk/src/blob-store.ts:337-381`, `packages/sdk/src/blob-store.ts:768-814` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| `sweepIdleSessions` fail-open `probeSnapshot(...).catch(() => null)` | `pilotswarm` | `packages/sdk/src/session-manager.ts:2687-2780` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Idle and drain sweep callers in worker | `pilotswarm` | `packages/sdk/src/worker.ts:1363-1376`, `packages/sdk/src/worker.ts:1575-1584` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
| Store-wins preamble and `SnapshotConflictError` unpublish handling | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:298-374`, `packages/sdk/src/session-lifecycle.ts:481-585` | `80526dcd3721fa049a7b1c21d7fd9f533da3ba5e` |
