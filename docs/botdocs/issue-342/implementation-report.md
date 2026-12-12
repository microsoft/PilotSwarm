# Issue #342: Implementation Report

**Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
**Branch:** `waldemort/issue-342-decision-a-publish-refused-for-an-unavai`
**Base SHA (`origin/main`):** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary of changes

Refused `publish` and `publish_and_start` operations on valid Decision Workflow drafts no longer mutate the stored revision. That holds both when the Cluster Decision Default is unavailable and when a host has no Decision capability reader.

| File | Change |
|---|---|
| `packages/sdk/src/workflow/agent-models.ts` | Shared a private diagnostic builder between `workflowDecisionSaveDiagnostics` (unchanged save wording) and new `workflowDecisionPublishDiagnostics` (states the draft revision stays valid and unchanged). |
| `packages/sdk/src/workflow/service.ts` | Replaced `workflowSaveCompilation` plus `host.store.invalidateDraftRevision` in `applyWorkflowUpdate` with `workflowDecisionPublishDiagnostics` and a read-only refusal. Removed the invalidation `try/catch` and `identityIr` fallback from `startWorkflowTest`. |
| `packages/sdk/src/workflow/store.ts` | Deleted `WorkflowStore.invalidateDraftRevision` (42 lines). |
| `packages/sdk/test/unit/workflow-decision-models.test.mjs` | Added a separate import line for `STALE_DECISION` and one behavioral regression test verifying zero writes and publish vs save refusal wording. Zero existing lines edited. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | Updated two relaxed existing test blocks under owner approval and appended three PG16 regression tests (rollback/restore, missing-catalog host, and refusal precedence). |

## Deviations from specifications

Round 1 initially added a publish-only precedence guard in `service.ts` and reused `workflowSaveCompilation` wording. Following review round 1, we replaced both with `workflowDecisionPublishDiagnostics` and aligned `publish` and `publish_and_start` precedence, and updated `design-spec.md`, `impl-spec.md`, and `test-spec.md` before review round 2. Final code matches all three specs with zero deviations.

## Test runs

All commands ran in `/workspace/tasks/pilotswarm-issue-342` with Node `24.22.1`, ambient `PG*` and `AZURE_*` variables unset, and a disposable PostgreSQL 16 instance on `127.0.0.1:5542`.

| Phase | Command | Result |
|---|---|---|
| Baseline | `node --test packages/sdk/test/unit/workflow-decision-models.test.mjs` | 19 passed, 0 failed |
| Baseline | `node --test packages/app/ui/core/test/workflow-definition-controls.test.mjs` | 13 passed, 0 failed |
| Baseline | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-decision-model-admission.test.js` | 58 passed, 0 failed |
| RED (pre-fix) | `node --test packages/sdk/test/unit/workflow-decision-models.test.mjs` | 19 passed, 2 failed (expected RED) |
| RED (pre-fix) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-decision-model-admission.test.js -t "..."` | 6 failed, 55 skipped (expected RED) |
| Final GREEN | `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Passed (0 errors) |
| Final GREEN | `node --test packages/sdk/test/unit/workflow-decision-models.test.mjs` | 20 passed, 0 failed |
| Final GREEN | `node --test packages/app/ui/core/test/workflow-definition-controls.test.mjs` | 13 passed, 0 failed |
| Final GREEN | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-decision-model-admission.test.js test/local/workflow-core.test.js test/local/workflow-definition-test.test.js` | 3 files, 115 passed, 0 failed (61 + 39 + 15) |
| Final GREEN | `node scripts/check-repository-privacy.mjs` | 3297 indexed files, 0 findings |

## Review rounds

### Round 1 (`changes_required` on `490cd44d4`)

| Severity | Finding | Resolution |
|---|---|---|
| Blocker | Publish refusal still told the author the revision stays invalid and to save again. | Fixed: added `workflowDecisionPublishDiagnostics` so publish refusal message and diagnostics state the draft stays valid and unchanged; kept save wording untouched. |
| Blocker | Precedence guard covered `publish` only and shaped product code around a unit mock. | Fixed (Option a): dropped the publish-only guard so both `publish` and `publish_and_start` return `WORKFLOW_DECISION_MODEL_UNAVAILABLE` with `{ revision, diagnostics }` before store guards when unset; documented and tested both operations. |
| Blocker | Existing import line edited in `workflow-decision-models.test.mjs`. | Fixed: restored the original import line verbatim and added `STALE_DECISION` on a separate new import line. |
| Minor | Relaxed block dropped `path: "states.route.type"` diagnostic assertion. | Fixed: restored `details.diagnostics` assertion for `{ severity: "error", code: UNAVAILABLE, path: "states.route.type" }`. |
| Minor | Rolling-deploy mixed-version window not stated in risk note. | Fixed: added the mixed-version `readRevision` / `readRevisionIr` window to `design-spec.md`. |
| Minor | Method-absence test restated the implementation. | Fixed: removed `WorkflowStore does not expose invalidateDraftRevision`. |
| Minor | Stale reference to deleted `invalidateDraftRevision` in new test title and check. | Fixed: renamed the precedence test and asserted `writes` is `[]`. |

### Round 2 (`approved` on `7a22fafb6`)

| Severity | Finding | Disposition |
|---|---|---|
| Minor (optional) | Publish refusal wording mentions a draft revision even on already-published or stale targets. | Recorded in Follow-ups. |
| Minor (informational) | Existing UI test title and wait label in `workflow-definition-controls.test.mjs` still say "invalidated draft". | Left untouched per batch compatibility rules; recorded in Follow-ups. |

## Compatibility

No public SDK export, REST route, MCP tool, CLI flag, SQL schema, migration, or Duroxide orchestration/controller version changed. `WorkflowStore` is not re-exported from `packages/sdk/src/index.ts`.

### Rules relaxed for this change

| Rule | Why needed | Exact files and assertions touched | Owner approval |
|---|---|---|---|
| `existing-test-edit` | Two existing local tests assert that a refused publish marks the draft `valid: false, irSha256: null` and makes a fresh test fail with `DEFINITION_INVALID`. | `packages/sdk/test/local/workflow-decision-model-admission.test.js`: (1) lines 248–263 assert refusal diagnostics keep `path: "states.route.type"`, message omits invalidation wording, `readDefinition` and `readRevision` stay unchanged, and `readRevisionIr` stays non-null. (2) lines 642–660 assert `valid: true, irSha256: draft.irSha256` and fresh-test refusal `UNAVAILABLE`. They check `admissionReads` stays equal on replay and increments `capability` by 1 on the fresh test. | Owner (Affan Dar) relaxed `existing-test-edit` on 2026-12-11 (PST) in the Blackfinger session that started this run. |

### Verification commands and exact edited test lines

Commands run against `origin/main` (`03c00d0d3175857afd5893ffc895bffaac5d4a19`):

```bash
git diff --stat origin/main...HEAD
git diff -U0 origin/main...HEAD -- packages/sdk/test packages/app
```

Verified result:
- `packages/sdk/test/unit/workflow-decision-models.test.mjs`: `0` existing lines edited or deleted (pure additions only).
- `packages/app/ui/core/test/workflow-definition-controls.test.mjs`: `0` lines changed.
- `packages/sdk/test/local/workflow-decision-model-admission.test.js`: only 7 existing lines edited, all inside the two owner-approved blocks:

```diff
@@ -249 +249 @@
-        it(`${operation} revalidates the current catalog, invalidates the draft and never promotes or starts it`, { timeout: TIMEOUT }, () => withHost({}, async f => {
+        it(`${operation} revalidates the current catalog, leaves the draft valid and never promotes or starts it`, { timeout: TIMEOUT }, () => withHost({}, async f => {
@@ -259,3 +261,14 @@
-                .rejects.toMatchObject({ code: UNAVAILABLE, details: { revision: 1 } });
-            await expectInvalidChildDecision(f, workflowSessionId, { ...created.receipt, valid: false, irSha256: null,
-                diagnostics: (await f.h.store.readRevision(workflowSessionId, 1)).diagnostics });
+                .rejects.toMatchObject({
+                    code: UNAVAILABLE,
+                    message: expect.not.stringMatching(/stays invalid|save this definition again/i),
+                    details: {
+                        revision: 1,
+                        diagnostics: expect.arrayContaining([
+                            expect.objectContaining({ severity: "error", code: UNAVAILABLE, path: "states.route.type" }),
+                        ]),
+                    },
+                });
+            expect(await f.h.store.readDefinition(workflowSessionId)).toEqual(definitionBefore);
+            expect(await f.h.store.readRevision(workflowSessionId, 1)).toEqual(revisionBefore);
+            expect(await f.h.store.readRevisionIr(workflowSessionId, 1, created.receipt.irSha256)).not.toBeNull();
+            expect(await f.h.store.listRuns(workflowSessionId)).toEqual([]);
@@ -642 +655 @@
-    it("a Decision test receipt survives invalidation of the exact draft it tested", { timeout: TIMEOUT }, () => withHost({}, async f => {
+    it("a Decision test receipt replays after a refused publish leaves the tested draft valid", { timeout: TIMEOUT }, () => withHost({}, async f => {
@@ -652 +665 @@
-        expect(await f.h.store.readRevision(id, draft.revision)).toMatchObject({ valid: false, irSha256: null });
+        expect(await f.h.store.readRevision(id, draft.revision)).toMatchObject({ valid: true, irSha256: draft.irSha256 });
@@ -657 +669,0 @@
-        await refusedBeforeCreation(f, () => startWorkflowTest(f.host, id, command, { ...context, operationId: randomUUID() }), "DEFINITION_INVALID");
@@ -658,0 +671,2 @@
+        await refusedBeforeCreation(f, () => startWorkflowTest(f.host, id, command, { ...context, operationId: randomUUID() }), UNAVAILABLE);
+        expect(f.admissionReads()).toEqual({ ...reads, capability: reads.capability + 1 });
```

## Changelog entry

- **Workflow Decision publication (#342):** Refused `publish` and `publish_and_start` calls no longer invalidate a valid draft when the Cluster Decision Default is unavailable. Once an eligible default is configured, the same revision publishes without re-saving. Removed `WorkflowStore.invalidateDraftRevision` and the companion invalidation fallback in `startWorkflowTest`.

## Follow-ups

- Optional wording refinement: make the publish refusal suffix neutral (for example "Nothing was changed") when a refused publish targets an already-published or stale revision.
- Optional test cleanup: update the existing test title and wait label in `packages/app/ui/core/test/workflow-definition-controls.test.mjs` that still refer to an invalidated draft.
