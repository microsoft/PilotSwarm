# Issue #343 Implementation Report — Decision Performance

- **Issue:** [microsoft/PilotSwarm#343](https://github.com/microsoft/PilotSwarm/issues/343)
- **Branch:** `waldemort/issue-343-decision-performance-inference-ledger-in`
- **Stacked base:** `waldemort/issue-175-deleting-a-live-session-should-close-its` (`c8bf993101952cff5714a1ce63a876577faa5a87`, migration `0106`)
- **Upstream `origin/main`:** `03c00d0d3175857afd5893ffc895bffaac5d4a19` (merged; already an ancestor)
- **Review status:** Approved in Round 1 (0 blockers)

## What Changed and Why

This change resolves all three Decision performance and SQL coupling findings from issue #343 with one new CMS migration (`0107`) and per-request credential sharing.

| Area | Change | Why |
|---|---|---|
| Inference-ledger indexes | Added partial composite indexes `provider_inference_operations_owner_settled (owner_user_id, settled_at DESC)` and `provider_inference_operations_provider_settled (provider_name, settled_at DESC)` where `settled_at IS NOT NULL`, built via `CREATE INDEX CONCURRENTLY`. | Prevents full settled-window scans on per-owner and per-provider Decision usage reads without blocking live writes during rollout. |
| Summary-row positional safety & indexability | Replaced `cms_provider_usage_summary_rows` and `cms_provider_usage_summary_rows_cluster` with explicit 13-column `RETURNS TABLE(...)` definitions, named column projection on `provider_usage_ledger`, and B-tree-indexable owner predicates (`= / IS NULL` instead of `IS NOT DISTINCT FROM`). | Prevents call-time breakage when a future migration adds a column to `provider_usage_ledger`, and lets PostgreSQL 16 choose the new owner index. |
| Shared credential reads | Added `cms_provider_shared_credentials()` (`WHERE class = 'shared'`) and `ProviderStore.sharedCredentials()`; added per-request memoization via `_workflowDecisionAdmission()` in `management-client.ts` and `client.ts` (wired in `worker.ts` and `session-proxy.ts`); switched `getWorkflowCapabilities()` to `sharedCredentials()`. | Replaces 2–3 unfiltered `allCredentials()` reads per Decision Start with 1 SQL-filtered shared read. Avoids transferring personal secrets and adds zero inline SQL. |
| Migration pin | Updated `packages/sdk/test/fixtures/composition-migrations.json` for migration `0107` and its diff note. | Keeps `tool-composition-historical.test.js` inventory hashes synchronized under the owner's `existing-test-edit` relaxation for pin files. |

## PostgreSQL 16 `EXPLAIN` Evidence

On 5,000 settled `provider_inference_operations` rows across 50 owners and 10 providers (after `ANALYZE`), PostgreSQL 16.15 plans both filtered `cms_provider_usage_summary_rows` queries with the new indexes:

```text
-- Non-admin owner = 7:
EXPLAIN (COSTS OFF) SELECT * FROM "<schema>".cms_provider_usage_summary_rows(7, FALSE, now() - interval '7 days', NULL);
Append
  ->  Index Scan using provider_usage_ledger_owner on provider_usage_ledger l
        Index Cond: ((owner_user_id = '7'::bigint) AND (created_at >= (now() - '7 days'::interval)))
  ->  Bitmap Heap Scan on provider_inference_operations o
        Recheck Cond: ((owner_user_id = '7'::bigint) AND (settled_at >= (now() - '7 days'::interval)))
        ->  Bitmap Index Scan on provider_inference_operations_owner_settled
              Index Cond: ((owner_user_id = '7'::bigint) AND (settled_at >= (now() - '7 days'::interval)))

-- Admin provider = 'prov-3':
EXPLAIN (COSTS OFF) SELECT * FROM "<schema>".cms_provider_usage_summary_rows(NULL, TRUE, now() - interval '7 days', ARRAY['prov-3']);
Append
  ->  Index Scan using provider_usage_ledger_provider on provider_usage_ledger l
        Index Cond: ((provider_name = ANY ('{prov-3}'::text[])) AND (created_at >= (now() - '7 days'::interval)))
  ->  Bitmap Heap Scan on provider_inference_operations o
        Recheck Cond: ((provider_name = ANY ('{prov-3}'::text[])) AND (settled_at >= (now() - '7 days'::interval)))
        ->  Bitmap Index Scan on provider_inference_operations_provider_settled
              Index Cond: ((provider_name = ANY ('{prov-3}'::text[])) AND (settled_at >= (now() - '7 days'::interval)))
```

## Deviations from the Specs

1. **Quoted-schema test execution:** `pg-migrator.ts` creates schemas without escaping double quotes. The quoted-schema test runs migration `0107` steps after `ALTER SCHEMA ... RENAME TO`, matching `provider-decision-default.test.js`.
2. **Local `.env` for `provider-budgets.test.js`:** `provider-budgets.test.js` reads `PS_TEST_DATABASE_URL` (rather than `DATABASE_URL`), so the local `.env` sets both variables to port `55343`.
3. **Round 1 polish:** Moved the `allCredentials()` doc comment back above `allCredentials()`. Removed unused signatures from `worker.ts`'s `_spawnSdkClient` type and tightened `design-spec.md`.

## Test Verification

All 10 new regression tests (6 unit + 4 PG16 local) were verified failing before the fix (TDD RED) and passing on the final merged HEAD. The `--all-providers` (HorizonDB) run is deferred to the combined branch per owner instructions.

| Command | Result | Counts / Detail |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | Clean TypeScript build (`tsc`) |
| `npm run lint` | Passed | Clean `tsc --noEmit` |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,307 indexed files, 0 findings |
| `node --test packages/sdk/test/unit/workflow-decision-credential-reads.test.mjs packages/sdk/test/unit/cms-migrations-shape.test.mjs packages/sdk/test/unit/workflow-decision-availability.test.mjs packages/sdk/test/unit/provider-credentials.test.mjs packages/sdk/test/unit/workflow-agent-models.test.mjs` | Passed | 82 passed, 0 failed (includes 6 new unit regression tests) |
| `node --test packages/sdk/test/unit/workflow-human-commands.test.mjs packages/sdk/test/unit/workflows-always-on.test.mjs` | Passed | 21 passed, 0 failed |
| `GITHUB_TOKEN=test-placeholder node --env-file=../../.env ../../node_modules/vitest/vitest.mjs run test/local/tool-composition-historical.test.js test/local/provider-inference-operations.test.js test/local/provider-decision-default.test.js test/local/provider-budgets.test.js` | Passed | 4 files, 177 passed, 0 failed on local PG16 port `55343` |

## Review Rounds

### Round 1 — Approved (`cbf24dd3ea6b`)

- **Verdict:** Approved (0 blockers, 1 important doc finding, 5 minor notes).

| # | Severity | Finding | Action Taken |
|---|---|---|---|
| 1 | Important (doc) | `design-spec.md` omitted the four `0097` totals/daily/breakdown functions that still keep `IS NOT DISTINCT FROM` for non-admin viewers. | **Fixed:** Added those four functions and the `usageTotals(7, false, {})` example to `What the fix does not cover` in `design-spec.md`, plus a follow-up item below. |
| 2 | Minor (doc) | `design-spec.md` repro rows 1–2 implied the whole summary uses the index. `EXPLAIN` tests `cms_provider_usage_summary_rows` directly, while scalar SQL functions use generic plans before PG18. | **Fixed:** Scoped repro rows 1–2 in `design-spec.md` to `cms_provider_usage_summary_rows` and noted `cms_provider_usage_summary_window` in `What the fix does not cover`. |
| 3 | Minor (note) | Exact index-name `EXPLAIN` assertions on 5,000 rows could be cost-sensitive on HorizonDB in the later `--all-providers` run. | **Acknowledged:** Recorded under Follow-ups for the combined-branch `--all-providers` run. |
| 4 | Minor (cleanup) | `allCredentials()` doc comment sat above private `_mapCredentialRow` in `provider-store.ts`. | **Fixed:** Moved the doc comment back above `allCredentials()`. |
| 5 | Minor (cleanup) | Unused `_workflowDecisionCapability` and `_workflowDecisionProviderBindings` entries remained in `worker.ts`'s private `_spawnSdkClient` type. | **Fixed:** Removed the two unused declarations. |
| 6 | Minor (note) | `sharedCredentials()` ordering relies on `ORDER BY` inside `cms_provider_shared_credentials()`. | **Acknowledged:** Reviewer confirmed no change required (`getWorkflowCapabilities` sorts its own copy; PG16 test verifies order). |

## Compatibility

No public SDK export, management-client method, Web API route, MCP tool, event schema, or stored JSON contract changed or broke. No existing test assertion was edited or deleted; `provider-inference-operations.test.js` only gained an appended `describe` block, and `workflow-decision-credential-reads.test.mjs` is a new file.

### Rules relaxed for this change

| Relaxed rule | Why the fix requires it | Exact scope touched | Owner approval |
|---|---|---|---|
| `sql-migration` | Adding two composite indexes, decoupling `cms_provider_usage_summary_rows` from `SETOF provider_usage_ledger`, and adding `cms_provider_shared_credentials()` without inline SQL require one new CMS migration. | New migration `0107` (`decision_performance`): `packages/sdk/src/migrations/decision-performance-0107.ts`, `packages/sdk/src/migrations/0107_diff.md`, and 2-line registration in `packages/sdk/src/cms-migrations.ts`. Objects changed: indexes `provider_inference_operations_owner_settled` and `provider_inference_operations_provider_settled`; functions `cms_provider_usage_summary_rows`, `cms_provider_usage_summary_rows_cluster`, and `cms_provider_shared_credentials`. | Approved by Affan Dar on 2026-12-11 (PST) in the starting Blackfinger session for issue #343. |
| `existing-test-edit` | Adding migration `0107` changes the directory listing and `cms-migrations.ts` blob hash pinned by `tool-composition-historical.test.js`. | Only `packages/sdk/test/fixtures/composition-migrations.json`: update `src/cms-migrations.ts` blob SHA-1 and add entries for `src/migrations/0107_diff.md` and `src/migrations/decision-performance-0107.ts`. No test assertions edited. | Approved by Affan Dar on 2026-12-11 (PST) for migration pin files only. |

### Exact Existing Test/Fixture Diff Check

Verified with `git diff --stat c8bf99310195...HEAD -- packages/sdk/test/` and `git diff c8bf99310195...HEAD -- packages/sdk/test/fixtures/composition-migrations.json`:

```diff
--- a/packages/sdk/test/fixtures/composition-migrations.json
+++ b/packages/sdk/test/fixtures/composition-migrations.json
@@ -1,7 +1,7 @@
 [
   {
     "path": "src/cms-migrations.ts",
-    "blob": "cf16049e6da43edffd0921193bdde6bb1ec8d8e8"
+    "blob": "d3c75eb7a427563bacfb04879c2c1c01a5d620c8"
   },
@@ -263,6 +263,10 @@
+  {
+    "path": "src/migrations/0107_diff.md",
+    "blob": "266d8ad12a8d421e484257f8d40b0bca8f34ce2d"
+  },
@@ -283,6 +287,10 @@
+  {
+    "path": "src/migrations/decision-performance-0107.ts",
+    "blob": "910208d2ceb61cb3284fcbc388428d7c8d3309d7"
+  },
```

## Changelog entry

- **Decision performance (#343):** Added CMS migration `0107` (`decision_performance`) with two concurrent partial composite indexes on `provider_inference_operations`. Replaced `cms_provider_usage_summary_rows` and `cms_provider_usage_summary_rows_cluster` with explicit 13-column `RETURNS TABLE` definitions and indexable owner predicates. Added `cms_provider_shared_credentials()` so Workflow Decision Start and `getWorkflowCapabilities()` read only shared credentials once per request.

## Follow-ups

1. **Single-CTE usage pivots:** Refactor `cms_provider_usage_summary` and `cms_provider_usage_agents` to compute pivots from one CTE. Issue #343 notes this as future work.
2. **Non-admin owner indexability on remaining `0097` functions:** Apply the `= / IS NULL` owner predicate to `cms_provider_usage_totals`, `cms_provider_usage_daily`, `cms_provider_usage_breakdown`, and `cms_provider_usage_breakdown_cluster`. Non-admin calls would then use `provider_inference_operations_owner_settled`.
3. **Combined-branch `--all-providers` check:** Run `./scripts/run-tests.sh --all-providers` on the combined branch and verify the two `EXPLAIN` index-name assertions under HorizonDB's planner cost model.
