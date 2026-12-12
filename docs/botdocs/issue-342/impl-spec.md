# Issue #342: Implementation Specification

**Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
**Pinned base SHA:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

This plan removes draft revision invalidation from Workflow publication and separates publish refusal wording from save-time invalidation wording. Product changes touch three files in `packages/sdk/src/workflow/`. No database migration, orchestration version, or UI change is needed.

## File ownership

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/workflow/agent-models.ts:119-133` | `workflowDecisionSaveDiagnostics`, `workflowDecisionPublishDiagnostics` | Share a private builder; keep save-time text unchanged and add publish-time text stating the draft stays valid and unchanged. |
| `packages/sdk/src/workflow/store.ts:3536-3577` | `WorkflowStore.invalidateDraftRevision` | Delete the entire method and its JSDoc comment. |
| `packages/sdk/src/workflow/service.ts:1237-1280` | `applyWorkflowUpdate` | Call `workflowDecisionPublishDiagnostics`, remove `host.store.invalidateDraftRevision`, throw `WORKFLOW_DECISION_MODEL_UNAVAILABLE` with publish diagnostics, and update comments. |
| `packages/sdk/src/workflow/service.ts:1909-1934` | `startWorkflowTest` | Remove the `try/catch` around `readRevisionIr` and the `identityIr` fallback. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js:248-263` | Publish refusal test loop | Update relaxed assertions so the draft stays valid, refusal wording omits invalidation, and `path: "states.route.type"` stays pinned. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js:642-660` | Test receipt replay test | Update relaxed assertions for a valid draft and `UNAVAILABLE` on fresh test. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | New regression block | Append rollback-and-restore, missing-catalog host, and refusal-precedence tests for both `publish` and `publish_and_start`. |
| `packages/sdk/test/unit/workflow-decision-models.test.mjs` | New unit test (pure additions only) | Add a separate import line for `STALE_DECISION` and append a behavioral test verifying zero writes and accurate publish vs save wording. |

## Ordered implementation steps

### Step 1: Add failing regression tests (RED)

1. In `packages/sdk/test/unit/workflow-decision-models.test.mjs`, leave every existing line untouched. Add a new import line for `STALE_DECISION` and append a unit test verifying:
   - `workflowSaveCompilation` still emits the save-again wording (`this revision stays invalid`).
   - `applyWorkflowUpdate` for `publish` and `publish_and_start` refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE` at `states.route.type`. It states the draft stays valid and unchanged, omits save-again wording, and performs zero store writes.
2. Append three local PostgreSQL 16 integration tests to `packages/sdk/test/local/workflow-decision-model-admission.test.js`:
   - Rollback and restore for `publish` and `publish_and_start` without re-saving.
   - Missing Decision capability reader leaves the draft valid for a capable host.
   - Refusal precedence for both `publish` and `publish_and_start` while default is unset and after it is restored.
3. Update only the two relaxed existing test blocks in `packages/sdk/test/local/workflow-decision-model-admission.test.js`.
4. Run the unit and local tests to confirm every new and updated assertion fails before the fix.

### Step 2: Update `packages/sdk/src/workflow/agent-models.ts` and `service.ts`

1. In `agent-models.ts`, extract `workflowDecisionUnavailableDiagnostics(ir, getCapability, suffix)`.
2. Keep `workflowDecisionSaveDiagnostics` text identical and export `workflowDecisionPublishDiagnostics` with suffix `" This draft revision stays valid and unchanged; publish it again once an eligible default is configured."`.
3. In `service.ts` `applyWorkflowUpdate`, call `workflowDecisionPublishDiagnostics(revisionIr, host.decisionCapability)`. When non-empty, combine `revision.diagnostics ?? []` with `decisionDiagnostics` and throw `WORKFLOW_DECISION_MODEL_UNAVAILABLE` without calling `host.store.invalidateDraftRevision`.
4. In `service.ts` `startWorkflowTest`, replace the `try/catch` around `readRevisionIr` with a direct conditional read and remove `identityIr`:
   ```ts
   const ir = revision?.valid && revision.irSha256
       ? await host.store.readRevisionIr(workflowSessionId, command.expectedRevision, revision.irSha256) : null;
   ```

### Step 3: Delete `invalidateDraftRevision` from `packages/sdk/src/workflow/store.ts`

1. Delete `WorkflowStore.invalidateDraftRevision` and its JSDoc comment.
2. Confirm no references to `invalidateDraftRevision` remain under `packages/sdk/src/`.
3. Run `npm run build --workspace=pilotswarm-sdk`, `npm run lint --workspace=pilotswarm-sdk`, and all targeted tests in `test-spec.md`.

## Verification of untouched surfaces

- Leave all existing lines in `packages/sdk/test/unit/workflow-decision-models.test.mjs` untouched.
- Leave `packages/app/ui/core/test/workflow-definition-controls.test.mjs` untouched; the UI controller still reloads the read model on HTTP 409.
- Leave `CHANGELOG.md` untouched per batch workflow rules.
