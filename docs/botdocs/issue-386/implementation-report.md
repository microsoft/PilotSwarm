# Implementation Report — Issue 386: Attempt-Scoped Fence on CMS Turn-Control Writeback

**Status:** Ready for Merge (Review Approved in Round 2)
**Repository:** `microsoft/PilotSwarm`
**Branch:** `waldemort/issue-386-a-cancelled-turn-attempt-s-cms-writeback`
**Stacked base:** `waldemort/issue-343-decision-performance-inference-ledger-in` (`65664e9e5`, migration `0107`)
**Upstream main:** `03c00d0d3`
**Issue:** [microsoft/PilotSwarm#386](https://github.com/microsoft/PilotSwarm/issues/386)

---

## Summary

This change fixes [microsoft/PilotSwarm#386](https://github.com/microsoft/PilotSwarm/issues/386) by adding CMS migration `0108` (`turn_control_attempt_fence`) stacked after migration `0107`. Each `runTurn` turn-control attempt generates a UUID (`attemptId`) and passes it to `cms_turn_start` and `cms_complete_turn_writeback`. When a cancelled attempt's delayed writeback arrives after a retry started at the same turn index, PostgreSQL skips the `sessions` update and returns `false`. The retry stays active for Stop and Steer, while the stale attempt's metrics are still recorded.

---

## What Changed and Why

| Component | Change | Reason |
|---|---|---|
| `packages/sdk/src/migrations/turn-control-attempt-fence-0108.ts` & `0108_diff.md` | Added nullable `sessions.active_turn_attempt TEXT`; added optional trailing `p_attempt TEXT DEFAULT NULL` to `cms_turn_start` and `p_attempt_id TEXT DEFAULT NULL` to `cms_complete_turn_writeback`; reset `active_turn_attempt = NULL` in `cms_turn_lifetime_reset` and `cms_archive_system_session_for_restart`. | Migration `0082` fenced only on `turn_high <= p_turn_index`, which cannot distinguish two attempts at the same turn index. Keeping `active_turn_attempt` pinned to `turn_high` also blocks late writebacks arriving after the winning retry finishes. |
| `packages/sdk/src/cms-migrations.ts` | Registered `0108 turn_control_attempt_fence` directly after `0107`. | Standard sequential CMS migration registration. |
| `packages/sdk/src/cms.ts` | Added optional `attemptId` to `CompleteTurnWritebackInput`, `SessionCatalog.turnStart`, and `PgSessionCatalog`. | Passes 5-arg `cms_turn_start` and 24-arg `cms_complete_turn_writeback` when supplied, and keeps 4-arg / 23-arg dispatch when omitted. |
| `packages/sdk/src/session-proxy.ts` | Added `attemptId: randomUUID()` to `tc`, checked `lockCut()` before every `turnStart` call inside `cmsRetryCritical`, and passed `attemptId` to `turnStart` and `completeTurnWriteback`. | Distinguishes each `runTurn` attempt and prevents a cancelled attempt's `turnStart` retry loop from overwriting the live retry's `active_turn_attempt`. |
| `packages/sdk/test/fixtures/composition-migrations.json` | Updated `src/cms-migrations.ts` git-blob hash and added entries for `0108_diff.md` and `turn-control-attempt-fence-0108.ts`. | Required migration inventory pin update under the owner's pin-file relaxation. |
| Regression tests | Created `turn-control-attempt-fence-0108.test.mjs` and `turn-control-attempt-fence.test.js`; appended a new `describe` block to `turn-control-cms.test.js`. | Covers RED-to-GREEN SQL fence, 23-arg compatibility, 0107-to-0108 upgrade, lifetime resets, PG16 `runTurnV4` race replay, and `lockCut()` retry stopping. |
| Formal verification | Created `docs/formal/TurnControlAttemptFence.tla` plus four `.cfg` files and indexed the model in `docs/formal/README.md`. | Verifies attempt-fence safety, non-vacuity witness, `0082` fault proof, and documented `AllowLateStart` residual-limit fault proof with exhaustive TLC. |

---

## Deviations from the Initial Specs

1. **Test file placement:** Round 1 appended `runTurnV4` tests to `turn-control-run-turn.test.js`, which lacked a trailing EOF newline and rewrote its last line. Round 1 fixes restored `turn-control-run-turn.test.js` byte-for-byte (`0` diff lines) and moved those tests into `packages/sdk/test/local/turn-control-attempt-fence.test.js`.
2. **Cancelled `turnStart` retry guard:** Added an in-closure `if (lockCut()) return Promise.resolve(null);` check in `session-proxy.ts`. Also added a `runTurnV4` retry-stop test and a PG16 late-start ownership test.
3. **Expanded TLA+ model:** Updated `TurnControlAttemptFence.tla` to separate Duroxide `lockHolder` from DB `activeAttempt`. Added `TurnControlAttemptFence_late_start_fault.cfg` to check the documented residual in-flight `cms_turn_start` limit.

---

## Verification Results

All tests ran on `pse-devws4` with Node `v24.22.1`, ambient `PG*` and `AZURE_*` variables unset, and disposable PostgreSQL `16.15` on `127.0.0.1:55386`.

| Phase / Check | Command | Pass | Fail | Skipped | Result |
|---|---|---|---|---|---|
| RED (before fix) | `node --test packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs` | 0 | 3 | 0 | Failed as expected |
| RED (before fix) | `vitest run test/local/turn-control-attempt-fence.test.js` | 0 | 1 | 0 | Failed as expected (`hasControls: true`) |
| RED (before fix) | `vitest run test/local/turn-control-cms.test.js test/local/turn-control-run-turn.test.js -t "attempt-scoped"` | 0 | 5 | 96 | Failed as expected |
| Build | `npm run build` | — | 0 | — | Passed |
| Typecheck / Lint | `npm run lint` (`tsc --noEmit`) | — | 0 | — | Passed |
| Privacy Gate | `node scripts/check-repository-privacy.mjs` (`3,318` indexed files) | — | 0 | — | Passed |
| Style Linter | `check-spec-style.mjs` on all four `docs/botdocs/issue-386/*.md` files | 4 | 0 | 0 | Passed (`0` findings) |
| Full SDK Unit Suite | `npm run test:unit --workspace=pilotswarm-sdk` | 3,310 | 0 | 1 | Passed |
| Local PG16 Suites (12 files) | `vitest run` (`turn-control-attempt-fence`, `turn-control-cms`, `turn-control-convert-cms`, `turn-control-run-turn`, `workflow-simplified-turn-fence`, `tool-composition-historical`, `cms-turn-metrics.integration`, `lost-lock-shell-cancel`, `workflow-intake-turn`, `workflow-intake-quiet`, `workflow-memory-loss-foreign-cancelled`, `orchestration-composition-rebuild`) | 228 | 0 | 0 | Passed |
| Scripted Live Orchestration | `vitest run test/local/turn-control-orchestration-live.test.js` offline/scripted tests (`-t "late steer\|carry\|carried\|give-up"`; Test 1 requires a live LLM token) | 7 | 0 | 1 | Passed |
| TLC Safety | `TurnControlAttemptFence.cfg` (`FenceEnabled=TRUE`, `AllowLateStart=FALSE`) | — | 0 | — | Passed (`11,851` gen / `5,860` distinct / depth `18`) |
| TLC Witness | `TurnControlAttemptFence_witness.cfg` | — | — | — | Expected violation (`10`-state race-and-recovery trace) |
| TLC `0082` Fault | `TurnControlAttemptFence_fault.cfg` (`FenceEnabled=FALSE`) | — | — | — | Expected violation (`7`-state safety violation) |
| TLC Late-Start Fault | `TurnControlAttemptFence_late_start_fault.cfg` (`AllowLateStart=TRUE`) | — | — | — | Expected violation (`5`-state residual-limit trace) |

---

## Review Rounds

| Round | Verdict | Findings & Resolution |
|---|---|---|
| Round 1 (`81ee24291`) | `changes_required` | **3 blockers fixed:** (1) Guarded `turnStart` retries with `lockCut()` in `session-proxy.ts`, documented the residual single-in-flight-RPC case, and added retry-stop + PG16 late-start tests. (2) Restored `turn-control-run-turn.test.js` byte-for-byte (`0` diff lines) and moved its new tests to `turn-control-attempt-fence.test.js`. (3) Fixed relaxed-rules wording in `design-spec.md` and `impl-spec.md`. **1 important fixed:** Separated `lockHolder` from `activeAttempt` in `TurnControlAttemptFence.tla`, added `AllowLateStart` fault config, and re-ran all 4 TLC configs. **5 minor fixed:** Documented `session.turn_completed` emission, added 23-arg NULL SQL coverage, and refined repro delay wording. Indexed the model in `docs/formal/README.md` and ran the full SDK unit suite plus 6 extra local suites. |
| Round 2 (`1b90e781a`) | `approved` | **0 blockers, 0 important, 2 minor polish items applied:** Added binding commit `1b90e781a` to `docs/formal/README.md`. Added a follow-up inversion comment on the residual late-start test in `turn-control-cms.test.js`. Reviewer independently re-ran all 4 TLC configs on `pse-devws4` and matched all state counts. |

---

## Compatibility

No existing SDK export, Web API route, MCP tool, CLI flag, event payload field, or `RETURNS TABLE` shape changed. No existing test assertion or helper was modified or deleted.

### Rules relaxed for this change

| Rule | Why required | Exact changes touched | Approval |
|---|---|---|---|
| `sql-migration` | Fencing concurrent writebacks at the same turn index requires a new column on `sessions` and updated `cms_turn_start`, `cms_complete_turn_writeback`, `cms_turn_lifetime_reset`, and `cms_archive_system_session_for_restart` procedures. | New migration `0108` (`turn_control_attempt_fence`): adds `sessions.active_turn_attempt TEXT`; updates `cms_turn_start`, `cms_complete_turn_writeback`, `cms_turn_lifetime_reset`, `cms_archive_system_session_for_restart`; adds `0108_diff.md`; registers `0108` in `cms-migrations.ts`. Stacked on `waldemort/issue-343-decision-performance-inference-ledger-in` (`0107`). | Approved by Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | `tool-composition-historical.test.js` pins the exact migration file list and git-blob SHA-1 hashes in `composition-migrations.json`. | Only `packages/sdk/test/fixtures/composition-migrations.json` has edited existing lines (updated `src/cms-migrations.ts` hash and added `0108` entries). `packages/sdk/test/local/turn-control-cms.test.js` receives an appended-only block (`0` deleted or modified lines, allowed by the batch rule). All other new tests live in new files. | Approved by Affan Dar on 2026-12-11 (PST) for migration pin files only. |

### Verification of Existing Test Diffs

Commands run against the stacked base `65664e9e5` (`waldemort/issue-343-decision-performance-inference-ledger-in`):

```bash
git diff --stat 65664e9e5...HEAD
git diff --numstat 65664e9e5...HEAD -- packages/sdk/test/
git diff 65664e9e5...HEAD -- packages/sdk/test/fixtures/composition-migrations.json
```

Exact edited existing lines (only `packages/sdk/test/fixtures/composition-migrations.json`):

```diff
diff --git a/packages/sdk/test/fixtures/composition-migrations.json b/packages/sdk/test/fixtures/composition-migrations.json
index bf3d55387..451bfa52c 100644
--- a/packages/sdk/test/fixtures/composition-migrations.json
+++ b/packages/sdk/test/fixtures/composition-migrations.json
@@ -1,7 +1,7 @@
 [
   {
     "path": "src/cms-migrations.ts",
-    "blob": "d3c75eb7a427563bacfb04879c2c1c01a5d620c8"
+    "blob": "de1a43e306aa1ef4ff0fe8cab5b648dce9003b1a"
   },
   {
     "path": "src/facts-migrations.ts",
@@ -267,6 +267,10 @@
     "path": "src/migrations/0107_diff.md",
     "blob": "266d8ad12a8d421e484257f8d40b0bca8f34ce2d"
   },
+  {
+    "path": "src/migrations/0108_diff.md",
+    "blob": "e6ddfb842b5101b4cab960906fc7a04d3ed29814"
+  },
   {
     "path": "src/migrations/base-agent-v2-0079.ts",
     "blob": "43e8d89bb3bb63bbfd93992f99d3d93f3ccb8c1d"
@@ -363,6 +367,10 @@
     "path": "src/migrations/turn-control-0083.ts",
     "blob": "8b49060c1c97b30984044dc87466a275f21b2ad8"
   },
+  {
+    "path": "src/migrations/turn-control-attempt-fence-0108.ts",
+    "blob": "b6ce4fa4a44076a1b65acdd7d5628cf685f04ab7"
+  },
   {
     "path": "src/migrations/turn-control-soft-delete-0106.ts",
     "blob": "e31e03c4e3e45d67f68228358aaf3cb01a910fb6"
```

---

## Changelog entry

- **SDK / CMS (Migration `0108`, `#386`):** Added an attempt-scoped writeback fence (`sessions.active_turn_attempt`, optional `p_attempt` on `cms_turn_start`, optional `p_attempt_id` on `cms_complete_turn_writeback`). A cancelled attempt's delayed writeback no longer clears the retry's `active_turn_index` or breaks Stop and Steer at the same turn index. Also guarded `turnStart` retries with `lockCut()`.

---

## Follow-ups

1. **Late `cms_turn_end` attempt fencing:** Persist `attemptId` in `.ps-turn-commit.json` for `already-committed` recovery and wire optional `attemptId` through `catalog.turnEnd`. Update the 19 exact-argument assertions in `turn-control-run-turn.test.js` and `workflow-simplified-turn-fence.test.js`.
2. **Orchestration monotonic attempt counter:** A future orchestration version can supply a monotonic attempt counter per retry and gate `cms_turn_start` on it. That closes the residual in-flight RPC window; invert the residual-limit assertion in `turn-control-cms.test.js`.
3. **Multi-provider HorizonDB gate:** Run `./scripts/run-tests.sh --all-providers` (including live HorizonDB) on the combined batch branch after merging individual PRs.
