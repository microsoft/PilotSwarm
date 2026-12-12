# Design Spec: Fail-Closed Snapshot Probe in Blob Store

Status: Proposed · Base: `microsoft/PilotSwarm@03c00d0d3` · Issue: Part of `#317`

## Summary

A transient storage error during a snapshot check lets a stale worker overwrite a committed session snapshot with older local files.
When that happens, the session loses its newest turns and silently rolls back on the next turn.
This fix fails closed on unknown snapshot check errors, keeps local files intact, and treats HTTP 404 as absent only for missing blobs.

## Background

The Azure Blob session store archives local session folders to blob storage and restores them on another worker.
Modern sessions commit versioned snapshots with metadata counters, while legacy eviction and checkpoint paths still upload unversioned archives to the same epoch-0 blob name.

| Term | Meaning |
|---|---|
| `headSnapshot` | Reads properties of the session's snapshot blob (`<sessionId>.tar.gz` for epoch 0) to detect whether a versioned snapshot exists. |
| `dehydrate` | Legacy path that archives a local session folder, uploads it, and removes the local folder. |
| `checkpoint` | Legacy path that archives and uploads a local session folder without removing it. |
| Versioned head | A snapshot blob carrying `psver >= 1`, `psturnkey`, and `pssha` metadata from a committed turn. |
| `BlobNotFound` | The Azure Blob Storage error code that proves a 404 response means the target blob does not exist. |

## Repro

Session `s-317` runs turn 1 on Worker A, whose first commit fails and leaves an unmarked local folder on disk.
The retry runs on Worker B and commits version 1 (`psver: "1"`, `psturnkey: "t1"`) to `s-317.tar.gz`.
Later, Worker A evicts its stale local folder while Azure Storage throttles HEAD requests with HTTP 503.

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A calls `checkpoint("s-317")`. `headSnapshot` gets HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | `checkpoint` catches the 503, logs a warning, and uploads the stale folder anyway. | Legacy (`version=0`, stale) | Stale, unmarked copy |
| 3 | Worker A calls `dehydrate("s-317")`. `headSnapshot` sees a legacy blob (`version=0`). | Legacy (`version=0`, stale) | Stale, unmarked copy |
| 4 | `dehydrate` uploads the stale folder again and deletes Worker A's folder. | Legacy (`version=0`, stale) | Deleted |
| 5 | Worker B finishes turn 2 (`baseVersion=1`) and tries to commit. Store head is `version=0`, so commit hits `SnapshotConflictError`. | Legacy (`version=0`, stale) | Deleted |

The caller observes a warning log and a `session.snapshot_unpublished` event on Worker B.
On the next turn, the preamble hydrates the stale legacy blob and silently rolls the session back.

## Why It Happens

Both legacy upload methods probe the remote blob first so they do not overwrite a versioned snapshot.
However, both methods catch every probe error, log a warning, and fall straight through to an unconditional upload.
Epoch 0 uses `<sessionId>.tar.gz` for both legacy uploads and versioned commits.
That upload replaces the committed blob and strips its `psver`, `psturnkey`, and `pssha` metadata.

In addition, `headSnapshot` treats every HTTP 404 response as a missing blob.
A proxy 404, a misrouted endpoint 404, or a `ContainerNotFound` 404 returns `{ exists: false, version: 0 }` instead of throwing.
That false "absent" result bypasses the fence even before the catch block runs.

Exact code locations appear in the Source References table below.

## The Fix

If `headSnapshot` throws, `dehydrate` and `checkpoint` must log a warning, keep local files untouched, and rethrow the error without uploading.
`headSnapshot` must return `{ exists: false, version: 0 }` on HTTP 404 only when the error code (`details.errorCode` or `code`) is `BlobNotFound`.

### Same Repro With the Fix (HTTP 503)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| Earlier | Worker B commits turn 1 (`t1`) as version 1. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 1 | Worker A calls `checkpoint("s-317")`. `headSnapshot` gets HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** `checkpoint` logs a warning, uploads nothing, and rethrows HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | Worker A calls `dehydrate("s-317")`. `headSnapshot` gets HTTP 503. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 4 | **Changed:** `dehydrate` logs a warning, uploads nothing, keeps the folder, and rethrows HTTP 503. | Versioned (`psver=1`, `t1`) | Preserved for retry |
| 5 | Worker B commits turn 2 (`baseVersion=1`) as version 2. Later, once storage recovers, Worker A's retry sees `psver=2` and drops its local folder without uploading. | Versioned (`psver=2`, `t2`) | Reclaimed safely |

### Second Path With the Fix (Non-`BlobNotFound` HTTP 404)

| Step | What happens | Store head (`s-317.tar.gz`) | Worker A local folder |
|---|---|---|---|
| 1 | Worker A calls `dehydrate("s-317")`. A gateway returns HTTP 404 with no error code (or `ContainerNotFound`). | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 2 | **Changed:** `headSnapshot` checks `isBlobNotFound(error)`, sees `false`, and rethrows the 404 error. | Versioned (`psver=1`, `t1`) | Stale, unmarked copy |
| 3 | **Changed:** `dehydrate` logs a warning, makes no upload, keeps the local folder, and rethrows the 404 error. | Versioned (`psver=1`, `t1`) | Preserved for retry |

## What the Fix Does Not Cover

| Remaining Case | Concrete Example | Status |
|---|---|---|
| Eviction sweep probe swallowing in `sweepIdleSessions` | `SessionManager.sweepIdleSessions` still calls `probeSnapshot(sessionId).catch(() => null)` on an unmarked folder, so a probe failure still enters legacy dehydrate (where the store fence now stops the upload). | Deferred to a follow-up that includes a TLA+ model of eviction states. Issue `#317` stays open. |
| Probe-to-upload race on legacy writes | Worker A probes `BlobNotFound`, then Worker B commits version 1 before Worker A's unconditional `uploadFile` lands. | Out of scope for this scoped change; tracked as follow-up (conditional legacy upload with `ifMatch` / `ifNoneMatch`). |
| Non-snapshot 404 checks in `SessionBlobStore` | `statArtifact` and `getSnapshotSizeBytes` still check `statusCode === 404` without `BlobNotFound`. | Out of scope; those paths are read-only and cannot overwrite committed snapshots. |

## Rejected Alternatives

| Alternative | Why Rejected |
|---|---|
| Swallow probe error and return without uploading | Hides the storage failure from callers (`SessionManager` retries and eviction accounting) and makes callers think dehydration succeeded. |
| Fix `sweepIdleSessions` in this PR | Changing eviction state transitions requires a TLA+ model under repository quality gates and was explicitly deferred by the owner. |
| Add conditional `ifMatch`/`ifNoneMatch` to legacy uploads now | Exceeds the owner-approved scope for this PR (items 1 and 2 of `#317` only). |
| Check only `error.code === "BlobNotFound"` | Real `@azure/storage-blob` `RestError` objects place the service error code in `error.details.errorCode`, while `error.code` may be `"RestError"` or absent. Checking `error?.details?.errorCode \|\| error?.code` matches `isArtifactCreateConflict`. |

## Compatibility and Risks

- Public SDK exports, method signatures, event types, blob naming, and stored metadata formats stay unchanged.
- Callers invoking `dehydrate` or `checkpoint` during a storage outage now receive the rejected probe error instead of a silent unconditional upload. The idle sweep retries on its next cycle. The pod drain sweep (`gracefulShutdown` calling `sweepIdleSessions(1)`) does not retry. An unmarked legacy-only folder whose probes fail during drain stays on disk and is lost on pod exit. That fail-closed trade-off is intentional to protect versioned snapshots.
- Any unit test fake `containerClient` that omits `getProperties` will now throw `TypeError` instead of falling through to legacy upload. All such fakes in this repository are updated under the owner relaxation below.
- Live Azure Storage Blob returns `statusCode: 404` with `details.errorCode: "BlobNotFound"` for missing blobs, so empty-store behavior is preserved.

## Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` | Three existing tests in `packages/sdk/test/local/blob-store.test.js` pass fake blob clients with no `getProperties` method. They previously passed only because `dehydrate` swallowed `TypeError: blob.getProperties is not a function` and fell through to legacy upload. | `packages/sdk/test/local/blob-store.test.js` lines 31–51, 85–96, and 115–133: add `async getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }` to each of the three fake blob clients. Zero assertions changed or removed. | Approved by Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this run. Scope limited to items 1 and 2 of `#317` in `packages/sdk/src/blob-store.ts`; issue `#317` stays open (`Part of #317`). |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `dehydrate` fail-open probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:249-264`, `packages/sdk/src/blob-store.ts:300`, `packages/sdk/src/blob-store.ts:315` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `checkpoint` fail-open probe catch and legacy upload | `pilotswarm` | `packages/sdk/src/blob-store.ts:397-411`, `packages/sdk/src/blob-store.ts:430` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Epoch-0 blob name mapping (`<sessionId>.tar.gz`) | `pilotswarm` | `packages/sdk/src/blob-store.ts:599-601` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `headSnapshot` blanket HTTP 404 handling | `pilotswarm` | `packages/sdk/src/blob-store.ts:624-633` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Existing Azure error code extraction helper (`isArtifactCreateConflict`) | `pilotswarm` | `packages/sdk/src/blob-store.ts:1248-1252` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Deferred eviction sweep `probeSnapshot(...).catch(() => null)` | `pilotswarm` | `packages/sdk/src/session-manager.ts:2750-2766` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Store-wins `SnapshotConflictError` unpublish handling | `pilotswarm` | `packages/sdk/src/session-lifecycle.ts:564-578` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Existing fake blob clients missing `getProperties` | `pilotswarm` | `packages/sdk/test/local/blob-store.test.js:31-51`, `packages/sdk/test/local/blob-store.test.js:85-96`, `packages/sdk/test/local/blob-store.test.js:115-133` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
