# Implementation Spec: Fail-Closed Snapshot Probe in Blob Store

Status: Proposed · Base: `microsoft/PilotSwarm@03c00d0d3` · Issue: Part of `#317`

## Summary

This plan updates three methods and one private error helper in `packages/sdk/src/blob-store.ts`, plus unit tests in `packages/sdk/test/local/blob-store.test.js`.
No other product files, schemas, or migrations change.

## File Ownership

| File | Role | Planned Changes |
|---|---|---|
| `packages/sdk/src/blob-store.ts` | Product fix | Add `isBlobNotFound(error)`; narrow 404 check in `headSnapshot`; rethrow probe errors in `dehydrate` and `checkpoint`. |
| `packages/sdk/test/local/blob-store.test.js` | Regression tests and relaxed stubs | Add `getProperties` 404 `BlobNotFound` stub to three existing fake clients; append four new fail-closed regression tests. |

## Ordered Implementation Steps

### Step 1: Add Failing Regression Tests First (TDD Red)

Edit `packages/sdk/test/local/blob-store.test.js`:

1. Append four new `it(...)` tests inside `describe("SessionBlobStore", ...)`:
   - `dehydrate` rejects, uploads nothing, and keeps local files when `getProperties` rejects with HTTP 503.
   - `checkpoint` rejects, uploads nothing, and keeps local files when `getProperties` rejects with a timeout (`ETIMEDOUT`).
   - `probeSnapshot`, `dehydrate`, and `checkpoint` reject on non-`BlobNotFound` HTTP 404s (bare `{ statusCode: 404 }`, `{ statusCode: 404, code: "ContainerNotFound" }`, and `{ statusCode: 404, details: { errorCode: "ContainerNotFound" } }`) and on non-404 errors carrying `BlobNotFound` (`{ statusCode: 503, code: "BlobNotFound" }`). They upload nothing and keep local files. Meanwhile `{ statusCode: 404, code: "BlobNotFound" }` and `{ statusCode: 404, code: "RestError", details: { errorCode: "BlobNotFound" } }` return `{ exists: false, version: 0 }`.
   - When a versioned head (`psver: "2"`) exists and the first probe fails with HTTP 503, `checkpoint` and `dehydrate` fail closed without uploading and keep local files; once the probe recovers, `checkpoint` skips upload and `dehydrate` deletes local files without uploading.
2. Run `packages/sdk/test/local/blob-store.test.js` and verify all four new tests fail for the expected pre-fix reasons.

### Step 2: Add `isBlobNotFound` and Narrow `headSnapshot`

Edit `packages/sdk/src/blob-store.ts`:

1. Add a module-private helper beside `isArtifactCreateConflict`:

```ts
function isBlobNotFound(error: any): boolean {
    const errorCode = String(error?.details?.errorCode || error?.code || "");
    return error?.statusCode === 404 && errorCode === "BlobNotFound";
}
```

2. Update `SessionBlobStore.headSnapshot`:
   - Replace `if (error?.statusCode === 404) return { exists: false, version: 0 };` with `if (isBlobNotFound(error)) return { exists: false, version: 0 };`.
   - Any other error, including bare 404 or `ContainerNotFound` 404, continues to `throw error;`.

### Step 3: Fail Closed in `dehydrate` and `checkpoint`

Edit `packages/sdk/src/blob-store.ts`:

1. In `SessionBlobStore.dehydrate`, inside `catch (probeErr: unknown)`:
   - Change the warning message from `"dehydrate version probe failed; proceeding with legacy upload"` to `"dehydrate version probe failed; aborting legacy upload and keeping local files"`.
   - Add `throw probeErr;` immediately after logging.
   - Do not delete `sessionDir` and do not enter the archive/upload block.
2. In `SessionBlobStore.checkpoint`, inside `catch (probeErr: unknown)`:
   - Change the warning message from `"checkpoint version probe failed; proceeding with legacy upload"` to `"checkpoint version probe failed; aborting legacy upload and keeping local files"`.
   - Add `throw probeErr;` immediately after logging.
   - Do not delete `sessionDir` and do not enter the archive/upload block.

### Step 4: Add `getProperties` Stubs to Three Existing Fake Blob Clients (Relaxed Rule)

Edit `packages/sdk/test/local/blob-store.test.js` under the owner-approved `existing-test-edit` relaxation:

1. In test 1 (`archives the current session snapshot layout on dehydrate`), test 2 (`rejects when the session directory is missing the required layout`), and test 3 (`continues to accept the legacy events.jsonl snapshot layout`), add this method to each fake object returned by `getBlockBlobClient`:

```js
async getProperties() {
    throw Object.assign(new Error("BlobNotFound"), {
        statusCode: 404,
        code: "BlobNotFound",
    });
},
```

2. Leave every existing assertion, fixture file, and test expectation untouched.

### Step 5: Build, Typecheck, Privacy Check, and Verify Tests (TDD Green)

1. Rebuild and typecheck `pilotswarm-sdk`.
2. Run all targeted tests listed in `test-spec.md` and confirm every test passes with zero unexpected probe-failure warnings.
3. Run the repository privacy check (`node scripts/check-repository-privacy.mjs`).
4. Verify git diff touches only `docs/botdocs/issue-317/*`, `packages/sdk/src/blob-store.ts`, and `packages/sdk/test/local/blob-store.test.js`.

## Source References

| Target | Location | Commit |
|---|---|---|
| `SessionBlobStore.dehydrate` probe catch | `packages/sdk/src/blob-store.ts:249-264` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `SessionBlobStore.checkpoint` probe catch | `packages/sdk/src/blob-store.ts:397-411` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `SessionBlobStore.headSnapshot` 404 check | `packages/sdk/src/blob-store.ts:624-633` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `isArtifactCreateConflict` error-code helper pattern | `packages/sdk/src/blob-store.ts:1248-1252` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Three existing fake blob clients | `packages/sdk/test/local/blob-store.test.js:31-51`, `packages/sdk/test/local/blob-store.test.js:85-96`, `packages/sdk/test/local/blob-store.test.js:115-133` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
