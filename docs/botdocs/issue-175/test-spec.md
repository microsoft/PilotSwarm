# Test Spec — Issue 175: Close Open Turn Controls on Session Soft Delete

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm` (base commit `03c00d0d3` on `origin/main`)

---

## Scope and Environment

All targeted tests run using Node `24.22.1` against a disposable local PostgreSQL 16 database (`DATABASE_URL` pointing to `127.0.0.1` on an isolated local port). Every test command unsets `PG*` and `AZURE_*` variables first.

**Multi-provider note:** This PR runs the targeted storage and migration tests against local PostgreSQL 16 only. The full all-providers matrix (PostgreSQL 16 and HorizonDB) runs later on the combined branch.

---

## New Regression Tests (TDD Red-to-Green)

All new tests are appended to `packages/sdk/test/local/turn-control-cms.test.js` without altering any existing test.

| # | Test case | Expected RED failure (before `0106`) | Expected GREEN result (after `0106`) |
|---|---|---|---|
| 1 | Soft delete closes an open steer, an open stop, and an unclosed carried steer once with `terminal`. It also clears `active_turn_index` and is idempotent on repeat delete. | `active_turn_index` remains `2`; open steer and stop have no outcome; `closings(s)` is `[]`. | `active_turn_index` is `null`; steer gets `not_delivered`, stop gets `stopped`, carried steer gets one `session.carried_steers_closed` (`reason: "terminal"`); second delete writes zero new events. |
| 2 | Soft delete with nothing open writes zero turn-control events and clears `active_turn_index` on a running turn. | `active_turn_index` remains `1` on the running turn with no controls. | Zero `session.control_outcome` or `session.carried_steers_closed` events on both idle and running sessions; `active_turn_index` is `null`. |
| 3 | Soft delete of a system session rejects without closing controls or clearing `active_turn_index`; soft delete of a missing session succeeds and writes nothing. | Passes (guards against regression in `0106`). | System session throws `Cannot delete system session` with controls and `active_turn_index` intact; missing session completes with zero events. |
| 4 | Concurrent `cms_turn_control_add` racing with an uncommitted `cms_soft_delete_session` refuses `not_found` while the delete atomically closes prior controls and clears `active_turn_index`. | Racing steer already gets `not_found` via row lock, but `active_turn_index` stays `1` and the prior steer stays unclosed. | Racing steer waits until commit and returns `{ refused: "not_found" }`; `active_turn_index` is `null` and the prior steer gets `not_delivered`. |
| 5 | Upgrading an isolated schema from `0105` to `0106` applies `0106` once, reruns idempotently, closes controls on soft delete, and escapes quoted schema names (`pilot"swarm`). | Version `0106` is absent from `schema_migrations` and `CMS_MIGRATIONS`. | Version `0106` is recorded once, rerun is a no-op, soft delete closes controls, and quoted schema SQL contains `"pilot""swarm".`. |
| 6 | Reviving a row soft-deleted by direct `UPDATE` closes its open steer, open stop, and carried steer once with `terminal` via `cms_turn_lifetime_reset`. | Passes (preserves `cms_turn_lifetime_reset` coverage after `0106`). | `createSession` closes each leftover once with `terminal`, clears `active_turn_index`, resets `turn_high` to `-1`, and advances `turn_base_seq`. |

Note: Cases 1, 2, 4, and 5 fail before `0106`. Cases 3 and 6 are explicit regression guards for system-session/missing-row safety and `cms_turn_lifetime_reset` coverage.

---

## Targeted Test Commands

Run from the repository root with Node `24.22.1` and `unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE`:

```bash
# 1. Build SDK and verify repository privacy
npm run build
node scripts/check-repository-privacy.mjs

# 2. Pure unit test: CMS migration registry ordering and shape
node --test packages/sdk/test/unit/cms-migrations-shape.test.mjs

# 3. Targeted local PostgreSQL 16 tests (Vitest)
npm exec --workspace=pilotswarm-sdk -- vitest run \
  test/local/turn-control-cms.test.js \
  test/local/turn-control-convert-cms.test.js \
  test/local/tool-composition-historical.test.js \
  test/local/pg-migrator-session.test.js \
  test/local/sweeper-final-check.test.js \
  test/local/session-event-wake.test.js
```

---

## Existing Test Coverage Matrix

| Existing test file | What it verifies for this change |
|---|---|
| `packages/sdk/test/unit/cms-migrations-shape.test.mjs` | Lexicographic ordering, uniqueness, and shape invariants of `CMS_MIGRATIONS`. |
| `packages/sdk/test/local/turn-control-cms.test.js` | All existing turn-control behaviors, including the revive test (unchanged) proving `cms_turn_lifetime_reset` does not duplicate closing events. |
| `packages/sdk/test/local/turn-control-convert-cms.test.js` | Turn-control convert procedures and migration `0083` upgrade compatibility. |
| `packages/sdk/test/local/tool-composition-historical.test.js` | Exact file inventory and git blob hashes in `composition-migrations.json`. |
| `packages/sdk/test/local/pg-migrator-session.test.js` | `SET LOCAL lock_timeout = '5s'` does not leak `lock_timeout` onto pooled connections. |
| `packages/sdk/test/local/sweeper-final-check.test.js` | `cms_soft_delete_session` works inside Sweeper transactions holding `FOR NO KEY UPDATE` locks. |
| `packages/sdk/test/local/session-event-wake.test.js` | Migration `0105` `session_events` advisory-lock ordering and `pg_notify` wake triggers remain intact. |
