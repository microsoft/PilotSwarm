# Implementation Report — Issue 516: Forward Paging From Sequence 0 in Session Events

**Status:** Implemented
**Repository:** `microsoft/PilotSwarm`
**Branch:** `waldemort/issue-516-getsessionevents-after-seq-0-returns-the`
**Base SHA (`origin/main`):** `e72cfe00e24789d31ffe01a3d436da98e38e20dc`
**Issue:** [microsoft/PilotSwarm#516](https://github.com/microsoft/PilotSwarm/issues/516)

---

## What Changed and Why

PostgreSQL function `cms_get_session_events` previously checked `p_after_seq IS NOT NULL AND p_after_seq > 0`. Passing `0` fell through to the `ELSE` branch and returned the newest page instead of the oldest page. Callers trying to forward-page from sequence `0` silently missed older events.

| Area | Change |
|---|---|
| CMS migration `0110` | Added `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts` and `0110_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`. Replaced both 3-arg and 4-arg overloads of `cms_get_session_events` with `p_after_seq >= 0`, keeping signatures and `RETURNS SETOF session_events` unchanged. |
| Client and UI callers | Updated `WebPilotSwarmSession._catchUp`, `PilotSwarmSession._poll`, and `PilotSwarmUiController.syncSessionEvents` to omit `afterSeq` (`undefined`) when `lastSeenSeq` or `lastSeq` is `0`, preserving latest-page initial catch-up. |
| Docs and descriptions | Updated MCP `get_session_events` description and `after_seq` schema, SDK JSDoc on `SessionCatalogProvider` and `PilotSwarmManagementClient`, Web API `protocol.js` + regenerated `generated-op-methods.ts`, `docs/api/reference.md`, `docs/api/building-a-custom-ux.md`, and `docs/formal/SessionEventWake.tla` comment. |
| Tests and pin fixture | Added PG16 integration (`cms-events-after-seq-zero.test.js`), SDK unit (`session-events-after-seq-zero-0110.test.mjs`), UI (`sync-events-cursor.test.mjs`), and MCP (`get-session-events-cursor.unit.mjs`) tests. Appended a `0110` shape test to `cms-migrations-shape.test.mjs` and updated `composition-migrations.json`. |

---

## Deviations From Specs

- Updated `docs/api/reference.md` and `docs/api/building-a-custom-ux.md` after Review Round 1. Both Web API guides now match `protocol.js` and omit `afterSeq` on initial connect.
- Registered `packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` in `packages/app/package.json` (`test:mcp`) so CI executes the new MCP unit test automatically.
- Removed the duplicate migration-shape test from `session-events-after-seq-zero-0110.test.mjs` after Review Round 1, leaving `cms-migrations-shape.test.mjs` as the single migration-shape owner.

---

## Test Results

All tests ran on `pse-devws4-builder-0` with Node `24.22.1`, ambient `PG*` and `AZURE_*` variables unset, and disposable PostgreSQL `16.15` on `127.0.0.1:5510`. New regression tests were written first and verified to fail before the fix (TDD RED).

| Command | Result | Details |
|---|---|---|
| `npm run build` | Passed | Built `pilotswarm-sdk`, `pilotswarm-horizon-store`, and `pilotswarm` cleanly. |
| `npm run lint` | Passed | `tsc --noEmit` returned `0` errors. |
| `node scripts/check-repository-privacy.mjs` | Passed | `3376` indexed files; `0` findings. |
| `node --test packages/sdk/test/unit/session-events-after-seq-zero-0110.test.mjs packages/sdk/test/unit/cms-migrations-shape.test.mjs packages/sdk/test/unit/web-client-op-coverage.test.mjs packages/sdk/test/unit/regen-opening.test.mjs` | Passed | `17/17` passed (`0` failed). |
| `node --test packages/sdk/api/test/protocol.test.mjs packages/app/ui/core/test/sync-events-cursor.test.mjs packages/app/ui/core/test/store-batch-and-blocks.test.mjs packages/app/ui/core/test/outbox-reconcile.test.mjs packages/app/ui/core/test/workflow-simplified-final-review.test.mjs packages/app/ui/core/test/fifo-overflow.test.mjs packages/app/ui/core/test/turn-control-history.test.mjs packages/app/web/test/api-router.test.mjs packages/app/mcp/test/unit/get-session-events-cursor.unit.mjs` | Passed | `93/93` passed (`0` failed). |
| `npm run test:mcp --workspace=pilotswarm` | Passed | All MCP unit suites passed, including `dispatch.unit.mjs` (`61/61`) and `get-session-events-cursor.unit.mjs` (`1/1`). |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/cms-events-after-seq-zero.test.js test/local/cms-event-type-filter.test.js test/local/cms-read-bounds.integration.test.js test/local/session-event-wake.test.js test/local/tool-composition-historical.test.js test/local/pg-migrator.test.js` | Passed | `6/6` files, `23/23` tests passed on local PG `16.15`. |

---

## Review Rounds

### Round 1 — Approved (`0` blockers, `4` important, `5` minor)

| Finding | Severity | Action taken |
|---|---|---|
| `docs/api/reference.md` still showed old `getSessionEvents` summary | Important | Fixed: updated table row to match `protocol.js`. |
| `docs/api/building-a-custom-ux.md` sent `afterSeq: 0` when `lastSeq = 0` | Important | Fixed: omitted `afterSeq` when `lastSeq === 0` and added explanatory comment. |
| `design-spec.md` and `0110_diff.md` upgrade note understated automatic apply and older SDK impact | Important | Fixed: documented automatic apply in `PgSessionCatalogProvider.initialize()`, upgrade order, and SDK upgrade requirement in both files; refreshed `composition-migrations.json`. |
| Migration `0110` not yet verified on live HorizonDB | Important | Deferred to Follow-ups (workflow dev-pod rules prohibit HorizonDB runs in this step). |
| Duplicate migration-shape assertions in `session-events-after-seq-zero-0110.test.mjs` | Minor | Fixed: removed duplicate test; `cms-migrations-shape.test.mjs` owns migration-shape checks. |
| Upgrade test used `ps_mig0110_*` instead of `ps_test_` prefix | Minor | Fixed: switched to `ps_test_mig0110_*` and `ps_test_q"0110_*`. |
| Fixed `setTimeout(20)` waits in client cursor unit tests | Minor | Fixed: replaced with bounded `waitFor(...)` polling helper. |
| MCP unit test name overstated mock paging proof | Minor | Fixed: renamed test to state it verifies docs and cursor forwarding. |
| `packages/app/package.json` `test:mcp` line edited to register new unit test | Minor | Noted; no existing test edited or weakened. |

---

## Compatibility

No existing public surface was removed or renamed, and no existing test assertion was weakened or deleted. Two owner-approved rules were relaxed for this issue only.

### Rules Relaxed for This Change

| Rule | Why required | Exactly what it touched | Approval |
|---|---|---|---|
| `sql-migration` | The bug lives in PostgreSQL function `cms_get_session_events` (`p_after_seq > 0`). Fixing it at the right layer without hacks requires replacing both overloads in a new CMS migration. | Added CMS migration `0110` (`session_events_after_seq_zero`) in `packages/sdk/src/migrations/session-events-after-seq-zero-0110.ts`, registered in `packages/sdk/src/cms-migrations.ts`, with diff note `packages/sdk/src/migrations/0110_diff.md`. Replaces 3-arg `cms_get_session_events(TEXT, BIGINT, INT)` and 4-arg `cms_get_session_events(TEXT, BIGINT, INT, TEXT[])` with `p_after_seq >= 0`. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |
| `existing-test-edit` | `packages/sdk/test/local/tool-composition-historical.test.js` pins the exact file list and SHA-1 blob hashes of `src/cms-migrations.ts` and `src/migrations/*` in `composition-migrations.json`. Adding migration `0110` requires updating that pin file. | Updated `packages/sdk/test/fixtures/composition-migrations.json`: updated blob hash for `src/cms-migrations.ts` (`4b2d5c05...` -> `581a9207...`) and added entries for `src/migrations/0110_diff.md` (`1f63ed2b...`) and `src/migrations/session-events-after-seq-zero-0110.ts` (`00df5142...`). Appended one additive test to `packages/sdk/test/unit/cms-migrations-shape.test.mjs` with zero existing lines modified. | Owner approval (Affan Dar, 2026-12-12 21:09 PST) for issue 516 only. |

### Audit Commands Verified

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test packages/app/ui/core/test packages/app/mcp/test
```

Only `packages/sdk/test/fixtures/composition-migrations.json` had an existing line changed (`src/cms-migrations.ts` blob SHA-1 plus two added entries). All other test changes are purely additive (`cms-migrations-shape.test.mjs` append plus four new test files).

---

## Changelog entry

- **CMS / Session Events (`#516`, migration `0110`):** Passing `after_seq: 0` (`afterSeq: 0`) now returns the first event page (oldest first). Omitting `after_seq` (`NULL` / `undefined`) still returns the latest page. Updated `WebPilotSwarmSession`, `PilotSwarmSession`, and `PilotSwarmUiController` to omit `afterSeq` when `lastSeenSeq === 0`. Upgrade note: `PgSessionCatalogProvider.initialize()` applies migration `0110` automatically at startup; upgrade portals alongside or before workers, and upgrade external `pilotswarm-sdk` consumers.

---

## Follow-ups

- Run the targeted CMS migration and event-paging tests (`cms-events-after-seq-zero.test.js`, `pg-migrator.test.js`, `tool-composition-historical.test.js`, `cms-event-type-filter.test.js`, `cms-read-bounds.integration.test.js`) against live HorizonDB (`--all-providers`) in the release/provider qualification stage.
