# Issue #343 Implementation Spec — Decision Performance

- **Status:** Proposal
- **Stacked base:** `waldemort/issue-175-deleting-a-live-session-should-close-its` (`c8bf993101952cff5714a1ce63a876577faa5a87`)
- **Migration version:** `0107` (`decision_performance`)

This document lists the exact files, functions, and ordered steps required to implement issue #343.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/migrations/decision-performance-0107.ts` | Create | Five-step CMS migration `0107` (summary-row `RETURNS TABLE`, `cms_provider_shared_credentials`, two concurrent indexes). |
| `packages/sdk/src/migrations/0107_diff.md` | Create | Required companion diff file comparing `0107` against baselines `0075` and `0097`. |
| `packages/sdk/src/cms-migrations.ts` | Edit | Import and register migration `0107` after `0106`. |
| `packages/sdk/src/provider-store.ts` | Edit | Add `sharedCredentials()` backed by `cms_provider_shared_credentials()` and share the row mapper with `allCredentials()`. |
| `packages/sdk/src/management-client.ts` | Edit | Add per-request shared credential memoization across `_workflowDecisionCapability` and `_workflowDecisionProviderBindings`, and use `sharedCredentials()` in `getWorkflowCapabilities()`. |
| `packages/sdk/src/client.ts` | Edit | Use `sharedCredentials()` in `_workflowDecisionCapability` and `_workflowDecisionProviderBindings`, and add `_workflowDecisionAdmission()` for single-read per-host wiring. |
| `packages/sdk/src/worker.ts` | Edit | Wire child Workflow spawn host with `sdkClient._workflowDecisionAdmission()`. |
| `packages/sdk/src/session-proxy.ts` | Edit | Wire agent tool Workflow host with `sdkClient._workflowDecisionAdmission()`. |
| `packages/sdk/test/fixtures/composition-migrations.json` | Edit | Update `src/cms-migrations.ts` blob SHA-1 and add `0107` migration and diff entries (relaxed rule: `existing-test-edit` for pin files). |
| `packages/sdk/test/unit/workflow-decision-credential-reads.test.mjs` | Create | Unit tests for migration `0107` shape, `sharedCredentials()`, and single-read Decision Start admission. |
| `packages/sdk/test/local/provider-inference-operations.test.js` | Append | Append PG16 regression `describe` block for migration `0107` upgrade, indexes, `EXPLAIN`, positional decoupling, and `sharedCredentials()`. |

## Ordered Implementation Steps

| Step | Phase | Deliverable |
|---|---|---|
| 1 | TDD RED | Failing unit and PG16 local regression tests. |
| 2 | SQL | Migration `0107` (`steps`), registration, and `0107_diff.md`. |
| 3 | Store | `ProviderStore.sharedCredentials()` over `cms_provider_shared_credentials()`. |
| 4 | Admission | Per-request shared credential memoization in management and SDK clients. |
| 5 | Pin & Verify | Updated `composition-migrations.json`, build, lint, privacy, and targeted suites. |

### Step 1 — Write failing regression tests (TDD RED)

1. Create `packages/sdk/test/unit/workflow-decision-credential-reads.test.mjs` covering migration `0107` shape, `ProviderStore.sharedCredentials()`, management-client Decision Start single read, `getWorkflowCapabilities()`, `PilotSwarmClient._workflowDecisionAdmission()`, and fallback mocks.
2. Append the `decision performance migration 0107` `describe` block to `packages/sdk/test/local/provider-inference-operations.test.js`. Cover upgrade idempotency, quoted schemas, indexes, PG16 `EXPLAIN`, ledger column addition, and `sharedCredentials()`.
3. Run both test files against the unmodified code and confirm every new test fails for the expected reason.

### Step 2 — Add CMS migration `0107` and diff note

1. Create `packages/sdk/src/migrations/decision-performance-0107.ts` exporting `decisionPerformanceMigration(schema: string): string[]`.
2. Escape `schema` for both SQL identifiers (`"` -> `""`) and string literals (`'` -> `''`).
3. Put function changes in Step 0 inside `BEGIN; SET LOCAL lock_timeout = '5s'; ... COMMIT;`:
   - Drop `cms_provider_usage_summary_rows_cluster(BIGINT, BOOLEAN, TIMESTAMPTZ, TEXT[])` and `cms_provider_usage_summary_rows(BIGINT, BOOLEAN, TIMESTAMPTZ, TEXT[])`.
   - Create `cms_provider_usage_summary_rows` with explicit 13-column `RETURNS TABLE(...)`, explicit named column projection on `provider_usage_ledger`, and B-tree-indexable owner filter `((p_viewer IS NOT NULL AND x.owner_user_id = p_viewer) OR (p_viewer IS NULL AND x.owner_user_id IS NULL))`.
   - Create `cms_provider_usage_summary_rows_cluster` with the same explicit 13-column `RETURNS TABLE(...)`.
   - Create `cms_provider_shared_credentials()` returning `ProviderCredential` columns filtered by `WHERE pi.class = 'shared' ORDER BY pi.created_at, pi.name`.
4. Put concurrent index creation in Steps 1–4 (matching migration `0104`):
   - Step 1: Drop invalid leftover `provider_inference_operations_owner_settled` if `NOT i.indisvalid`.
   - Step 2: `CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_owner_settled ON ${s}.provider_inference_operations (owner_user_id, settled_at DESC) WHERE settled_at IS NOT NULL;`.
   - Step 3: Drop invalid leftover `provider_inference_operations_provider_settled` if `NOT i.indisvalid`.
   - Step 4: `CREATE INDEX CONCURRENTLY IF NOT EXISTS provider_inference_operations_provider_settled ON ${s}.provider_inference_operations (provider_name, settled_at DESC) WHERE settled_at IS NOT NULL;`.
5. Register `{ version: "0107", name: "decision_performance", steps: decisionPerformanceMigration(schema) }` in `packages/sdk/src/cms-migrations.ts`.
6. Create `packages/sdk/src/migrations/0107_diff.md` documenting the new indexes, `cms_provider_shared_credentials`, and unified diffs against baselines `0097` and `0075`.

### Step 3 — Add `ProviderStore.sharedCredentials()`

1. Extract `_mapCredentialRow(r)` in `packages/sdk/src/provider-store.ts`.
2. Add `async sharedCredentials(): Promise<ProviderCredential[]>` calling `SELECT * FROM ${this.fn("cms_provider_shared_credentials")}()`.
3. Keep `allCredentials()` unchanged in behavior and return shape.

### Step 4 — Wire single-read shared credentials across Decision Start and capabilities

1. In `packages/sdk/src/management-client.ts`:
   - Add private `_workflowSharedCredentialsLoader()` returning a per-request memoized `() => Promise<ProviderCredential[]>` (calls `store.sharedCredentials()`, falls back to `store.allCredentials()`, clears cache on rejection).
   - Add private `_workflowDecisionAdmission()` returning `{ decisionCapability, resolveDecisionProviderBindings }` that shares one `_workflowSharedCredentialsLoader()` and one memoized `getClusterDecisionDefault()` promise per request.
   - Update `_workflowDecisionCapability(loadCredentials?, loadDefault?)` and `_workflowDecisionProviderBindings(models, loadCredentials?)` to use the provided loader or a fresh shared-credentials loader.
   - Use `...this._workflowDecisionAdmission()` in `_updateWorkflow` and `_sessionForDefinitions`.
   - Update `getWorkflowCapabilities()` to call `store.sharedCredentials()` (with fallback to `store.allCredentials()`) and sort a shallow copy.
2. In `packages/sdk/src/client.ts`:
   - Add `_workflowSharedCredentialsLoader()` and `@internal _workflowDecisionAdmission()`.
   - Update `_workflowDecisionCapability(loadCredentials?, loadDefault?)` and `_workflowDecisionProviderBindings(loadCredentials?)` to read shared credentials while preserving zero-argument calls.
3. In `packages/sdk/src/worker.ts` and `packages/sdk/src/session-proxy.ts`:
   - Replace the separate `decisionCapability` and `resolveDecisionProviderBindings` host entries with `...sdkClient._workflowDecisionAdmission()` and update the private `_spawnSdkClient` type in `worker.ts`.

### Step 5 — Update migration pin fixture and verify

1. Recompute git blob SHA-1s for `src/cms-migrations.ts`, `src/migrations/0107_diff.md`, and `src/migrations/decision-performance-0107.ts` and update `packages/sdk/test/fixtures/composition-migrations.json`.
2. Build SDK (`npm run build --workspace=pilotswarm-sdk`), run all targeted unit and PG16 local tests, run lint, and run `node scripts/check-repository-privacy.mjs`.
3. Verify zero `root@` commit authors and seal the review diff artifact.
