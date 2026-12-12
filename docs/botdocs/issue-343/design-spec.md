# Issue #343 Design Spec — Decision Performance

- **Status:** Proposal
- **Repository:** `microsoft/PilotSwarm`
- **Stacked base branch:** `waldemort/issue-175-deleting-a-live-session-should-close-its` (`c8bf993101952cff5714a1ce63a876577faa5a87`, migration `0106`)
- **Upstream main at branch creation:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

Per-owner and per-provider Decision usage reads scan every settled operation in the time window because the inference ledger lacks matching composite indexes. The usage summary helper also returns the chat ledger table type by position, so any future chat ledger column breaks usage queries at call time. Each Workflow Decision Start also reads every provider row and personal secret two or three times. It should read only shared rows once per request.

This change adds CMS migration `0107` with two partial composite indexes, explicit `RETURNS TABLE` definitions for the summary-row helpers, and a shared-only credential stored procedure. It also caches the shared credential read per Start request across capability checks and provider binding resolution.

## Background

PilotSwarm stores chat turn token usage in `provider_usage_ledger` and Workflow Decision token usage in `provider_inference_operations`. Summary reports union both tables to build per-owner, per-provider, and cluster usage pivots. When a person or agent starts a Workflow with Decision nodes, the SDK reads `provider_instances`. It checks Decision availability and pins each Decision node to a shared provider incarnation.

| Name | Role in repro and fix |
|---|---|
| `provider_inference_operations` | Token ledger for non-chat inference calls, filtered by `settled_at`, `owner_user_id`, and `provider_name`. |
| `cms_provider_usage_summary_rows` | SQL helper that unions `provider_usage_ledger` and settled `provider_inference_operations` rows. |
| `cms_provider_usage_summary_rows_cluster` | Cluster wrapper over `cms_provider_usage_summary_rows` that masks other users' agent names. |
| `cms_provider_shared_credentials` | New migration `0107` stored procedure that returns only `class = 'shared'` rows from `provider_instances`. |
| `_workflowDecisionCapability` / `_workflowDecisionProviderBindings` | Admission helpers called during Workflow Start to check Decision eligibility and pin shared provider UUIDs. |

## Repro

Consider a cluster with 5,000 settled Decision rows across 50 owners and 10 providers, plus 20 personal providers and 2 shared providers.

| Step | What happens | Observed result or state |
|---|---|---|
| 1 | Query `cms_provider_usage_summary_rows(7, FALSE, ...)` for non-admin user `7`. | `EXPLAIN` shows `Seq Scan on provider_inference_operations` and `Seq Scan on provider_usage_ledger`. |
| 2 | Query `cms_provider_usage_summary_rows(NULL, TRUE, ..., ARRAY['prov-3'])` for provider `prov-3`. | `EXPLAIN` shows `Seq Scan on provider_inference_operations` across all 5,000 rows. |
| 3 | A future migration runs `ALTER TABLE provider_usage_ledger ADD COLUMN extra_col TEXT`. | Next call to `cms_provider_usage_summary_rows` fails with `each UNION query must have the same number of columns`. |
| 4 | Same schema calls `cms_provider_usage_summary_rows_cluster`. | Call fails with `return type mismatch in function declared to return <schema>.provider_usage_ledger`. |
| 5 | A user starts a Workflow containing one Decision node (`start` or `publish_and_start`). | SDK runs `SELECT ... FROM provider_instances` with no `WHERE` clause 2 times (`start`) or 3 times (`publish_and_start`), returning all 20 personal secrets each time. |
| 6 | Portal bootstrap calls `getWorkflowCapabilities()`. | SDK runs `allCredentials()` again, returning all 22 rows including all 20 personal secrets. |

## Why it happens

Three separate choices in the Decision ledger and admission code cause these defects.

1. **Missing composite indexes and unindexable owner predicate.** Migration `0097` added only `(workflow_run_id, node_execution_id, attempt)` and a partial `(settled_at DESC)` index on `provider_inference_operations`. In addition, `cms_provider_usage_summary_rows` filters owner rows with `owner_user_id IS NOT DISTINCT FROM p_viewer`. PostgreSQL does not turn `IS NOT DISTINCT FROM` into a B-tree index condition, so even with an owner index it falls back to a sequential scan.
2. **Table-coupled return type and wildcard select.** Both `cms_provider_usage_summary_rows` and `cms_provider_usage_summary_rows_cluster` declare `RETURNS SETOF provider_usage_ledger`. The base helper selects `l.*` in the first `UNION ALL` arm and 13 positional columns in the second arm. Adding any column to `provider_usage_ledger` changes `l.*` and the return composite type at call time.
3. **Unfiltered repeated credential reads.** `_workflowDecisionCapability`, `_workflowDecisionProviderBindings`, and `getWorkflowCapabilities` each call `store.allCredentials()`. That method reads every row in `provider_instances`, including `class = 'personal'` rows and their `secret_ref` payloads. `workflow/service.ts` invokes `host.decisionCapability()` and `host.resolveDecisionProviderBindings()` sequentially on every Decision Start, and invokes `host.decisionCapability()` twice on `publish_and_start`, with no per-request sharing.

### File Evidence

| Defect | File | Lines | Symbol |
|---|---|---|---|
| Missing indexes | `packages/sdk/src/migrations/provider-inference-operations-0097.ts` | 39–45 | `provider_inference_operations_settled` |
| Positional `SETOF` & `IS NOT DISTINCT FROM` | `packages/sdk/src/migrations/provider-inference-operations-0097.ts` | 363–385 | `cms_provider_usage_summary_rows` |
| Cluster wrapper `SETOF` coupling | `packages/sdk/src/cms-migrations.ts` | 687–696 | `cms_provider_usage_summary_rows_cluster` |
| Unfiltered `allCredentials()` | `packages/sdk/src/provider-store.ts` | 652–667 | `ProviderStore.allCredentials` |
| Repeated management reads | `packages/sdk/src/management-client.ts` | 2400–2538, 3112 | `_workflowDecisionCapability`, `_workflowDecisionProviderBindings`, `getWorkflowCapabilities` |
| Repeated client reads | `packages/sdk/src/client.ts` | 840–860 | `_workflowDecisionCapability`, `_workflowDecisionProviderBindings` |
| Sequential Start calls | `packages/sdk/src/workflow/service.ts` | 1008–1016, 1269–1289, 1327–1331 | `startAgentModels`, `startDecisionProviderBindings` |

## The fix

Migration `0107` (`decision_performance`) adds two partial composite indexes concurrently. It replaces both summary-row functions with explicit 13-column `RETURNS TABLE(...)` definitions and B-tree-indexable owner predicates. It also adds `cms_provider_shared_credentials()` filtering `WHERE class = 'shared'`. On the TypeScript side, `ProviderStore.sharedCredentials()` calls that stored procedure, and each Workflow Start host memoizes one shared-credential read across capability checks and binding resolution.

The same repro with the fix applied:

| Step | What happens | Observed result or state (changed steps in bold) |
|---|---|---|
| 1 | Query `cms_provider_usage_summary_rows(7, FALSE, ...)` for non-admin user `7`. | **Changed:** `EXPLAIN` uses `Index Scan using provider_usage_ledger_owner` and `Bitmap Index Scan on provider_inference_operations_owner_settled`. |
| 2 | Query `cms_provider_usage_summary_rows(NULL, TRUE, ..., ARRAY['prov-3'])` for provider `prov-3`. | **Changed:** `EXPLAIN` uses `Index Scan using provider_usage_ledger_provider` and `Bitmap Index Scan on provider_inference_operations_provider_settled`. |
| 3 | A future migration runs `ALTER TABLE provider_usage_ledger ADD COLUMN extra_col TEXT`. | **Changed:** `cms_provider_usage_summary_rows` selects 13 explicit columns into explicit `RETURNS TABLE(...)` and succeeds. |
| 4 | Same schema calls `cms_provider_usage_summary_rows_cluster`. | **Changed:** `cms_provider_usage_summary_rows_cluster` returns the same explicit 13-column `TABLE(...)` and succeeds. |
| 5 | A user starts a Workflow with a Decision node (`start` or `publish_and_start`). | **Changed:** SDK calls `cms_provider_shared_credentials()` **once**, returning only the 2 shared rows and zero personal secrets. |
| 6 | Portal bootstrap calls `getWorkflowCapabilities()`. | **Changed:** SDK calls `cms_provider_shared_credentials()` once, returning only the 2 shared rows. |

Failure path trace for per-request memoization:

| Step | What happens | State after step |
|---|---|---|
| 1 | First `loadSharedCredentials()` call in a request fails with a transient DB error. | Memoized promise resets to `null` and the error propagates to the caller. |
| 2 | A subsequent retry or new request invokes `loadSharedCredentials()`. | A fresh `cms_provider_shared_credentials()` query runs instead of replaying a stuck rejection. |

## What the fix does not cover

1. **Single-CTE summary and agent pivot refactor.** `cms_provider_usage_summary` and `cms_provider_usage_agents` still invoke `cms_provider_usage_summary_rows` once per pivot block (daily, model, class, agent). Issue #343 marks that refactor as future work.
2. **Other 0097 usage functions and generic SQL-function window plans.** `cms_provider_usage_totals`, `cms_provider_usage_daily`, `cms_provider_usage_breakdown`, and `cms_provider_usage_breakdown_cluster` still keep `IS NOT DISTINCT FROM p_viewer` for non-admin reads. Example: a non-admin calling `usageTotals(7, false, {})` still scans settled rows unless `p_owner` or `p_provider` is supplied. Also, `cms_provider_usage_summary_window` is a scalar SQL function planned generically before PG18, whereas PL/pgSQL pivot queries get custom plans.
3. **Chat and agent model admission reads.** `_checkWorkflowAgentModel` and `_resolveCreationModel` still call `allCredentials()` because chat and agent sessions may select personal providers owned by the caller.
4. **In-session `decide` tool caching.** `decision-tools.ts` already caches `allCredentials()` for 5 seconds and has existing unit tests asserting that call. Changing it is outside issue #343.
5. **Redacting shared `secret_ref` payloads inside `sharedCredentials()`.** Shared providers may use API keys, config env refs, or workload identity, and `resolveQualifiedDecisionProviderCredential` validates non-empty credentials. Returning full `ProviderCredential` rows for `class = 'shared'` keeps `sharedCredentials()` type-compatible without changing admission rules.

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Add an inline `WHERE class = 'shared'` query in `ProviderStore`. | Repository rules forbid new inline SQL in provider classes; migration `0107` already exists and can host `cms_provider_shared_credentials()`. |
| Keep `IS NOT DISTINCT FROM p_viewer` in `cms_provider_usage_summary_rows`. | Live PostgreSQL 16 `EXPLAIN` proved the planner ignores `(owner_user_id, settled_at DESC)` under `IS NOT DISTINCT FROM` and runs a `Seq Scan`. |
| Create the two new indexes inside one transaction (`CREATE INDEX IF NOT EXISTS`). | Non-concurrent index creation takes a `SHARE` lock that blocks live Decision claim and settle writes during rollout. Using `steps` with `CREATE INDEX CONCURRENTLY` avoids write stalls, matching migration `0104`. |
| Cache shared credentials across requests with a TTL on `PilotSwarmManagementClient`. | Admission must read fresh shared provider state on each Start so rotated or removed providers take effect immediately. Memoization is strictly per request. |

## Compatibility and risks

- **Public surfaces unchanged:** No SDK method, Web API route, MCP tool, event schema, or stored JSON shape is removed or changed. `ProviderStore.sharedCredentials()` and `PilotSwarmClient._workflowDecisionAdmission()` are strictly additive.
- **Test-double compatibility:** Callers fall back to `store.allCredentials()` when a minimal mock omits `sharedCredentials()`. Existing unit tests pass without edits.
- **Rolling deploy safety on `DROP FUNCTION` + `CREATE FUNCTION`:** Step 0 replaces `cms_provider_usage_summary_rows` and `cms_provider_usage_summary_rows_cluster` inside a single `BEGIN; ... COMMIT;` transaction with `lock_timeout = '5s'`. No TypeScript code calls either helper directly; all callers are SQL/PLpgSQL functions returning `JSONB`. Live PostgreSQL 16 verification confirmed that warm connections calling `cms_provider_usage_summary`, `cms_provider_usage_agents`, and `cms_provider_usage_agents_cluster` before and after migration `0107` succeed without plan-type errors.
- **Partial index predicate:** Both new indexes filter `WHERE settled_at IS NOT NULL`, matching `provider_inference_operations_settled` and every settled reporting query. Unsettled rows are excluded from the indexes, keeping index size smaller and avoiding write amplification on claim.
- **Stacked branch note:** This branch starts from `waldemort/issue-175-deleting-a-live-session-should-close-its` (`0106`), so migration `0107` follows `0106` without version collision.

## Rules relaxed for this change

| Relaxed rule | Why the fix requires it | Exact scope touched | Owner approval |
|---|---|---|---|
| `sql-migration` | Adding two composite indexes, decoupling `cms_provider_usage_summary_rows` from `SETOF provider_usage_ledger`, and adding `cms_provider_shared_credentials()` without inline SQL require one new CMS migration. | New migration `0107` (`decision_performance`): `packages/sdk/src/migrations/decision-performance-0107.ts`, `packages/sdk/src/migrations/0107_diff.md`, and 2-line registration in `packages/sdk/src/cms-migrations.ts`. Objects changed: indexes `provider_inference_operations_owner_settled` and `provider_inference_operations_provider_settled`; functions `cms_provider_usage_summary_rows`, `cms_provider_usage_summary_rows_cluster`, and `cms_provider_shared_credentials`. | Approved by Affan Dar on 2026-12-11 (PST) in the starting Blackfinger session for issue #343. |
| `existing-test-edit` | Adding migration `0107` changes the directory listing and `cms-migrations.ts` blob hash pinned by `tool-composition-historical.test.js`. | Only `packages/sdk/test/fixtures/composition-migrations.json`: update `src/cms-migrations.ts` blob SHA-1 and add entries for `src/migrations/0107_diff.md` and `src/migrations/decision-performance-0107.ts`. No test assertions edited. | Approved by Affan Dar on 2026-12-11 (PST) for migration pin files only. |

## Source References

| Claim | Repo | File and lines | Pinned commit |
|---|---|---|---|
| `provider_usage_ledger` schema & indexes | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:9914-9937` | `c8bf99310195` |
| `provider_inference_operations` & summary rows | `pilotswarm` | `packages/sdk/src/migrations/provider-inference-operations-0097.ts:15-45,363-386` | `c8bf99310195` |
| Cluster summary rows wrapper | `pilotswarm` | `packages/sdk/src/cms-migrations.ts:687-696` | `c8bf99310195` |
| Migration `0104` concurrent index `steps` pattern | `pilotswarm` | `packages/sdk/src/migrations/workflow-rerun-0104.ts:17-37` | `c8bf99310195` |
| Stacked base migration `0106` | `pilotswarm` | `packages/sdk/src/migrations/turn-control-soft-delete-0106.ts:1-62` | `c8bf99310195` |
| `ProviderStore.allCredentials` | `pilotswarm` | `packages/sdk/src/provider-store.ts:652-667` | `c8bf99310195` |
| Management Decision admission & capabilities | `pilotswarm` | `packages/sdk/src/management-client.ts:2400-2538,2842,3108-3126` | `c8bf99310195` |
| SDK client Decision admission | `pilotswarm` | `packages/sdk/src/client.ts:840-860` | `c8bf99310195` |
| Worker and session-proxy Decision host wiring | `pilotswarm` | `packages/sdk/src/worker.ts:1261-1262`, `packages/sdk/src/session-proxy.ts:3298-3299` | `c8bf99310195` |
| Workflow Decision Start sequence | `pilotswarm` | `packages/sdk/src/workflow/service.ts:1008-1016,1269-1289,1327-1331` | `c8bf99310195` |
| Migration pin fixture & test | `pilotswarm` | `packages/sdk/test/local/tool-composition-historical.test.js:38-49`, `packages/sdk/test/fixtures/composition-migrations.json` | `c8bf99310195` |
