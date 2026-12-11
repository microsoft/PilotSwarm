# Issue #342: Implementation Specification

**Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
**Pinned base SHA:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

This plan removes draft revision invalidation from Workflow publication in three ordered steps. Product changes touch only two files in `packages/sdk/src/workflow/`, with a net deletion of about 55 lines. No database migration, orchestration version, or UI change is needed.

## File ownership

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/workflow/store.ts:3536-3577` | `WorkflowStore.invalidateDraftRevision` | Delete the entire method and its JSDoc comment. |
| `packages/sdk/src/workflow/service.ts:1237-1280` | `applyWorkflowUpdate` | Remove the `host.store.invalidateDraftRevision` call, guard revalidation to matching unpinned drafts, and update comments. |
| `packages/sdk/src/workflow/service.ts:1909-1934` | `startWorkflowTest` | Remove the `try/catch` around `readRevisionIr` and the `identityIr` fallback. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js:248-263` | Publish refusal test loop | Update relaxed assertions so the draft stays valid and unchanged. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js:642-660` | Test receipt replay test | Update relaxed assertions for a valid draft and `UNAVAILABLE` on fresh test. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | New regression block | Append rollback-and-restore, missing-catalog host, and error-precedence tests. |
| `packages/sdk/test/unit/workflow-decision-models.test.mjs` | New unit tests | Append tests asserting no `invalidateDraftRevision` on `WorkflowStore` and zero writes on refused publish. |

## Ordered implementation steps

### Step 1: Add failing regression tests (RED)

1. Append two unit tests to `packages/sdk/test/unit/workflow-decision-models.test.mjs`.
   - Assert `WorkflowStore.prototype.invalidateDraftRevision === undefined`.
   - Assert `applyWorkflowUpdate` for `publish` and `publish_and_start` refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE` and records zero store writes when the Decision default is unset, stale, or absent.
2. Append three integration tests to `packages/sdk/test/local/workflow-decision-model-admission.test.js`.
   - Rollback and restore: save valid drafts, clear default, confirm refused `publish` and `publish_and_start` leave rows untouched, restore default, and confirm both succeed without re-saving.
   - Missing capability reader: refuse `publish` when `decisionCapability` is undefined without mutating the draft, then publish from a capable host.
   - Refusal precedence: confirm already-published, stale-revision, and hash-mismatched `publish` calls return `DEFINITION_IMMUTABLE`, `REVISION_CONFLICT`, and `DEFINITION_HASH_MISMATCH` without calling `invalidateDraftRevision`.
3. Update the two relaxed existing test blocks in `packages/sdk/test/local/workflow-decision-model-admission.test.js`.
4. Build `pilotswarm-sdk` and run the unit and local test files to confirm every new and updated assertion fails before the product fix.

### Step 2: Update `packages/sdk/src/workflow/service.ts`

1. In `applyWorkflowUpdate`, update the comments on `publish` / `publish_and_start` to state that an unavailable Decision default refuses publication without mutating the draft.
2. Guard the `workflowSaveCompilation` revalidation block so it runs only when all of these hold:
   - `revision && revisionIr && revision.irSha256`
   - `definition?.state === "draft"`
   - `definition.sessionDefinitionId == null`
   - `typeof definition.currentRevision !== "number" || definition.currentRevision === command.expectedRevision`
   - `revision.yamlSha256 === command.definitionHash`
3. Inside `if (!revalidated.valid)`, delete the `await host.store.invalidateDraftRevision(...)` call. Keep the exact `WorkflowStoreError` throw (`decision?.code ?? "DEFINITION_INVALID"`, message, and `{ revision, diagnostics }`).
4. In `startWorkflowTest`, replace the `try/catch` around `readRevisionIr` with a direct conditional read:
   ```ts
   const ir = revision?.valid && revision.irSha256
       ? await host.store.readRevisionIr(workflowSessionId, command.expectedRevision, revision.irSha256) : null;
   ```
5. Remove `identityIr` and pass `ir` directly to `workflowDecisionModelRequestDigest` and `requireAgentModelsForRevision`.

### Step 3: Delete `invalidateDraftRevision` from `packages/sdk/src/workflow/store.ts`

1. Delete `WorkflowStore.invalidateDraftRevision` and its JSDoc comment.
2. Confirm no remaining references to `invalidateDraftRevision` exist in `packages/sdk/src/`.
3. Run `npm run build --workspace=pilotswarm-sdk`, `npm run lint --workspace=pilotswarm-sdk`, and all targeted tests in `test-spec.md`.

## Verification of untouched surfaces

- Leave `packages/sdk/test/unit/workflow-decision-models.test.mjs` existing tests untouched; they still pass without edits.
- Leave `packages/app/ui/core/test/workflow-definition-controls.test.mjs` untouched; the UI controller still reloads the read model on any HTTP 409 failure.
- Leave `CHANGELOG.md` untouched per batch workflow rules.
