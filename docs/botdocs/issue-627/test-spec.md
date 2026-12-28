# Test spec: shared blob-name classifier for Resource Manager tools (issue 627)

All commands run on a Linux dev box with Node 24.
Before running tests, unset ambient `PG*` and `AZURE_*` variables.
No Azure service or real model is needed.

The unit tests import compiled output from `packages/sdk/dist`, so build the SDK first:

```bash
npm run build --workspace=pilotswarm-sdk
```

## New unit tests

File: `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs`.

Tests construct a real `SessionBlobStore` backed by an in-memory fake `ContainerClient` supporting `listBlobsFlat({ prefix, includeMetadata })` and `getBlockBlobClient(name).deleteIfExists()`.
Every test invokes the real `purge_orphaned_blobs` and `get_storage_stats` handlers from `createResourceManagerTools`.

| # | Test case | Expected on `origin/main` (before fix) | Expected after fix |
|---|---|---|---|
| 1 | Live session with `s-live.tar.gz`, `s-live.meta.json`, and artifacts `report.md`, `backup.tar.gz` (pinned), `other.tar.gz` (unpinned), `x.e1.tar.br`. Run `purge_orphaned_blobs` with `confirm: true`. | FAILS: deletes `backup.tar.gz`, `other.tar.gz`, and `x.e1.tar.br`. | PASSES: all six blobs remain. |
| 2 | Orphan session with `s-dead.tar.gz` and `s-dead.meta.json` (plus a metadata-only orphan `s-meta-only.meta.json`). Run `confirm: true`. | FAILS on `s-meta-only.meta.json` (not nominated); `s-dead` pair passes. | PASSES: both `s-dead` blobs and `s-meta-only.meta.json` are deleted. |
| 3 | Epoch snapshots `s-dead.e1.tar.br` (orphan) and `s-live.e1.tar.br` (live). Run `confirm: true`. | PASSES (guards existing behavior). | PASSES: orphan epoch snapshot is deleted; live one stays. |
| 4 | Artifacts of a gone session `s-gone`: `notes.md` (unpinned), `temp.tar.gz` (unpinned), `keep.md` (pinned), `deliverable.tar.gz` (pinned), `x.e1.tar.br` (pinned). Run `confirm: true`. | FAILS: deletes pinned `deliverable.tar.gz` and pinned `x.e1.tar.br`. | PASSES: unpinned artifacts are deleted; all pinned artifacts stay. |
| 5 | Files in unknown folders: `reports/monthly.tar.gz`, `reports/x.e1.tar.br`, `future/sub/a.meta.json`. Run `confirm: true`. | FAILS: deletes `reports/monthly.tar.gz` and `reports/x.e1.tar.br`. | PASSES: all unknown-folder files stay. |
| 6 | Dry run versus `confirm: true` on a mixed container (live session, orphan state, orphan epoch, gone-session artifacts, unknown folder `.tar.gz`). | FAILS: dry run names fake `artifacts/...` and `reports/...` IDs. | PASSES: dry run `orphanIds` matches the exact session IDs deleted on `confirm: true`. |
| 7 | `get_storage_stats` counts and sizes on existing blob shapes plus unknown-folder `.tar.gz` and `.tar.br`. | FAILS on unknown-folder blobs (counted as `sessionState` and orphans). | PASSES: existing shapes keep exact counts; unknown folders count as `other` with zero bogus orphans. |
| 8 | Direct `classifyBlobName` edge cases: empty prefixes (`.tar.gz`, `.meta.json`), malformed `artifacts/` entries, unparseable `.tar.br`, nested folders. | N/A (helper added by fix; verified after implementation). | PASSES: every malformed or slash-containing non-artifact name returns `other`. |

Run command:

```bash
cd packages/sdk && node --test test/unit/resourcemgr-blob-cleanup.test.mjs
```

## Existing tests that cover the touched code

| File | Covers |
|---|---|
| `packages/sdk/test/local/resourcemgr-tools.test.js` | Resource Manager tool registration and `get_database_stats`. |
| `packages/sdk/test/unit/epoch-store.test.mjs` | `parseEpochSnapshotName` and epoch blob naming invariants. |
| `packages/sdk/test/unit/workflow-tool-executor.test.mjs` | Resource Manager tool names in workflow policy. |
| `packages/sdk/test/unit/reserved-tool-names.test.mjs` | Built-in tool name registry. |

Run commands:

```bash
cd packages/sdk && node --test test/unit/epoch-store.test.mjs test/unit/workflow-tool-executor.test.mjs test/unit/reserved-tool-names.test.mjs
cd packages/sdk && npx vitest run test/local/resourcemgr-tools.test.js
```
