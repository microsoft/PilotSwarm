# Test Spec: Fail-Closed Snapshot Probe in Blob Store

Status: Proposed · Base: `microsoft/PilotSwarm@03c00d0d3` · Issue: Part of `#317`

## Summary

This test plan covers the fail-closed snapshot probe fix in `packages/sdk/src/blob-store.ts`.
It runs targeted local Vitest tests, existing SDK unit tests, TypeScript build and lint checks, and the repository privacy check.
Every new regression test must fail before the product fix and pass after the fix.

## Environment Setup

Run all commands on the assigned builder pod inside `/workspace/tasks/pilotswarm-issue-317` with ambient `PG*` and `AZURE_*` variables unset:

```bash
source /workspace/env.sh
cd /workspace/tasks/pilotswarm-issue-317
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
```

## New Regression Tests

All four new tests live in `packages/sdk/test/local/blob-store.test.js`.

| # | Test Name | Setup | Expected Before Fix (Red) | Expected After Fix (Green) |
|---|---|---|---|---|
| 1 | `fails closed in dehydrate when the snapshot probe rejects` | Valid local session layout; `getProperties` rejects with `{ statusCode: 503, code: "ServerBusy" }`. | Fails: `dehydrate` resolves, uploads tar + meta, and deletes local dir. | Passes: rejects with the 503 error, zero uploads, local dir and files remain intact. |
| 2 | `fails closed in checkpoint when the snapshot probe rejects` | Valid local session layout; `getProperties` rejects with `{ code: "ETIMEDOUT" }`. | Fails: `checkpoint` resolves and uploads tar + meta. | Passes: rejects with the timeout error, zero uploads, local dir and files remain intact. |
| 3 | `treats a 404 without BlobNotFound as an unknown probe failure` | Valid local session layout; `getProperties` rejects with bare `{ statusCode: 404 }`, `{ statusCode: 404, code: "ContainerNotFound" }`, `{ statusCode: 404, details: { errorCode: "ContainerNotFound" } }`, and `{ statusCode: 503, code: "BlobNotFound" }`; also checks `{ statusCode: 404, code: "BlobNotFound" }` and `{ statusCode: 404, code: "RestError", details: { errorCode: "BlobNotFound" } }`. | Fails: `probeSnapshot` returns `{ exists: false, version: 0 }` and `dehydrate`/`checkpoint` upload on bare 404. | Passes: unknown 404s and non-404 `BlobNotFound` reject in `probeSnapshot`, `dehydrate`, and `checkpoint` with zero uploads and preserved local dir; `BlobNotFound` 404s return `{ exists: false, version: 0 }`. |
| 4 | `preserves a versioned snapshot across a transient probe failure until recovery` | Valid local session layout; `getProperties` rejects with HTTP 503 on first calls, then resolves with `{ metadata: { psver: "2", psturnkey: "t2" }, etag: "\"e2\"" }`. | Fails: first `checkpoint` / `dehydrate` overwrites store and removes local dir. | Passes: 503 calls reject with zero uploads and local dir intact; recovery `checkpoint` skips upload, and recovery `dehydrate` skips upload and removes local dir. |

## Existing Test Files Covering Touched Code

| File | Coverage | Notes |
|---|---|---|
| `packages/sdk/test/local/blob-store.test.js` | Six existing `SessionBlobStore` tests (dehydrate current layout, missing layout rejection, legacy `events.jsonl` layout, artifact `If-None-Match` conflicts, artifact 409 preservation, managed-identity SAS refusal). | Three fake blob clients receive a `getProperties` 404 `BlobNotFound` stub under the owner's `existing-test-edit` relaxation. No assertions change. |
| `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | Nineteen unit tests covering `createSessionBlobStore` and `SessionBlobStore` factory wiring. | Runs against built `packages/sdk/dist/blob-store.js`; unchanged. |

## Exact Test Commands

```bash
# 1. Build and typecheck pilotswarm-sdk
npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk

# 2. Targeted SessionBlobStore tests (6 existing + 4 new = 10 tests)
(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)

# 3. Existing SessionBlobStore factory unit tests (19 tests)
(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs)

# 4. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Explicitly Excluded Suites

- Full suites, `--all-providers`, integration suites, and browser E2E suites are excluded under the targeted-testing rule.
- Live Azure Blob conformance (`snapshot-protocol-blob.test.js`) requires `.env.remote` storage credentials and is also excluded.
- `SessionManager.sweepIdleSessions` eviction tests are out of scope because `packages/sdk/src/session-manager.ts` is not modified.

## Source References

| Item | Location | Commit |
|---|---|---|
| Local blob store test file | `packages/sdk/test/local/blob-store.test.js` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Unit blob store factory test file | `packages/sdk/test/unit/blob-store-mi-flag.test.mjs` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Privacy check script | `scripts/check-repository-privacy.mjs` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
