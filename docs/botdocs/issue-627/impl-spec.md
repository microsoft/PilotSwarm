# Implementation spec: shared blob-name classifier for Resource Manager tools (issue 627)

The product change touches one file, `packages/sdk/src/resourcemgr-tools.ts`, plus one new unit test file.

## Files

| File | Change |
|---|---|
| `packages/sdk/src/resourcemgr-tools.ts` | Add `BlobClassification` and `classifyBlobName`; call it from `get_storage_stats` and `purge_orphaned_blobs`; skip metadata, pinned artifacts, and embedded-suffix states on nomination; dispatch each delete call only for the kinds present. |
| `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs` | New unit tests using a fake `ContainerClient` and the real `SessionBlobStore`. |

## Steps

1. Write `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs` covering all required cases.
2. Build the SDK and run the new test file on unchanged code. Confirm every regression test fails for the expected reason.
3. Add `BlobClassification` and `classifyBlobName(name)` at module scope in `packages/sdk/src/resourcemgr-tools.ts`:

   ```ts
   export type BlobClassification =
       | { kind: "sessionState"; sessionId: string; statsSessionId?: string }
       | { kind: "metadata"; sessionId: string; statsSessionId?: string }
       | { kind: "epochSnapshot"; sessionId: string }
       | { kind: "artifact"; sessionId: string }
       | { kind: "other" };

   export function classifyBlobName(name: string): BlobClassification {
       if (name.startsWith("artifacts/")) {
           const rest = name.slice("artifacts/".length);
           const slash = rest.indexOf("/");
           return slash > 0 ? { kind: "artifact", sessionId: rest.slice(0, slash) } : { kind: "other" };
       }
       if (name.includes("/")) return { kind: "other" };
       if (name.endsWith(".tar.gz")) {
           const sessionId = name.slice(0, -".tar.gz".length);
           if (!sessionId) return { kind: "other" };
           const statsSessionId = name.replace(".tar.gz", "");
           return statsSessionId !== sessionId
               ? { kind: "sessionState", sessionId, statsSessionId }
               : { kind: "sessionState", sessionId };
       }
       if (name.endsWith(".meta.json")) {
           const sessionId = name.slice(0, -".meta.json".length);
           if (!sessionId) return { kind: "other" };
           const statsSessionId = name.replace(".meta.json", "");
           return statsSessionId !== sessionId
               ? { kind: "metadata", sessionId, statsSessionId }
               : { kind: "metadata", sessionId };
       }
       if (name.endsWith(".tar.br")) {
           const dotE = name.indexOf(".e");
           const candidate = dotE > 0 ? name.slice(0, dotE) : "";
           if (candidate && parseEpochSnapshotName(candidate, name)) {
               return { kind: "epochSnapshot", sessionId: candidate };
           }
       }
       return { kind: "other" };
   }
   ```

4. Update `get_storage_stats` to classify each blob via `classifyBlobName(blob.name)`:
   - Record `statsSessionId ?? sessionId` in `stats.sessionIds` when `kind !== "other"`.
   - Count `artifact` under `artifacts`, `sessionState` and `epochSnapshot` under `sessionState`, `metadata` under `metadata`, and `other` under `other`.
5. Update `purge_orphaned_blobs` to list blobs with `{ includeMetadata: true }` and classify each via `classifyBlobName(blob.name)`. Skip `other`, `metadata`, embedded-suffix `sessionState`, and pinned `artifact`, and record per-kind sets `stateSessionIds`, `epochSessionIds`, and `artifactSessionIds`.
6. In the `purge_orphaned_blobs` deletion loop, call `deleteAllEpochs(sessionId)` if in `epochSessionIds`, else `delete(sessionId)` if in `stateSessionIds`, and call `deleteArtifacts(sessionId)` only if in `artifactSessionIds`.
7. Keep `packages/sdk/src/index.ts`, `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-store.ts`, and every tool description and response shape untouched.
8. Build the SDK and run all targeted tests listed in `test-spec.md`.

## Classification contract

| Blob name | `classifyBlobName` | `get_storage_stats` bucket | Delete candidate? |
|---|---|---|---|
| `s1.tar.gz` | `{ kind: "sessionState", sessionId: "s1" }` | `sessionState` | Yes (`s1`) |
| `s1.meta.json` | `{ kind: "metadata", sessionId: "s1" }` | `metadata` | No (deleted alongside `s1.tar.gz` when `s1` is nominated) |
| `s1.e2.tar.br` | `{ kind: "epochSnapshot", sessionId: "s1" }` | `sessionState` | Yes (`s1`) |
| `foo.example.e1.tar.br` | `{ kind: "other" }` | `other` | No |
| `artifacts/s1/backup.tar.gz` | `{ kind: "artifact", sessionId: "s1" }` | `artifacts` | Yes (`s1`, only when unpinned) |
| `artifacts/s1/x.e1.tar.br` | `{ kind: "artifact", sessionId: "s1" }` | `artifacts` | Yes (`s1`, only when unpinned) |
| `artifacts/s1/` | `{ kind: "artifact", sessionId: "s1" }` | `artifacts` | Yes (`s1`, only when unpinned) |
| `artifacts/s1` | `{ kind: "other" }` | `other` | No |
| `artifacts/s1.tar.gz` | `{ kind: "other" }` | `other` | No |
| `reports/monthly.tar.gz` | `{ kind: "other" }` | `other` | No |
| `reports/x.e1.tar.br` | `{ kind: "other" }` | `other` | No |
| `s1.e1.weird.tar.br` | `{ kind: "other" }` | `other` | No |
| `.tar.gz` | `{ kind: "other" }` | `other` | No |
