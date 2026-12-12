# Implementation Report: Fail-Closed Snapshot Probe in Blob Store

Status: Implemented and Reviewed · Base: `microsoft/PilotSwarm@03c00d0d3` · Issue: Part of `#317`

## Summary

This change implements items 1 and 2 of `#317` in `packages/sdk/src/blob-store.ts`.
`SessionBlobStore.dehydrate` and `SessionBlobStore.checkpoint` now fail closed when `headSnapshot` throws, keeping local files intact instead of running an unconditional legacy upload.
`SessionBlobStore.headSnapshot` now treats HTTP 404 as absent only when the Azure error code (`details.errorCode` or `code`) is `BlobNotFound`.

## What Changed and Why

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/blob-store.ts` | Added private `isBlobNotFound(error)` helper checking `error?.statusCode === 404 && String(error?.details?.errorCode \|\| error?.code \|\| "") === "BlobNotFound"`. | Matches `@azure/storage-blob` `RestError` (`details.errorCode`) and synthetic test errors (`code`), rejecting bare or `ContainerNotFound` 404s. |
| `packages/sdk/src/blob-store.ts` | Narrowed `headSnapshot` catch from `error?.statusCode === 404` to `isBlobNotFound(error)`. | Prevents proxy, gateway, or missing-container 404 responses from looking like an empty snapshot slot. |
| `packages/sdk/src/blob-store.ts` | Rethrew `probeErr` and updated the warning log in `dehydrate` and `checkpoint`. | Stops transient HEAD failures (503, timeouts, connection resets) from overwriting an epoch-0 versioned head with stale local files. |
| `packages/sdk/test/local/blob-store.test.js` | Added four fail-closed regression tests; added `getProperties` 404 `BlobNotFound` stubs to three existing fake blob clients. | Verifies fail-closed behavior on 503, timeout, non-`BlobNotFound` 404, and recovery; keeps the three existing legacy upload tests working without changing any assertion. |
| `docs/botdocs/issue-317/*.md` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. | Documents the bug, fix, test plan, compatibility checks, and review outcome. |

## Deviations From Specs

- During TDD Red, test 3 (`treats a 404 without BlobNotFound as an unknown probe failure`) also added a fourth negative case (`{ statusCode: 503, code: "BlobNotFound" }`). `impl-spec.md` and `test-spec.md` were updated after review round 1 so all three documents match the test verbatim.
- No product code or test code deviated from `design-spec.md` or `impl-spec.md`.

## Test Results

All targeted checks ran in `/workspace/tasks/pilotswarm-issue-317` with ambient `PG*` and `AZURE_*` variables unset.

### TDD Red (Before Product Fix)

| Command | Result | Detail |
|---|---|---|
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)` | `6 passed, 4 failed` | All four new regression tests failed for the expected pre-fix reasons (resolved and uploaded on 503/timeout; returned absent on bare 404). |

### TDD Green and Post-Merge Verification

| Command | Result | Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc` and `tsc --noEmit` exited 0. |
| `(cd packages/sdk && node ../../node_modules/vitest/vitest.mjs run test/local/blob-store.test.js)` | Passed | `10 passed, 0 failed` (6 existing + 4 new tests). |
| `(cd packages/sdk && node --test test/unit/blob-store-mi-flag.test.mjs)` | Passed | `19 passed, 0 failed`. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3,297` indexed files; `0` findings. |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| Round 1 | Approved (`0` blockers, `3` minor) | 1. **Drain sweep retry trade-off (`design-spec.md`):** Updated Compatibility and Risks to note that `gracefulShutdown` (`sweepIdleSessions(1)`) does not retry. Unmarked legacy-only folders failing probes during drain are lost on exit.<br>2. **Missing fourth negative case in docs (`test-spec.md`, `impl-spec.md`):** Added `{ statusCode: 503, code: "BlobNotFound" }` to `impl-spec.md` step 1 and `test-spec.md` row 3.<br>3. **`fs.rmSync` inside `dehydrate` probe `try` block (`blob-store.ts`):** Reviewer noted the new behavior is strictly safer and requires no code change in this PR; recorded as a minor follow-up below. |

## Compatibility

- No public SDK export, method signature, configuration option, event shape, blob name, metadata format, SQL migration, or orchestration version changed.
- `CHANGELOG.md` was not edited.
- Existing test edits were restricted strictly to the owner-approved `existing-test-edit` relaxation below; zero assertions, expected values, or fixtures were modified or removed.

### Rules Relaxed for This Change

| Rule | Why Needed | Exact Files and Edits | Approval |
|---|---|---|---|
| `existing-test-edit` | Three existing tests in `packages/sdk/test/local/blob-store.test.js` pass fake blob clients with no `getProperties` method. They previously passed only because `dehydrate` swallowed `TypeError: blob.getProperties is not a function` and fell through to legacy upload. | `packages/sdk/test/local/blob-store.test.js` lines 31–51, 85–96, and 115–133: add `async getProperties()` throwing `{ statusCode: 404, code: "BlobNotFound" }` to each of the three fake blob clients. Zero assertions changed or removed. | Approved by Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this run. Scope limited to items 1 and 2 of `#317` in `packages/sdk/src/blob-store.ts`; issue `#317` stays open (`Part of #317`). |

### Verification Commands and Exact Edited Test Lines

Commands run to verify test-folder changes:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test/
```

Exact additions inside existing tests in `packages/sdk/test/local/blob-store.test.js` (0 lines deleted; 18 lines added across three fake clients, 6 identical lines each at hunks `@@ -32,4 +32,10 @@`, `@@ -86,4 +92,10 @@`, and `@@ -116,4 +128,10 @@`):

```js
                    async getProperties() {
                        throw Object.assign(new Error("BlobNotFound"), {
                            statusCode: 404,
                            code: "BlobNotFound",
                        });
                    },
```

The remaining 244 added lines (`@@ -229,3 +247,247 @@`) append the four new regression tests at the end of `describe("SessionBlobStore", ...)`.

## Changelog entry

- **Blob store fail-closed snapshot probe (Part of `#317`).** `SessionBlobStore.dehydrate()` and `SessionBlobStore.checkpoint()` now rethrow snapshot probe errors and keep local files instead of uploading. `SessionBlobStore.headSnapshot()` now treats HTTP 404 as absent only when the Azure error code is `BlobNotFound`.

## Follow-ups

1. Fix the fail-open `probeSnapshot(sessionId).catch(() => null)` in `SessionManager.sweepIdleSessions` (`packages/sdk/src/session-manager.ts`) alongside a TLA+ model of eviction state transitions. Issue `#317` remains open for this work.
2. Consider making legacy `dehydrate` and `checkpoint` blob uploads conditional (`ifMatch` or `ifNoneMatch: "*"`) to close the probe-to-upload race (`#317` item 4).
3. Optionally narrow the `try` block in `SessionBlobStore.dehydrate` so a local `fs.rmSync(sessionDir)` failure logs as a local-release error, not a probe failure.
