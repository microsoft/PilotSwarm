# Implementation Report — Issue 175: Close Open Turn Controls on Session Soft Delete

**Status:** Implemented and Approved (Review Round 1)
**Repository:** `microsoft/PilotSwarm` (base commit `03c00d0d3` on `origin/main`)
**Branch:** `waldemort/issue-175-deleting-a-live-session-should-close-its`
**Issue:** [microsoft/PilotSwarm#175](https://github.com/microsoft/PilotSwarm/issues/175)

---

## What Changed and Why

Soft-deleting a live session through `cms_soft_delete_session` left open turn controls without `session.control_outcome` events. It also left carried steers unclosed and `sessions.active_turn_index` non-null. Every other terminal path closes controls in SQL (`cms_update_session`).

This change adds self-contained CMS migration `0106` (`turn_control_soft_delete`) replacing `cms_soft_delete_session(p_session_id TEXT)`. The procedure locks the `sessions` row `FOR UPDATE` first (matching migration `0105`) and keeps the system-session guard (`Cannot delete system session`). When the row exists, it calls `cms_turn_close_all(p_session_id, 'terminal')`, clears `active_turn_index = NULL`, and sets `deleted_at = now()`.

| File | Change |
|---|---|
| `packages/sdk/src/migrations/turn-control-soft-delete-0106.ts` | New migration `0106` replacing `cms_soft_delete_session`. |
| `packages/sdk/src/migrations/0106_diff.md` | Companion diff note for migration `0106`. |
| `packages/sdk/src/cms-migrations.ts` | Registered `0106` (`turn_control_soft_delete`) after `0105`. |
| `packages/sdk/test/fixtures/composition-migrations.json` | Updated `src/cms-migrations.ts` blob hash and added the two `0106` files (relaxed pin file). |
| `packages/sdk/test/local/turn-control-cms.test.js` | Appended six regression and guard tests for migration `0106` (zero deletions). |
| `docs/botdocs/issue-175/*.md` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. |

---

## Deviations from the Specs

- **Added sixth regression test after Review Round 1:** Appended one direct-`UPDATE` soft-delete revive test to `turn-control-cms.test.js` to keep `cms_turn_lifetime_reset` directly covered. Updated `test-spec.md` with Case 4 wording and Case 6.
- **Additional targeted suite run:** Also ran `test/local/turn-control-convert-cms.test.js` (16 tests) alongside the suites listed in the initial `test-spec.md`.

---

## Verification Results

All tests ran on Node `24.22.1` against disposable local PostgreSQL 16 with `PG*` and `AZURE_*` unset. The all-providers matrix (PostgreSQL 16 and HorizonDB) runs later on the combined branch.

### TDD Red Phase (before migration `0106`)

| Command | Result | Detail |
|---|---|---|
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-cms.test.js` | 4 failed, 27 passed | Cases 1, 2, 4, and 5 failed on stale `active_turn_index`, unclosed controls, and missing `0106`; all 26 existing tests and guard Case 3 passed. |

### Final Green Phase (after migration `0106` and merge with latest `origin/main`)

| Command | Result | Counts |
|---|---|---|
| `npm run build` | Passed | All 3 workspaces (`pilotswarm-sdk`, `pilotswarm-horizon-store`, `pilotswarm`) built cleanly. |
| `node scripts/check-repository-privacy.mjs` | Passed | 0 findings across all indexed files. |
| `node --test packages/sdk/test/unit/cms-migrations-shape.test.mjs` | Passed | 5 passed, 0 failed. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-cms.test.js` | Passed | 32 passed, 0 failed (26 existing including unchanged revive test + 6 new `0106` tests). |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/turn-control-convert-cms.test.js` | Passed | 16 passed, 0 failed. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/tool-composition-historical.test.js` | Passed | 2 passed, 0 failed. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/pg-migrator-session.test.js` | Passed | 3 passed, 0 failed. |
| `GITHUB_TOKEN=unused-no-llm-calls npm exec --workspace=pilotswarm-sdk -- vitest run test/local/sweeper-final-check.test.js` | Passed | 18 passed, 0 failed. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/session-event-wake.test.js` | Passed | 8 passed, 0 failed. |

---

## Review Rounds

### Round 1 — Verdict: `approved` (reviewed commit `a0828cfa1`)

No blockers were found. Every non-blocking finding was addressed or documented:

| Severity | Finding | Resolution |
|---|---|---|
| Important | Revive close path (`cms_turn_lifetime_reset`) lost direct coverage once `softDeleteSession` closed controls first. | Fixed: appended test Case 6 in `turn-control-cms.test.js` using a direct `UPDATE sessions SET deleted_at = now()` followed by `createSession`. |
| Minor | Case 4 RED description overstated what the race test proves before `0106`. | Fixed: clarified Case 4 RED column in `test-spec.md`. |
| Minor | `FOR UPDATE` in `0106` is stronger than `FOR NO KEY UPDATE` and runs `close_all` before the `UPDATE` trigger; keep in mind for stacked changes. | Acknowledged: follows the owner brief and migration `0105` lock order; recorded in Follow-ups for the two stacked branches. |
| Minor | Test Case 3 passes on `0096` too (acts as a regression guard rather than fail-before-fix). | Acknowledged: documented as an explicit guard in `test-spec.md`. |
| Minor | `impl-spec.md` referenced `implementation-report.md` before the publish visit created it. | Resolved: `implementation-report.md` is now committed on the branch. |

---

## Compatibility

No existing test assertion was edited or deleted, and no SDK export, API route, MCP tool, CLI flag, event type, or stored-procedure signature changed. The revive test in `packages/sdk/test/local/turn-control-cms.test.js` passes completely unchanged.

### Rules relaxed for this change

| Rule | Why the fix needs it | Exact scope touched | Approval |
|---|---|---|---|
| `sql-migration` | Closing turn controls atomically for all six delete callers requires replacing `cms_soft_delete_session` in SQL. | One new migration `0106` (`packages/sdk/src/migrations/turn-control-soft-delete-0106.ts`, `0106_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`). Replaces only `cms_soft_delete_session(TEXT)`. | Owner Affan Dar relaxed `sql-migration` on 2026-12-11 (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | `tool-composition-historical.test.js` pins the exact file list and git blob hashes of `src/cms-migrations.ts` and `src/migrations/*`. | Only `packages/sdk/test/fixtures/composition-migrations.json`: update `src/cms-migrations.ts` blob hash and add entries for `src/migrations/0106_diff.md` and `src/migrations/turn-control-soft-delete-0106.ts`. Zero assertions in any test file are edited. | Owner Affan Dar relaxed `existing-test-edit` for migration pin files only on 2026-12-11 (PST) in the Blackfinger session that started this run. |

### Exact edited lines in test folders

Checked with `git diff --stat origin/main...HEAD` and `git diff origin/main...HEAD -- packages/sdk/test`:

- `packages/sdk/test/local/turn-control-cms.test.js`: append-only (`+184 / -0` lines at EOF); zero existing lines modified or removed.
- `packages/sdk/test/fixtures/composition-migrations.json` (relaxed pin file): `+9 / -1` lines:

```diff
   {
     "path": "src/cms-migrations.ts",
-    "blob": "9bf05b1a7d3970db72d53312826030a4c51374d5"
+    "blob": "cf16049e6da43edffd0921193bdde6bb1ec8d8e8"
   },
...
+  {
+    "path": "src/migrations/0106_diff.md",
+    "blob": "1a99b365d0c0c88e2b38f2930d996ed4b1c9f261"
+  },
...
+  {
+    "path": "src/migrations/turn-control-soft-delete-0106.ts",
+    "blob": "e31e03c4e3e45d67f68228358aaf3cb01a910fb6"
+  },
```

---

## Changelog entry

- **SDK / CMS (migration `0106`):** `cms_soft_delete_session` now locks the `sessions` row `FOR UPDATE`, closes open turn controls and carried steers with `terminal`, and clears `active_turn_index` (#175).

---

## Follow-ups

- Run the full `--all-providers` matrix (PostgreSQL 16 and HorizonDB) on the combined branch before release.
- Keep `0106`'s `FOR UPDATE` + `cms_turn_close_all`-before-`UPDATE` lock order in mind when stacking the next two migrations on this branch.
- Track a separate follow-up for the Resource Manager's 24-hour `purge_old_events` scope on live sessions (noted in issue #175).
