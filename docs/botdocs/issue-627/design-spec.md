# Design spec: classify blob names once for storage stats and orphan cleanup (issue 627)

Status: implemented.
Base: `origin/main` at `f46e801aaf`.

## (a) Summary

Unreferenced-blob cleanup deletes artifacts ending in `.tar.gz` or shaped like `x.e1.tar.br`, even for live sessions and pinned files.
It also deletes `.tar.gz` and `.tar.br` files placed in unknown folders.
The fix shares one pure blob-name classifier between cleanup and storage stats so names containing `/` never match saved state, metadata, or epoch snapshots.

## (b) Background

PilotSwarm stores dehydrated session state, metadata, epoch snapshots, and session artifacts in one Azure Blob Storage container.
The Resource Manager exposes two tools over that container.
One reports storage counts by blob type, and the other deletes blobs whose session is missing from the catalog.

| Name | Meaning |
|---|---|
| `purge_orphaned_blobs` | Resource Manager tool that lists container blobs, finds session IDs missing from the catalog, and deletes their blobs when `confirm` is `true`. |
| `get_storage_stats` | Resource Manager tool that counts container blobs by type (`sessionState`, `metadata`, `artifacts`, `other`) and counts orphaned session IDs. |
| `classifyBlobName` | New pure function that classifies one blob name into `sessionState`, `metadata`, `epochSnapshot`, `artifact`, or `other`. |
| `deleteAllEpochs` | Store method that deletes `<id>.tar.gz`, `<id>.meta.json`, and every `<id>.e<N>[.v<M>].tar.br` blob for a session ID. |
| `deleteArtifacts` | Store method that deletes blobs under `artifacts/<id>/` while keeping any blob whose metadata marks `pinned` as `"1"`. |

## (c) Repro

Session `sess-live` exists in the catalog.
The container holds its saved state (`sess-live.tar.gz`), its metadata (`sess-live.meta.json`), and three artifacts under `artifacts/sess-live/`: `report.md`, `backup.tar.gz` (pinned), and `x.e1.tar.br` (pinned).
The container also holds `reports/monthly.tar.gz` in a non-artifact folder.
An operator calls `purge_orphaned_blobs` with `confirm: true`.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | The tool lists all blobs in the container. | Six blobs are scanned. |
| 2 | It checks `.tar.gz` first on `artifacts/sess-live/backup.tar.gz`. | Adds fake session ID `artifacts/sess-live/backup`. |
| 3 | It checks `.tar.br` before `artifacts/` on `artifacts/sess-live/x.e1.tar.br`. | `parseEpochSnapshotName` accepts `artifacts/sess-live/x` and adds it. |
| 4 | It checks `.tar.gz` on `reports/monthly.tar.gz`. | Adds fake session ID `reports/monthly`. |
| 5 | It compares candidate IDs against the catalog (`sess-live`). | All three fake IDs count as orphans. |
| 6 | It calls `deleteAllEpochs` for each fake ID. | Deletes `backup.tar.gz`, `x.e1.tar.br`, and `reports/monthly.tar.gz`. |

The operator observes that three live or unrelated files are permanently deleted.
Pinned metadata never ran because `deleteAllEpochs` bypasses `deleteArtifacts`.
Only `sess-live.tar.gz`, `sess-live.meta.json`, and `artifacts/sess-live/report.md` remain.

## (d) Why it happens

Two bugs combine in `purge_orphaned_blobs`, and one of them also affects `get_storage_stats`.

First, `purge_orphaned_blobs` checks suffix endings before folder prefixes.
It tests `.tar.gz` first, `.tar.br` second, and `artifacts/` last.
Because an artifact path such as `artifacts/sess-live/backup.tar.gz` ends in `.tar.gz`, cleanup strips `.tar.gz` and treats the entire folder path as a session ID.

Second, neither tool rejects `/` in root-level blob shapes, and `parseEpochSnapshotName` accepts `/` inside its `sessionId` argument.
On `origin/main`, an artifact named `artifacts/sess-live/x.e1.tar.br` enters the `.tar.br` branch before `artifacts/`.
Cleanup slices up to `.e` and passes `candidate = "artifacts/sess-live/x"` to `parseEpochSnapshotName`.
That parser escapes the candidate and matches `^<escaped>\.e(\d+)\.(?:v(\d+)\.)?tar\.br$`, which returns `{ epoch: 1, kind: "tar" }`.
Cleanup then calls `deleteAllEpochs("artifacts/sess-live/x")`, which lists prefix `artifacts/sess-live/x.e`, matches the same parser again, and deletes `artifacts/sess-live/x.e1.tar.br`.
The same happens for `reports/monthly.tar.gz` and `reports/x.e1.tar.br` in any unknown folder.
In `get_storage_stats`, `artifacts/` runs first so artifact paths are counted right, but unknown folders such as `reports/monthly.tar.gz` are miscounted as `sessionState` and orphaned sessions.

Third, `purge_orphaned_blobs` lists blobs without metadata.
A gone session whose only remaining blobs are pinned artifacts is still nominated on dry run, even though `deleteArtifacts` leaves pinned blobs intact.

| Blob name on `origin/main` | `purge_orphaned_blobs` | `get_storage_stats` |
|---|---|---|
| `artifacts/sess-live/backup.tar.gz` | Fake session `artifacts/sess-live/backup` (deleted) | `artifacts` (`sess-live`) |
| `artifacts/sess-live/x.e1.tar.br` | Fake session `artifacts/sess-live/x` (deleted) | `artifacts` (`sess-live`) |
| `reports/monthly.tar.gz` | Fake session `reports/monthly` (deleted) | `sessionState` (`reports/monthly`) |
| `reports/x.e1.tar.br` | Fake session `reports/x` (deleted) | `sessionState` (`reports/x`) |
| `artifacts/sess-gone/keep.md` (pinned only) | Nominated on dry run; zero blobs deleted | `artifacts` (`sess-gone`) |

The Source References table at the end lists every file and line.

## (e) The fix

One pure function, `classifyBlobName(name)`, classifies every blob name once for both `get_storage_stats` and `purge_orphaned_blobs`.
A name containing `/` can only be an `artifact` (under `artifacts/<sessionId>/`) or `other`; it is never `sessionState`, `metadata`, or `epochSnapshot`.

The exact rules of `classifyBlobName(name)` preserve `get_storage_stats` on every existing name while staying aligned with cleanup deletion:

| Condition | Result |
|---|---|
| Starts with `artifacts/` and has a non-empty `<sessionId>` followed by `/` | `{ kind: "artifact", sessionId }` |
| Contains `/` (any other folder, `artifacts/`, `artifacts//...`, or `artifacts/<name>` with no second `/`) | `{ kind: "other" }` |
| Ends with `.tar.gz` with non-empty prefix | `{ kind: "sessionState", sessionId }` |
| Ends with `.meta.json` with non-empty prefix | `{ kind: "metadata", sessionId }` |
| Ends with `.tar.br`, has first `.e` at index `> 0`, and `parseEpochSnapshotName(candidate, name)` succeeds | `{ kind: "epochSnapshot", sessionId: candidate }` |
| Anything else | `{ kind: "other" }` |

`purge_orphaned_blobs` lists blobs with `includeMetadata: true`.
Only `sessionState` (without an embedded `.tar.gz`), `epochSnapshot`, and unpinned `artifact` (`blob.metadata?.pinned !== "1"`) nominate a session for deletion.
Both `other` and standalone `metadata` blobs never nominate a session.
Live sessions, pinned artifacts, unknown-folder files, embedded-suffix states, and unpaired `.meta.json` blobs are never deleted.
During deletion, it tracks which kinds nominated each orphan: `epochSnapshot` runs `deleteAllEpochs(sessionId)`, `sessionState` runs `delete(sessionId)` (removing both `<id>.tar.gz` and `<id>.meta.json`), and `artifact` runs `deleteArtifacts(sessionId)`.
An artifact-only candidate runs only `deleteArtifacts(sessionId)`, so an unpaired `<id>.meta.json` stays untouched.
Because a classified `epochSnapshot` cannot have `.e` inside its `sessionId`, no blob classified as `other` can ever be deleted.
`get_storage_stats` maps `artifact` to `artifacts`, `sessionState` and `epochSnapshot` to `sessionState`, `metadata` to `metadata`, and `other` to `other`.
When a session ID embeds `.tar.gz` or `.meta.json`, `classifyBlobName` sets optional `statsSessionId` to `name.replace(suffix, "")`.
`get_storage_stats` uses `statsSessionId` to keep `origin/main` attribution, while cleanup skips that blob.

The same repro with the fix. Bold marks each step that differs.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | The tool lists all blobs with metadata. | Six blobs are scanned. |
| 2 | **`classifyBlobName` checks `artifacts/` on `artifacts/sess-live/backup.tar.gz`.** | `{ kind: "artifact", sessionId: "sess-live" }`; skipped because pinned. |
| 3 | **`classifyBlobName` checks `artifacts/` on `artifacts/sess-live/x.e1.tar.br`.** | `{ kind: "artifact", sessionId: "sess-live" }`; skipped because pinned. |
| 4 | **`classifyBlobName` sees `/` in `reports/monthly.tar.gz`.** | `{ kind: "other" }`. Not a delete candidate. |
| 5 | **It compares candidate IDs (`sess-live`) against the catalog (`sess-live`).** | Zero orphans found. |
| 6 | **No delete call runs.** | All six blobs remain untouched. |

Second trace: a deleted session `sess-gone` has unpinned `notes.md`, unpinned `temp.tar.gz`, and pinned `deliverable.tar.gz`.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | `classifyBlobName` classifies all three as `{ kind: "artifact", sessionId: "sess-gone" }`. | Unpinned blobs nominate `sess-gone`; pinned `deliverable.tar.gz` is skipped. |
| 2 | `sess-gone` is absent from the catalog. | Dry run returns `orphanIds: ["sess-gone"]`. |
| 3 | `confirm: true` calls only `deleteArtifacts("sess-gone")`. | `notes.md` and `temp.tar.gz` are deleted. Pinned `deliverable.tar.gz` stays. |
| 4 | A second dry run scans the remaining container. | Only pinned `deliverable.tar.gz` remains, so `orphanCount` is `0` and `orphanIds` is `[]`. |

## (f) What the fix does not cover

| Case | Example |
|---|---|
| Standalone `.meta.json` without a saved state | `sess-meta-only.meta.json` without `sess-meta-only.tar.gz` stays untouched, even when `artifacts/sess-meta-only/backup.tar.gz` is purged. |
| Session IDs embedding `.tar.gz` or `.meta.json` | `job.tar.gz.old.tar.gz` keeps `origin/main` stats attribution via `statsSessionId` and is skipped during cleanup nomination. |
| Epoch snapshots whose session ID contains `.e` | `foo.example.e1.tar.br` still classifies as `other` (matching `origin/main` `get_storage_stats`) and is never deleted by `purge_orphaned_blobs`, even if `foo.example.tar.gz` is purged. |
| Approximate `blobsDeleted` counter | `purge_orphaned_blobs` adds 2 only after `delete` or `deleteAllEpochs` runs; epoch chains stay uncounted, and artifact-only orphans contribute only `deleteArtifacts`'s count. |
| Approximate `orphanedSizeMB` in `get_storage_stats` | `get_storage_stats` estimates orphaned size from average state and metadata sizes rather than summing each orphaned blob. |
| Resource Manager instructions, cleanup schedule, and `purge_old_events` | Out of scope; no further fault was found in `purge_old_events`. |

## (g) Rejected alternatives

| Alternative | Why it was rejected |
|---|---|
| Reorder the `if` branches in `purge_orphaned_blobs` only | Leaves two duplicate parsers that can drift again, and still deletes `.tar.gz` or `.tar.br` files in unknown folders like `reports/`. |
| Split `.tar.br` at `lastIndexOf(".e")` | Changes `get_storage_stats` counts on `origin/main` for existing dotted session IDs containing `.e`, such as `foo.example.e1.tar.br`. |
| Reject `/` inside `parseEpochSnapshotName` in `session-store.ts` | Does not protect `.tar.gz` or `.meta.json` names, and requires editing a second file outside the scoped module. |
| Reject `/` inside `SessionBlobStore.delete` / `deleteAllEpochs` | Masks misclassified candidates downstream instead of stopping bogus orphan IDs in dry runs and storage stats; brief also keeps `blob-store.ts` unchanged. |
| Require a non-empty filename after `artifacts/<id>/` in `classifyBlobName` | `deleteArtifacts(id)` deletes every unpinned blob matching prefix `artifacts/<id>/`, including an exact `artifacts/<id>/` marker. Matching the store prefix keeps `other` disjoint from deleted blobs without changing `blob-store.ts`. |

## (h) Compatibility and risks

| Topic | Effect |
|---|---|
| Tool names, arguments, and answer shapes | Unchanged for both `purge_orphaned_blobs` and `get_storage_stats`. |
| `get_storage_stats` counts for existing blob names | Unchanged for `<id>.tar.gz`, `<id>.meta.json`, `<id>.e<N>[.v<M>].tar.br`, dotted `.e` IDs (`foo.example.e1.tar.br`), IDs embedding `.tar.gz` or `.meta.json`, `artifacts/<id>/...`, and root-level `other` blobs. Unknown folders ending in `.tar.gz`, `.meta.json`, or `.tar.br` now count as `other`. |
| Orphaned `.meta.json` without `.tar.gz` | Stays untouched as on `origin/main`, including when an artifact-only candidate for that ID runs `deleteArtifacts`. |
| Pinned-only gone sessions | No longer nominated on dry run or counted as deleted on `confirm: true`. |
| `SessionBlobStore` methods (`pin`, `deleteArtifacts`, `deleteAllEpochs`) | Unchanged. |
| Embedded suffix handling | `sessionId` uses trailing `slice`; when an ID embeds `.tar.gz` or `.meta.json`, optional `statsSessionId` preserves `origin/main` stats while cleanup skips the ambiguous blob. |

### What this adds

- Internal module exports in `packages/sdk/src/resourcemgr-tools.ts`: `classifyBlobName` and type `BlobClassification` (with optional `statsSessionId` on `sessionState` and `metadata` for embedded-suffix stats parity). Not re-exported from `packages/sdk/src/index.ts`.
- `purge_orphaned_blobs` now passes `{ includeMetadata: true }` on its existing `listBlobsFlat` call so pinned artifacts are excluded from nomination. This adds blob metadata to the listing response; it does not add a per-blob storage request.
- No new tool, argument, response field, flag, event, or stored column.

Quality gates: no formal model covers `resourcemgr-tools.ts`, and no prompt or model-visible schema changes.

## (i) Rules relaxed for this change

None.

## Source References

All lines are on `origin/main` `f46e801aaf`.

| Claim | Where |
|---|---|
| `get_storage_stats` checks `artifacts/` first, then `.tar.gz`, `.meta.json`, and `.tar.br` (first `.e`) without a `/` check. | `packages/sdk/src/resourcemgr-tools.ts:184-220` |
| `purge_orphaned_blobs` lists blobs without metadata, checks `.tar.gz` first, `.tar.br` second, and `artifacts/` last, and skips `.meta.json`. | `packages/sdk/src/resourcemgr-tools.ts:458-474` |
| `purge_orphaned_blobs` calls `deleteAllEpochs` and `deleteArtifacts` for each orphan ID. | `packages/sdk/src/resourcemgr-tools.ts:505-510` |
| `parseEpochSnapshotName` matches escaped `sessionId` verbatim and accepts `/` inside it. | `packages/sdk/src/session-store.ts:532-548` |
| `epochSnapshotBlobName` writes `<sessionId>.e<epoch>.tar.br`. | `packages/sdk/src/blob-store.ts:89-91` |
| `SessionBlobStore.delete` deletes `<sessionId>.tar.gz` and `<sessionId>.meta.json`. | `packages/sdk/src/blob-store.ts:611-636` |
| `SessionBlobStore.deleteAllEpochs` lists `<sessionId>.e` and deletes every match from `parseEpochSnapshotName`. | `packages/sdk/src/blob-store.ts:643-657` |
| `SessionBlobStore.artifactBlobPath` writes `artifacts/<sessionId>/<safe>`. | `packages/sdk/src/blob-store.ts:898-902` |
| `SessionBlobStore.deleteArtifacts` lists prefix `artifacts/<sessionId>/` and preserves blobs with metadata `pinned === "1"`. | `packages/sdk/src/blob-store.ts:1166-1175` |
| `PilotSwarmClient.createSession` accepts a caller-supplied `sessionId`. | `packages/sdk/src/client.ts:225,290` |
