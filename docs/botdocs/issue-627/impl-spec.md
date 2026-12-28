# Implementation spec: shared blob-name classifier for Resource Manager tools (issue 627)

The product change touches one file, `packages/sdk/src/resourcemgr-tools.ts`, plus one new unit test file.

## Files

| File | Change |
|---|---|
| `packages/sdk/src/resourcemgr-tools.ts` | Add `BlobClassification` and `classifyBlobName`; call it from `get_storage_stats` and `purge_orphaned_blobs`. |
| `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs` | New unit tests using a fake `ContainerClient` and the real `SessionBlobStore`. |

## Steps

1. Write `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs` covering all required cases.
2. Build the SDK and run the new test file on unchanged code. Confirm every regression test fails for the expected reason.
3. Add `BlobClassification` and `classifyBlobName(name)` at module scope in `packages/sdk/src/resourcemgr-tools.ts`:

   ```ts
   export type BlobClassification =
       | { kind: "sessionState"; sessionId: string }
       | { kind: "metadata"; sessionId: string }
       | { kind: "epochSnapshot"; sessionId: string }
       | { kind: "artifact"; sessionId: string }
       | { kind: "other" };

   export function classifyBlobName(name: string): BlobClassification {
       if (name.startsWith("artifacts/")) {
           const rest = name.slice("artifacts/".length);
           const slash = rest.indexOf("/");
           if (slash > 0 && slash < rest.length - 1) {
               return { kind: "artifact", sessionId: rest.slice(0, slash) };
           }
           return { kind: "other" };
       }
       if (name.includes("/")) {
           return { kind: "other" };
       }
       if (name.endsWith(".tar.gz")) {
           const sessionId = name.slice(0, -".tar.gz".length);
           return sessionId ? { kind: "sessionState", sessionId } : { kind: "other" };
       }
       if (name.endsWith(".meta.json")) {
           const sessionId = name.slice(0, -".meta.json".length);
           return sessionId ? { kind: "metadata", sessionId } : { kind: "other" };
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
   - `artifact`: increment `byType.artifacts`, add `sessionId`.
   - `sessionState` or `epochSnapshot`: increment `byType.sessionState`, add `sessionId`.
   - `metadata`: increment `byType.metadata`, add `sessionId`.
   - `other`: increment `byType.other`.
5. Update `purge_orphaned_blobs` to classify each blob via `classifyBlobName(blob.name)` and add `sessionId` only when `kind !== "other"`.
6. Keep `packages/sdk/src/index.ts`, `packages/sdk/src/blob-store.ts`, `packages/sdk/src/session-store.ts`, and every tool description and response shape untouched.
7. Build the SDK and run all targeted tests listed in `test-spec.md`.

## Classification contract

| Blob name | `classifyBlobName` | `get_storage_stats` bucket | Delete candidate? |
|---|---|---|---|
| `s1.tar.gz` | `{ kind: "sessionState", sessionId: "s1" }` | `sessionState` | Yes (`s1`) |
| `s1.meta.json` | `{ kind: "metadata", sessionId: "s1" }` | `metadata` | Yes (`s1`) |
| `s1.e2.tar.br` | `{ kind: "epochSnapshot", sessionId: "s1" }` | `sessionState` | Yes (`s1`) |
| `artifacts/s1/backup.tar.gz` | `{ kind: "artifact", sessionId: "s1" }` | `artifacts` | Yes (`s1`, respects pin) |
| `artifacts/s1/x.e1.tar.br` | `{ kind: "artifact", sessionId: "s1" }` | `artifacts` | Yes (`s1`, respects pin) |
| `reports/monthly.tar.gz` | `{ kind: "other" }` | `other` | No |
| `reports/x.e1.tar.br` | `{ kind: "other" }` | `other` | No |
| `artifacts/stray.tar.gz` | `{ kind: "other" }` | `other` | No |
| `.tar.gz` | `{ kind: "other" }` | `other` | No |
