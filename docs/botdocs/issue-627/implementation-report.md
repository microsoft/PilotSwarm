# Implementation report: shared blob-name classifier for Resource Manager tools (issue 627)

## Status

Review round 5 approved the final product code with zero blockers and two minor wording notes in `design-spec.md`, both applied.
The branch is based on `origin/main` at `f46e801aaf`.
The combine-mode F1 suite passed with zero failures (`11,776` passed, `0` failed, `67` skipped, `4` expected fail); the complete suite (including real-model tests and HorizonDB) runs once later on the combined pull request.

## What changed and why

| Area | Change | Reason |
|---|---|---|
| `packages/sdk/src/resourcemgr-tools.ts` | Added pure `classifyBlobName` and `BlobClassification`; switched both `get_storage_stats` and `purge_orphaned_blobs` to call it (`+79/-62`, `+17` net). | `purge_orphaned_blobs` checked `.tar.gz` and `.tar.br` before `artifacts/` and never rejected `/`, deleting live and pinned artifacts and unknown-folder files. |
| `packages/sdk/src/resourcemgr-tools.ts` | `purge_orphaned_blobs` passes `{ includeMetadata: true }` on its existing flat listing, skips `other`, `metadata`, embedded-suffix `sessionState`, and pinned `artifact`, and dispatches `deleteAllEpochs`, `delete`, and `deleteArtifacts` per kind present. | Prevents pinned-only deletion previews, keeps unpaired `.meta.json` intact, and guarantees no `other` blob can be deleted. |
| `packages/sdk/test/unit/resourcemgr-blob-cleanup.test.mjs` | Added 9 unit tests using a fake `ContainerClient` and the real `SessionBlobStore`. | Covers every owner-brief case, `x.e1.tar.br`, pinned-only gone sessions, prefix-sharing `other` blobs, dotted `.e` IDs, and embedded-suffix pairs. |
| `docs/botdocs/issue-627/*.md` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. | Documents the bug, fix, tests, review rounds, and gates. |

## Deviations from the specs and owner notes

- **Owner Note 1 (applied):** A leftover `.meta.json` without a saved state stays untouched, matching `origin/main`. Only `sessionState` (without embedded `.tar.gz`), `epochSnapshot`, and unpinned `artifact` nominate a session, and artifact-only candidates run only `deleteArtifacts`.
- **Owner Note 2 (applied):** `get_storage_stats` preserves exact `origin/main` numbers for every existing blob shape. This includes dotted `.e` IDs (`foo.example.e1.tar.br`) and IDs embedding `.tar.gz` or `.meta.json` (via optional `statsSessionId`).
- **Owner Note 3 (applied):** After product code changed in cycles 4 and 5, targeted tests ran and the diff returned to review before finalize.
- **Owner Note 4 (applied):** `PS_TEST_SECOND_MODEL`, `PS_MODEL_PROVIDERS_PATH`, and `PS_TEST_DATABASE_URL` are all set and verified in the same shell running the F1 suite.
- **Owner Brief A–F (verified):** Only `packages/sdk/src/resourcemgr-tools.ts` (+79/-62, under 80 lines) and one new test file changed. Tool names, arguments, answers, `pin`, `deleteArtifacts`, and `deleteAllEpochs` are untouched. No real-model test is needed because nothing model-visible changed.

## Tests

All commands ran on a Linux dev box with Node 24.22.1, ambient `PG*` and `AZURE_*` unset, and a disposable local PostgreSQL 16 (`max_connections = 1500`).

### Targeted tests (pre-F1)

| Command | Result |
|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed |
| `cd packages/sdk && node --test test/unit/resourcemgr-blob-cleanup.test.mjs` | 9 passed, 0 failed (RED on `origin/main` `f46e801aaf`: 8 failed, 1 guard passed) |
| `cd packages/sdk && node --test test/unit/epoch-store.test.mjs test/unit/workflow-tool-executor.test.mjs test/unit/reserved-tool-names.test.mjs` | 59 passed, 0 failed |
| `cd packages/sdk && npx vitest run test/local/resourcemgr-tools.test.js` | 1 passed, 0 failed |
| `node scripts/check-repository-privacy.mjs` | 0 findings |

### Combine-mode F1 suite (on committed head `5e16da0b0d`)

| Command | Result |
|---|---|
| `cd packages/sdk && npm run build`, `cd packages/app && npm run build:mcp`, `npm run build:web --prefix packages/app`, `cd packages/horizon-store && npm run build` | Passed |
| `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | 3,695 passed, 0 failed, 1 skipped |
| `npm test --prefix packages/horizon-store` | 42 passed, 0 failed, 0 skipped (7 files) |
| `npm test --prefix packages/app` (`test:host`, `test:cli`, `test:web`, `test:ui`, `test:mcp`) | 2,700 passed, 0 failed, 0 skipped |
| `npm run test:deploy-scripts` | 405 passed, 0 failed, 43 skipped |
| `npm run test:mcp-server` | 4 passed, 0 failed, 0 skipped |
| `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local` | 4,934 passed, 0 failed, 23 skipped, 4 expected fail (452 passed, 7 skipped of 459 files) |

Unique total across F1 combine suites: `11,776` passed, `0` failed, `67` skipped, `4` expected fail.
Not run: `real-model step` (no real-model test is needed because nothing model-visible changed), HorizonDB all-providers pass, and browser E2E suite.
The complete suite runs once later on the combined pull request.

## Review rounds

| Round | Head | Verdict | Summary of actions |
|---|---|---|---|
| 1 | `4b2dda3d2f` | `changes_required` | Fixed both blockers (request `includeMetadata: true` and skip pinned artifacts on nomination; align `artifacts/<id>/` prefix boundary) and clarified `test-spec.md`. |
| 2 | `95232aac9e` | `changes_required` | Fixed blocker: restored `indexOf(".e")` for `get_storage_stats` parity on `foo.example.e1.tar.br` and gated `deleteAllEpochs` on `epochSessionIds`. Corrected baseline count `7` in `test-spec.md` and listed `includeMetadata` under `What this adds`. |
| 3 | `c6a2838f6e` | `approved` | One minor wording note in `test-spec.md` (fixed in round 4). Owner Notes 1–3 arrived before finalize, requiring product code to stop nominating standalone `.meta.json`, so work returned to review. |
| 4 | `ac9a79b07f` | `changes_required` | Fixed both blockers: separated `stateSessionIds`, `epochSessionIds`, and `artifactSessionIds` so artifact-only candidates run only `deleteArtifacts` and preserve unpaired `.meta.json`; added optional `statsSessionId` for embedded `.tar.gz`/`.meta.json` stats parity while skipping ambiguous blobs in cleanup. |
| 5 | `a8e0ad6172` | `approved` | Zero blockers. Applied both minor wording notes in `design-spec.md` (`+2` estimate scoped to state/epoch deletes; qualified non-deletion statement). |

## Compatibility

No existing test file, fixture, snapshot, or test helper was edited or deleted.
No public SDK export (`packages/sdk/src/index.ts`), tool name, argument, response field, store method, SQL schema, or orchestration version changed.
Verified with:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test packages/app/test packages/horizon-store/test
```

Rules relaxed for this change: none.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (`combine`) | PASS | `11,776` passed, `0` failed, `67` skipped, `4` expected fail on local PG16; complete suite runs once later on the combined PR. |
| F2 — No existing test edited | PASS | `git diff --name-status origin/main...HEAD` shows only one added test file. |
| F3 — No workaround | PASS | Single pure `classifyBlobName` helper shared by both tools; no rule relaxation needed. |
| F4 — Component formal model | N/A | No TLA+ model covers `resourcemgr-tools.ts`. |
| F5 — Independent cross-family review | PASS | Approved in review round 5 on final product code `a8e0ad6172` with zero blockers. |
| F6 — What this adds | PASS | Listed in `design-spec.md` (internal exports `classifyBlobName` and `BlobClassification`, plus `{ includeMetadata: true }` on existing `listBlobsFlat`). |
| F7 — No personal email address | PASS | Commit authors use GitHub noreply only; diff scanned with zero personal emails or internal names. |

## Changelog entry

```markdown
### Fix Resource Manager blob cleanup deleting `.tar.gz` and `.tar.br` artifacts

`purge_orphaned_blobs` previously matched `.tar.gz` and `.tar.br` suffixes before
`artifacts/` and did not reject `/` in root-level snapshot names, causing live
and pinned `.tar.gz` or `x.e1.tar.br` artifacts and files in unknown folders to
be deleted. Both `purge_orphaned_blobs` and `get_storage_stats` now share one
pure `classifyBlobName` classifier, pinned artifacts no longer nominate orphaned
sessions, and artifact-only cleanups preserve unpaired `.meta.json` blobs.
```

## Follow-ups

None. No further fault was found in `purge_old_events` or the Resource Manager tools within scope.
