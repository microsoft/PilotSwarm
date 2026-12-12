# Issue #343 Test Spec — Decision Performance

- **Status:** Proposal
- **PostgreSQL target:** Local disposable PG16 at `/workspace/pg/pilotswarm-issue-343` (port `55343`)
- **All-providers matrix note:** The `--all-providers` (PG16 + HorizonDB) run happens later on the combined branch, per owner approval for this batch.

This document specifies the targeted regression tests, existing coverage suites, and exact commands used to verify issue #343.

## Environment Setup

Unset ambient database and cloud identity variables before every test command on the builder pod:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE \
      AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:/usr/lib/postgresql/16/bin:$PATH"
```

Local vitest suites that call `preflightChecks()` without hitting a model require a placeholder `GITHUB_TOKEN` when the default model is Copilot-backed (`GITHUB_TOKEN=test-placeholder`).

## New Regression Tests (Each Must Fail Before Fix)

### 1. Unit suite — `packages/sdk/test/unit/workflow-decision-credential-reads.test.mjs`

| Case | What it proves | Expected failure before fix |
|---|---|---|
| Migration `0107` shape | `0107` is registered after `0106`, uses `steps` with `CONCURRENTLY`, escapes quote-bearing schemas, defines `RETURNS TABLE` without `SETOF` or `l.*`, and defines `cms_provider_shared_credentials`. | Migration `0107` is not registered. |
| `ProviderStore.sharedCredentials()` | Calls `cms_provider_shared_credentials()` with no inline `FROM provider_instances` query and maps every `ProviderCredential` field. | `store.sharedCredentials` is not a function. |
| Management Decision Start (`start` and `publish_and_start`) | Calling both `decisionCapability` and `resolveDecisionProviderBindings` on one host invokes `sharedCredentials()` once and `allCredentials()` zero times. | Calls `allCredentials()` 2 or 3 times; `sharedCredentials()` called 0 times. |
| Management `getWorkflowCapabilities()` | Calls `sharedCredentials()` once and `allCredentials()` zero times. | Calls `allCredentials()` instead of `sharedCredentials()`. |
| `PilotSwarmClient._workflowDecisionAdmission()` | Shares one `sharedCredentials()` read across capability and binding checks, and clears cached promise after rejection. | `_workflowDecisionAdmission` is not a function; separate reads call `allCredentials()` twice. |
| Legacy mock fallback | A store double exposing only `allCredentials()` still works and memoizes to one call per Start request. | Separate calls invoke `allCredentials()` twice. |

### 2. Local PG16 suite — appended block in `packages/sdk/test/local/provider-inference-operations.test.js`

| Case | What it proves | Expected failure before fix |
|---|---|---|
| Upgrade, rerun idempotency, fresh parity, quoted schema | Upgrading from `0106` to `0107` leaves `provider_usage_ledger` unchanged, reruns as a no-op, matches a fresh install, and succeeds on schema `pilot"swarm`. | Migration `0107` is missing. |
| New partial composite indexes | Both `provider_inference_operations_owner_settled` and `provider_inference_operations_provider_settled` exist, are `indisvalid` and `indisready`, have predicate `(settled_at IS NOT NULL)`, and exact key columns. | Query returns 0 matching indexes. |
| Live PG16 `EXPLAIN` index usage | On 5,000 seeded settled rows after `ANALYZE`, per-owner `cms_provider_usage_summary_rows` uses `provider_inference_operations_owner_settled` and per-provider uses `provider_inference_operations_provider_settled`; `p_viewer IS NULL` still matches `owner_user_id IS NULL`. | `EXPLAIN` shows `Seq Scan on provider_inference_operations` for both queries. |
| Positional decoupling after `ALTER TABLE` | After `ALTER TABLE provider_usage_ledger ADD COLUMN extra_future_col TEXT`, `cms_provider_usage_summary_rows`, `cms_provider_usage_summary_rows_cluster`, `cms_provider_usage_summary`, `cms_provider_usage_agents`, and `cms_provider_usage_agents_cluster` all succeed with exact totals. | Fails with `each UNION query must have the same number of columns` and `return type mismatch`. |
| Warm-client rolling deploy check | A connection that called `cms_provider_usage_summary` before `0107` continues to succeed after `0107` is applied. | Migration `0107` is missing. |
| SQL-filtered `sharedCredentials()` | With both shared and personal rows in `provider_instances`, `store.sharedCredentials()` returns only `class = 'shared'` rows (zero personal secrets) in `(created_at, name)` order. | `store.sharedCredentials` is not a function. |

## Existing Targeted Tests Covering Touched Code

| Test file | Why included |
|---|---|
| `packages/sdk/test/unit/cms-migrations-shape.test.mjs` | Verifies CMS migration ordering, schema escaping, and return-shape invariants. |
| `packages/sdk/test/unit/workflow-decision-availability.test.mjs` | Covers `resolveClusterDecisionCapability`, `getWorkflowCapabilities`, and legacy mock fallback. |
| `packages/sdk/test/unit/provider-credentials.test.mjs` | Covers `ProviderStore` credential mapping and provider catalog behavior. |
| `packages/sdk/test/unit/workflow-agent-models.test.mjs` | Covers Workflow Start admission and Decision model binding checks. |
| `packages/sdk/test/local/tool-composition-historical.test.js` | Verifies `packages/sdk/test/fixtures/composition-migrations.json` pin inventory. |
| `packages/sdk/test/local/provider-inference-operations.test.js` | Covers `provider_inference_operations` schema, indexes, settlement, and summary totals. |
| `packages/sdk/test/local/provider-decision-default.test.js` | Covers `getWorkflowCapabilities()`, Decision default admission, and provider catalog on PG16. |
| `packages/sdk/test/local/provider-budgets.test.js` | Covers `cms_provider_usage_summary`, `cms_provider_usage_agents`, and cluster usage pivots on PG16. |

## Exact Verification Commands

```bash
# 1. Build, typecheck, lint, and repository privacy check
npm run build --workspace=pilotswarm-sdk
npm run lint
node scripts/check-repository-privacy.mjs

# 2. Targeted unit tests
node --test \
  packages/sdk/test/unit/workflow-decision-credential-reads.test.mjs \
  packages/sdk/test/unit/cms-migrations-shape.test.mjs \
  packages/sdk/test/unit/workflow-decision-availability.test.mjs \
  packages/sdk/test/unit/provider-credentials.test.mjs \
  packages/sdk/test/unit/workflow-agent-models.test.mjs

# 3. Targeted local PG16 integration tests
cd packages/sdk
GITHUB_TOKEN=test-placeholder node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run \
  test/local/tool-composition-historical.test.js \
  test/local/provider-inference-operations.test.js \
  test/local/provider-decision-default.test.js \
  test/local/provider-budgets.test.js
```
