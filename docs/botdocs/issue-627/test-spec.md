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
Tests 1 to 7 invoke `purge_orphaned_blobs`, test 8 invokes `get_storage_stats` (plus `purge_orphaned_blobs` on embedded-suffix IDs), and test 9 calls `classifyBlobName` directly.

| # | Handler / target | Test case | Behavior on `origin/main` (before fix) | Expected after fix |
|---|---|---|---|---|
| 1 | `purge_orphaned_blobs` | Live session with `s-live.tar.gz`, `s-live.meta.json`, and artifacts `report.md`, `backup.tar.gz` (pinned), `other.tar.gz` (unpinned), `x.e1.tar.br`. Calls `confirm: true`. | FAILS at confirm (`orphansDeleted` 3, not 0): deletes `backup.tar.gz`, `other.tar.gz`, and `x.e1.tar.br`. | PASSES: all six blobs remain. |
| 2 | `purge_orphaned_blobs` | Orphan session `s-dead` (`.tar.gz` + `.meta.json`), standalone `s-meta-only.meta.json`, and artifact-only `gone` (`gone.meta.json` + unpinned `artifacts/gone/backup.tar.gz`). Calls dry run and `confirm: true`. | FAILS at dry run (`origin/main` lists fake `artifacts/gone/backup` instead of `gone`). | PASSES: `s-dead` pair and `artifacts/gone/backup.tar.gz` are deleted; both `s-meta-only.meta.json` and `gone.meta.json` stay. |
| 3 | `purge_orphaned_blobs` | Epoch snapshots `s-dead.e1.tar.br`, `s-dead.e2.v3.tar.br` (orphan) and `s-live.e1.tar.br` (live). Calls `confirm: true`. | PASSES (guards existing behavior). | PASSES: orphan epoch snapshots are deleted; live one stays. |
| 4 | `purge_orphaned_blobs` | Gone session `s-gone` with unpinned (`notes.md`, `temp.tar.gz`, `scratch.e1.tar.br`) and pinned (`keep.md`, `deliverable.tar.gz`, `pinned.e1.tar.br`) artifacts. Runs a second dry run and confirm, plus a pinned-only gone session. | FAILS at confirm (`orphansDeleted` 6, not 1): deletes pinned `deliverable.tar.gz`, `pinned.e1.tar.br`, and `sess-pinned-only/backup.tar.gz`. | PASSES: unpinned artifacts are deleted; pinned stay; second dry run and confirm find zero orphans; pinned-only gone session has zero candidates. |
| 5 | `purge_orphaned_blobs` | Unknown folders `reports/monthly.tar.gz`, `reports/x.e1.tar.br`, `future/sub/a.tar.gz`, `future/sub/a.meta.json`. Calls `confirm: true`. | FAILS at confirm (`orphansDeleted` 3, not 0): deletes `reports/monthly.tar.gz`, `reports/x.e1.tar.br`, and `future/sub/a.tar.gz`. | PASSES: all four blobs stay untouched. |
| 6 | `purge_orphaned_blobs` | Mixed container dry run versus `confirm: true` (live session, orphan state, orphan epoch, gone-session unpinned and pinned-only artifacts, unknown-folder `.tar.gz`). | FAILS at dry run (`orphanCount` 7, not 3): lists fake `artifacts/...` and `reports/...` IDs before reaching confirm. | PASSES: dry run `orphanIds` matches the exact session IDs purged on `confirm: true`, and a follow-up dry run returns 0. |
| 7 | `purge_orphaned_blobs` | Orphans `s1` and `foo.example` sharing prefixes with `other` blobs (`artifacts/s1`, `artifacts/s1.tar.gz`, `s1.e1.weird.tar.br`, `s1.tar.br`, `reports/s1.tar.gz`, `foo.example.e1.tar.br`) plus unpinned `artifacts/s1/`. | FAILS at dry run (`origin/main` strips `.tar.gz` and lists fake IDs `artifacts/s1` and `reports/s1`); confirm also deletes `foo.example.e1.tar.br`. | PASSES: no deleted blob classifies as `other`; every `other` blob (including `foo.example.e1.tar.br`) survives. |
| 8 | `get_storage_stats` + `purge_orphaned_blobs` | Counts and sizes across existing shapes, unknown-folder blobs, dotted `.e` ID `foo.example.e1.tar.br`, and paired embedded-suffix IDs `job.tar.gz.old` and `job.meta.json.old` (plus purge non-deletion check). | FAILS on unknown-folder counts (`reports/*.tar.gz`, `.tar.br`, `.meta.json`); dotted `.e` and embedded-suffix pairs match `origin/main`. | PASSES: all existing shapes (including dotted `.e` and embedded suffixes) keep exact `origin/main` stats; unknown folders count as `other`; purge never uses misattributed IDs. |
| 9 | `classifyBlobName` | Direct edge cases: empty prefixes, malformed `artifacts/` paths, exact `artifacts/s1/` marker, dotted ID with `.e`, unparseable `.tar.br`, nested folders. | FAILS: `classifyBlobName` is undefined on `origin/main`. | PASSES: every shape matches `get_storage_stats` and cleanup deletion boundaries. |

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
