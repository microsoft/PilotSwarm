# Implementation Spec — Issue 386: Attempt-Scoped Fence on CMS Turn-Control Writeback

**Repository:** `microsoft/PilotSwarm`
**Stacked base:** `waldemort/issue-343-decision-performance-inference-ledger-in` (`65664e9e5`, migration `0107`)
**Branch:** `waldemort/issue-386-a-cancelled-turn-attempt-s-cms-writeback`

---

## Summary

This plan adds migration `0108` (`turn_control_attempt_fence`) and wires an attempt UUID from `runTurn` through `PgSessionCatalog` into PostgreSQL. It also guards `turnStart` retries with `lockCut()`, refreshes the migration pin file, and adds TLA+ and regression tests. Only `composition-migrations.json` edits existing lines; `turn-control-cms.test.js` gets an appended-only block and all other new tests live in new files.

---

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/src/migrations/turn-control-attempt-fence-0108.ts` | Create | Migration `0108` SQL adding `sessions.active_turn_attempt` and updating four turn-control procedures. |
| `packages/sdk/src/migrations/0108_diff.md` | Create | Companion migration diff note documenting column and procedure changes against `0082` and `0083`. |
| `packages/sdk/src/cms-migrations.ts` | Edit | Import and register migration `0108` (`turn_control_attempt_fence`) directly after `0107`. |
| `packages/sdk/src/cms.ts` | Edit | Add optional `attemptId` to `CompleteTurnWritebackInput`, `SessionCatalog.turnStart`, and `PgSessionCatalog`. |
| `packages/sdk/src/session-proxy.ts` | Edit | Generate `attemptId: randomUUID()` in `tc`, guard `turnStart` retries with `lockCut()`, and pass `attemptId` to `turnStart` and `completeTurnWriteback`. |
| `packages/sdk/test/fixtures/composition-migrations.json` | Edit (pin file) | Refresh `src/cms-migrations.ts` blob SHA-1 and add `0108` migration and diff entries. |
| `packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs` | Create | Unit tests for migration `0108` shape, schema escaping, and `PgSessionCatalog` SQL argument binding. |
| `packages/sdk/test/local/turn-control-cms.test.js` | Append only | PG16 regression tests for the same-index race, late-start ownership behavior, 23-arg/24-arg NULL compatibility, upgrade, and lifetime reset. |
| `packages/sdk/test/local/turn-control-attempt-fence.test.js` | Create | End-to-end PG16 `runTurnV4` race replay, `runTurnV4`/`runTurnV3` attemptId propagation tests, and `lockCut()` `turnStart` retry-stop test. |
| `docs/formal/TurnControlAttemptFence.tla` | Create | TLA+ specification separating Duroxide `lockHolder` from DB `activeAttempt`. |
| `docs/formal/TurnControlAttemptFence.cfg` | Create | Exhaustive TLC safety configuration (`FenceEnabled = TRUE`, `AllowLateStart = FALSE`). |
| `docs/formal/TurnControlAttemptFence_witness.cfg` | Create | TLC non-vacuity witness configuration proving the same-index race is reachable and handled. |
| `docs/formal/TurnControlAttemptFence_fault.cfg` | Create | TLC fault configuration (`FenceEnabled = FALSE`) proving the model catches the `0082` bug. |
| `docs/formal/TurnControlAttemptFence_late_start_fault.cfg` | Create | TLC fault configuration (`AllowLateStart = TRUE`) proving the residual late-start inversion is captured. |
| `docs/formal/README.md` | Edit | Add `TurnControlAttemptFence` to the formal-model index with its bound commit and TLC results. |

---

## Ordered Steps

| Step | Goal | Gate |
|---|---|---|
| 1 | Write failing unit and PG16 regression tests. | Every new regression test fails on base `65664e9e5`. |
| 2 | Add migration `0108`, `0108_diff.md`, and registry entry. | SQL applies cleanly and idempotently on PG16. |
| 3 | Wire optional `attemptId` and `lockCut()` guard in `cms.ts` and `session-proxy.ts`. | TypeScript compiles cleanly under Node `24.22.1`. |
| 4 | Update `composition-migrations.json` pin fixture. | `tool-composition-historical.test.js` passes. |
| 5 | Author `TurnControlAttemptFence.tla`, four configs, and `docs/formal/README.md` entry; run TLC. | Safety passes; witness and both fault configs trip as expected. |
| 6 | Run build, lint, privacy check, and targeted suites. | Zero failures across all targeted checks. |

### Step 1: Write Failing Regression Tests (RED)

1. Create `packages/sdk/test/unit/turn-control-attempt-fence-0108.test.mjs` checking `0108` registration after `0107`, quote-bearing schema escaping, and `PgSessionCatalog` 4/5-arg `turnStart` and 23/24-arg `completeTurnWriteback` dispatch.
2. Append `describe("attempt-scoped writeback fence (migration 0108)", ...)` to `packages/sdk/test/local/turn-control-cms.test.js` with `0` modified or deleted existing lines.
3. Create `packages/sdk/test/local/turn-control-attempt-fence.test.js` covering the PG16 `runTurnV4` race replay, `attemptId` propagation, and `turnStart` retry cancellation.
4. Run the new tests against the unmodified base to confirm every new regression test fails for the expected reason.

### Step 2: Author Migration `0108` and Companion Diff

1. Create `packages/sdk/src/migrations/turn-control-attempt-fence-0108.ts` exporting `turnControlAttemptFenceMigration(schema: string): string`:
   - Quote-escape the schema identifier as `"${schema.replace(/"/g, '""')}"` and emit `SET LOCAL lock_timeout = '5s';`.
   - Execute `ALTER TABLE ${s}.sessions ADD COLUMN IF NOT EXISTS active_turn_attempt TEXT;`.
   - Drop `cms_turn_start(TEXT, INT, JSONB, TEXT)` and create `cms_turn_start(p_session TEXT, p_turn INT, p_records JSONB, p_worker TEXT, p_attempt TEXT DEFAULT NULL)` storing `active_turn_attempt = NULLIF(BTRIM(p_attempt), '')` whenever `p_turn >= v_high`.
   - Drop the 23-argument `cms_complete_turn_writeback(...)` and create the 24-argument `cms_complete_turn_writeback(..., p_attempt_id TEXT DEFAULT NULL)` returning `BOOLEAN`:
     - Lock `sessions FOR UPDATE` first.
     - Update `sessions` only when `p_turn_index IS NULL OR (turn_high <= p_turn_index AND (turn_high < p_turn_index OR active_turn_attempt IS NULL OR active_turn_attempt = v_attempt_id))`.
     - Capture `v_session_updated := FOUND;`.
     - Keep `active_turn_attempt` unchanged (pinned to `turn_high`) when clearing `active_turn_index = NULL`.
     - Continue recording `session_metrics`, `session_turn_metrics`, and `session.turn_completed`.
     - Return `FALSE` when `NOT v_session_updated`; otherwise return `EXISTS (SELECT 1 FROM ${s}.cms_turn_open_controls(p_session_id, COALESCE(p_turn_index, 0)))`.
   - Replace `cms_turn_lifetime_reset(p_session TEXT)` and `cms_archive_system_session_for_restart(p_session_id TEXT, p_state TEXT, p_last_error TEXT DEFAULT NULL)` to also reset `active_turn_attempt = NULL`.
2. Create `packages/sdk/src/migrations/0108_diff.md` following the `0106_diff.md` / `0107_diff.md` structure with exact diffs and rolling-deploy notes.
3. Import and register `{ version: "0108", name: "turn_control_attempt_fence", sql: turnControlAttemptFenceMigration(schema) }` in `packages/sdk/src/cms-migrations.ts`.

### Step 3: Wire `attemptId` and `lockCut()` Guard in `cms.ts` and `session-proxy.ts`

1. In `packages/sdk/src/cms.ts`:
   - Add `attemptId?: string | null;` to `CompleteTurnWritebackInput`.
   - Update `SessionCatalog.turnStart` and `PgSessionCatalog.turnStart` to accept optional `attemptId?: string`. When `attemptId !== undefined`, send 5 parameters (`$1..$5`); otherwise send 4 parameters (`$1..$4`).
   - Update `PgSessionCatalog.completeTurnWriteback`: when `input.attemptId !== undefined`, send 24 parameters (`$1..$24` with `input.attemptId ?? null`); otherwise send 23 parameters (`$1..$23`).
2. In `packages/sdk/src/session-proxy.ts`:
   - Add `attemptId: randomUUID()` to the `tc` object created once per `runTurn` invocation.
   - Inside the `cmsRetryCritical` closure for `turnStart`, check `if (lockCut()) return Promise.resolve(null);` before calling `catalog!.turnStart(..., tc.attemptId)`. Return `{ type: "cancelled" }` when `started === null`.
   - Include `...(tc ? { attemptId: tc.attemptId } : {})` in the `catalog!.completeTurnWriteback({...})` call.

### Step 4: Update Migration Inventory Pin File

1. Recompute git-blob SHA-1 hashes for `src/cms-migrations.ts`, `src/migrations/0108_diff.md`, and `src/migrations/turn-control-attempt-fence-0108.ts`.
2. Update `packages/sdk/test/fixtures/composition-migrations.json` keeping entries sorted by `path`.

### Step 5: Formal Verification (TLA+ / TLC)

1. Author `docs/formal/TurnControlAttemptFence.tla` and its four configs (`.cfg`, `_witness.cfg`, `_fault.cfg`, `_late_start_fault.cfg`).
2. Run exhaustive TLC using the builder pod's JDK 21 and `tla2tools.jar`:
   - Safety `.cfg` must finish with `0` errors and `distinct states > 0`.
   - Witness `_witness.cfg` must emit a counterexample proving the race and Steer/Stop acceptance are reachable.
   - Fault `_fault.cfg` (`FenceEnabled = FALSE`) must emit a counterexample violating safety.
   - Residual fault `_late_start_fault.cfg` (`AllowLateStart = TRUE`) must emit a counterexample violating safety.
3. Add `TurnControlAttemptFence` and its TLC receipt to `docs/formal/README.md`.

### Step 6: Build, Test, Lint, and Privacy Check

1. Build all workspaces with Node `24.22.1`, run `npm run lint`, and run `node scripts/check-repository-privacy.mjs`.
2. Run all targeted unit and local PG16 test suites listed in `test-spec.md`.
3. Commit all changes using the bot git identity and seal the review diff artifact.
