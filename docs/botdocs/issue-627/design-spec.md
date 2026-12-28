# Design spec: classify blob names once for storage stats and orphan cleanup (issue 627)

Status: proposed.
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

Third, `purge_orphaned_blobs` omits `.meta.json`, whereas `get_storage_stats` counts `<id>.meta.json` under `metadata`.
A leftover `<id>.meta.json` without a `.tar.gz` is reported as an orphan by stats, yet cleanup ignores it.

| Blob name on `origin/main` | `purge_orphaned_blobs` | `get_storage_stats` |
|---|---|---|
| `artifacts/sess-live/backup.tar.gz` | Fake session `artifacts/sess-live/backup` (deleted) | `artifacts` (`sess-live`) |
| `artifacts/sess-live/x.e1.tar.br` | Fake session `artifacts/sess-live/x` (deleted) | `artifacts` (`sess-live`) |
| `reports/monthly.tar.gz` | Fake session `reports/monthly` (deleted) | `sessionState` (`reports/monthly`) |
| `reports/x.e1.tar.br` | Fake session `reports/x` (deleted) | `sessionState` (`reports/x`) |
| `sess-dead.meta.json` (no `.tar.gz`) | Ignored | `metadata` (`sess-dead`) |

The Source References table at the end lists every file and line.

## (e) The fix

One pure function, `classifyBlobName(name)`, classifies every blob name once for both `get_storage_stats` and `purge_orphaned_blobs`.
A name containing `/` can only be an `artifact` (when shaped `artifacts/<sessionId>/<filename>` with non-empty segments) or `other`; it is never `sessionState`, `metadata`, or `epochSnapshot`.

The exact rules of `classifyBlobName(name)`:

| Condition | Result |
|---|---|
| Starts with `artifacts/` and has non-empty `<sessionId>` and `<filename>` after the second `/` | `{ kind: "artifact", sessionId }` |
| Contains `/` (any other folder, or malformed `artifacts/` entry) | `{ kind: "other" }` |
| Ends with `.tar.gz` with non-empty prefix | `{ kind: "sessionState", sessionId }` |
| Ends with `.meta.json` with non-empty prefix | `{ kind: "metadata", sessionId }` |
| Ends with `.tar.br`, has `.e` at index `> 0`, and `parseEpochSnapshotName(candidate, name)` succeeds | `{ kind: "epochSnapshot", sessionId: candidate }` |
| Anything else | `{ kind: "other" }` |

`purge_orphaned_blobs` adds `classified.sessionId` to its candidate set only when `classified.kind !== "other"`.
`get_storage_stats` maps `artifact` to `artifacts`, `sessionState` and `epochSnapshot` to `sessionState`, `metadata` to `metadata`, and `other` to `other`.

The same repro with the fix. Bold marks each step that differs.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | The tool lists all blobs in the container. | Six blobs are scanned. |
| 2 | **`classifyBlobName` checks `artifacts/` on `artifacts/sess-live/backup.tar.gz`.** | `{ kind: "artifact", sessionId: "sess-live" }`. |
| 3 | **`classifyBlobName` checks `artifacts/` on `artifacts/sess-live/x.e1.tar.br`.** | `{ kind: "artifact", sessionId: "sess-live" }`. |
| 4 | **`classifyBlobName` sees `/` in `reports/monthly.tar.gz`.** | `{ kind: "other" }`. Not a delete candidate. |
| 5 | **It compares candidate IDs (`sess-live`) against the catalog (`sess-live`).** | Zero orphans found. |
| 6 | **No delete call runs.** | All six blobs remain untouched. |

Second trace: a deleted session `sess-gone` has an unpinned artifact `notes.md`, an unpinned `temp.tar.gz`, and a pinned `deliverable.tar.gz`.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | `classifyBlobName` classifies all three under `artifacts/sess-gone/`. | All three yield `{ kind: "artifact", sessionId: "sess-gone" }`. |
| 2 | `sess-gone` is absent from the catalog. | `orphanIds` is `["sess-gone"]`. |
| 3 | Dry run returns `orphanIds: ["sess-gone"]`. | Matches what `confirm: true` targets. |
| 4 | `confirm: true` calls `deleteAllEpochs("sess-gone")` and `deleteArtifacts("sess-gone")`. | `notes.md` and `temp.tar.gz` are deleted. Pinned `deliverable.tar.gz` stays. |

## (f) What the fix does not cover

| Case | Example |
|---|---|
| Gone session with only pinned artifacts | If `sess-gone` holds only pinned `keep.md`, dry run still lists `sess-gone` in `orphanIds`. `confirm: true` deletes zero blobs because `deleteArtifacts` skips pinned files. |
| Approximate `blobsDeleted` counter | `purge_orphaned_blobs` adds 2 per orphan for legacy state plus `deleteArtifacts` count; epoch chains remain uncounted. |
| Approximate `orphanedSizeMB` in `get_storage_stats` | `get_storage_stats` estimates orphaned size from average state and metadata sizes rather than summing each orphaned blob. |
| Resource Manager instructions, cleanup schedule, and `purge_old_events` | Out of scope; no further fault was found in `purge_old_events`. |

## (g) Rejected alternatives

| Alternative | Why it was rejected |
|---|---|
| Reorder the `if` branches in `purge_orphaned_blobs` only | Leaves two duplicate parsers that can drift again, and still deletes `.tar.gz` or `.tar.br` files in unknown folders like `reports/`. |
| Reject `/` inside `parseEpochSnapshotName` in `session-store.ts` | Does not protect `.tar.gz` or `.meta.json` names, and requires editing a second file outside the scoped module. |
| Reject `/` inside `SessionBlobStore.delete` / `deleteAllEpochs` | Masks misclassified candidates downstream instead of stopping bogus orphan IDs in dry runs and storage stats; brief also keeps `blob-store.ts` unchanged. |

## (h) Compatibility and risks

| Topic | Effect |
|---|---|
| Tool names, arguments, and answer shapes | Unchanged for both `purge_orphaned_blobs` and `get_storage_stats`. |
| `get_storage_stats` counts for existing blob names | Identical for `<id>.tar.gz`, `<id>.meta.json`, `<id>.e<N>[.v<M>].tar.br`, `artifacts/<id>/<file>`, and root-level other blobs. Files under unknown folders ending in `.tar.gz`, `.meta.json`, or `.tar.br` now count as `other` instead of bogus sessions. |
| Orphaned `.meta.json` without `.tar.gz` | Now nominated and removed by `purge_orphaned_blobs`, matching `get_storage_stats` and the tool description. |
| `SessionBlobStore` methods (`pin`, `deleteArtifacts`, `deleteAllEpochs`) | Unchanged. |
| Suffix stripping | Uses `slice(0, -suffix.length)` instead of `replace(suffix, "")`, preventing accidental stripping of an earlier occurrence in a name. |

### What this adds

- Internal module exports in `packages/sdk/src/resourcemgr-tools.ts`: `classifyBlobName` and type `BlobClassification`. Not re-exported from `packages/sdk/src/index.ts`.
- No new tool, argument, response field, flag, event, or stored column.

Quality gates: no formal model covers `resourcemgr-tools.ts`, and no prompt or model-visible schema changes.

## (i) Rules relaxed for this change

None.

## Source References

All lines are on `origin/main` `f46e801aaf`.

| Claim | Where |
|---|---|
| `get_storage_stats` checks `artifacts/` first, then `.tar.gz`, `.meta.json`, and `.tar.br` without a `/` check. | `packages/sdk/src/resourcemgr-tools.ts:184-220` |
| `purge_orphaned_blobs` checks `.tar.gz` first, `.tar.br` second, and `artifacts/` last, and skips `.meta.json`. | `packages/sdk/src/resourcemgr-tools.ts:458-474` |
| `purge_orphaned_blobs` calls `deleteAllEpochs` and `deleteArtifacts` for each orphan ID. | `packages/sdk/src/resourcemgr-tools.ts:505-510` |
| `parseEpochSnapshotName` matches escaped `sessionId` verbatim and accepts `/` inside it. | `packages/sdk/src/session-store.ts:532-548` |
| `epochSnapshotBlobName` writes `<sessionId>.e<epoch>.tar.br`. | `packages/sdk/src/blob-store.ts:89-91` |
| `SessionBlobStore.delete` deletes `<sessionId>.tar.gz` and `<sessionId>.meta.json`. | `packages/sdk/src/blob-store.ts:611-636` |
| `SessionBlobStore.deleteAllEpochs` lists `<sessionId>.e` and deletes every match from `parseEpochSnapshotName`. | `packages/sdk/src/blob-store.ts:643-657` |
| `SessionBlobStore.artifactBlobPath` writes `artifacts/<sessionId>/<safe>`. | `packages/sdk/src/blob-store.ts:898-902` |
| `SessionBlobStore.deleteArtifacts` preserves blobs with metadata `pinned === "1"`. | `packages/sdk/src/blob-store.ts:1166-1175` |
