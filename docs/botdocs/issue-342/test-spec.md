# Issue #342: Test Specification

**Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
**Pinned base SHA:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

Verification uses targeted unit and local PostgreSQL 16 tests covering `applyWorkflowUpdate`, `workflowDecisionPublishDiagnostics`, `startWorkflowTest`, `WorkflowStore`, and the UI publish-refusal controller. Every new regression test fails before the product fix for the exact expected reason. No full-suite or multi-provider matrix run is required because no SQL migration or storage layout changes.

## Environment setup

Run all commands inside the repository worktree with Node `24.22.1`. Unset ambient `PG*` and `AZURE_*` variables and target a disposable PostgreSQL 16 database on a local port:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export DATABASE_URL="postgres://postgres@127.0.0.1:5542/pilotswarm_test"
```

## New regression tests (fail before fix)

| Test file | Test case | Failure reason before fix | Expected result after fix |
|---|---|---|---|
| `packages/sdk/test/unit/workflow-decision-models.test.mjs` | `refused publish and publish_and_start for unavailable Decision default throw without writing or claiming invalidation` | `applyWorkflowUpdate` calls `store.invalidateDraftRevision` and returns `"this revision stays invalid"`. | Throws `WORKFLOW_DECISION_MODEL_UNAVAILABLE` at `states.route.type`, states draft stays valid and unchanged, and records `writes = []`; save-time still emits `"this revision stays invalid"`. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `a refused publish or publish_and_start leaves the draft valid and succeeds after the default is restored without re-saving` | Refused publish marks revision 1 invalid (`valid: false`, `irSha256: null`) and post-restore publish fails with `DEFINITION_INVALID`. | Revision 1 stays valid and unchanged; post-restore `publish` and `publish_and_start` succeed. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `a publish refused by a host with no Decision capability reader leaves the draft valid for a capable host` | Host without `decisionCapability` invalidates revision 1 in PostgreSQL. | Revision 1 stays valid; capable host publishes revision 1 without re-saving. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `refused publish and publish_and_start return UNAVAILABLE before store guards while default is unset, and store guards apply once restored` | Base `invalidateDraftRevision` ran before throwing `UNAVAILABLE` and recorded writes. | Both `publish` and `publish_and_start` return `UNAVAILABLE` with `{ revision, diagnostics }` and `writes = []` while unset; store guards apply once restored. |

## Relaxed existing tests (updated per owner approval)

| Test file | Block | Updated assertion |
|---|---|---|
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `publish` / `publish_and_start` revalidation loop | Asserts `diagnostics` includes `{ severity: "error", code: UNAVAILABLE, path: "states.route.type" }`, refusal message omits invalidation wording, `readDefinition` and `readRevision` stay identical, and `readRevisionIr` stays readable. |
| `packages/sdk/test/local/workflow-decision-model-admission.test.js` | `startWorkflowTest` receipt replay test | Asserts revision stays `valid: true` with `irSha256`, replay does zero capability reads, and a fresh test fails with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`. |

## Existing test files covering touched code

| Suite | Command | Why included |
|---|---|---|
| Build and typecheck | `npm run build --workspace=pilotswarm-sdk && npm run lint --workspace=pilotswarm-sdk` | Verifies TypeScript types and compiles `dist/` for unit tests. |
| SDK Decision unit tests | `node --test packages/sdk/test/unit/workflow-decision-models.test.mjs` | Covers `applyWorkflowUpdate`, `workflowSaveCompilation`, and `workflowDecisionPublishDiagnostics`. |
| SDK Decision admission tests (PG16) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-decision-model-admission.test.js` | Covers Decision save, `publish`, `publish_and_start`, `start`, and `startWorkflowTest` against real PostgreSQL. |
| SDK Workflow core tests (PG16) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-core.test.js` | Covers `applyWorkflowUpdate` lifecycle, idempotency, and error codes (`DEFINITION_IMMUTABLE`, `REVISION_CONFLICT`, `DEFINITION_HASH_MISMATCH`). |
| SDK Workflow test-mode tests (PG16) | `npx --workspace=pilotswarm-sdk vitest run test/local/workflow-definition-test.test.js` | Covers `startWorkflowTest` admission and receipt replay. |
| UI core publish-controls tests | `node --test packages/app/ui/core/test/workflow-definition-controls.test.mjs` | Confirms UI handling of 409 `WORKFLOW_DECISION_MODEL_UNAVAILABLE` stays green without edits. |
| Privacy check | `node scripts/check-repository-privacy.mjs` | Confirms no internal names or credentials enter the public repository. |
