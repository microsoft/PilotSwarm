# Implementation Spec — Issue 175: Close Open Turn Controls on Session Soft Delete

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm` (base commit `03c00d0d3` on `origin/main`)
**Branch:** `waldemort/issue-175-deleting-a-live-session-should-close-its`

---

## Overview

This implementation adds one self-contained CMS migration (`0106`) replacing `cms_soft_delete_session`, plus its diff note. It also updates the migration pin fixture and appends targeted regression tests. No TypeScript runtime code, API surface, or existing test assertion changes.

---

## Ordered Steps

| Step | Action | Target file |
|---|---|---|
| 1 | Append five new regression test cases (TDD red phase) without editing existing tests. | `packages/sdk/test/local/turn-control-cms.test.js` |
| 2 | Run `turn-control-cms.test.js` against local PG16 and confirm the new tests fail for the expected reasons. | Disposable local PG16 |
| 3 | Add migration `0106` replacing `cms_soft_delete_session(p_session_id TEXT)`. | `packages/sdk/src/migrations/turn-control-soft-delete-0106.ts` |
| 4 | Add the companion diff note for migration `0106`. | `packages/sdk/src/migrations/0106_diff.md` |
| 5 | Register migration `0106` (`turn_control_soft_delete`) after `0105`. | `packages/sdk/src/cms-migrations.ts` |
| 6 | Update the migration pin fixture with the new `cms-migrations.ts` blob hash and the two new files. | `packages/sdk/test/fixtures/composition-migrations.json` |
| 7 | Rebuild (`npm run build`), run all targeted tests, and run the privacy check. | Repository root |

---

## File Details

### 1. `packages/sdk/src/migrations/turn-control-soft-delete-0106.ts` (new)

Export `turnControlSoftDeleteMigration(schema: string): string`. Escape double quotes in `schema` with `schema.replace(/"/g, '""')`. Emit `SET LOCAL lock_timeout = '5s';` followed by `CREATE OR REPLACE FUNCTION ${s}.cms_soft_delete_session(p_session_id TEXT) RETURNS VOID`.

Inside `cms_soft_delete_session`:

1. Run `SELECT is_system INTO v_is_system FROM ${s}.sessions WHERE session_id = p_session_id FOR UPDATE;` and capture `v_found := FOUND;`.
2. If `v_is_system` is true, raise `'Cannot delete system session'`.
3. If `v_found` is true, call `PERFORM ${s}.cms_turn_close_all(p_session_id, 'terminal');`.
4. If `v_found` is true, update `${s}.sessions` setting `active_turn_index = NULL, deleted_at = now(), updated_at = now()` where `session_id = p_session_id`.
5. Keep the existing `DELETE FROM ${s}.session_child_outcomes WHERE parent_session_id = p_session_id;` and `UPDATE ${s}.session_metric_summaries SET deleted_at = now(), updated_at = now() WHERE session_id = p_session_id;`.

### 2. `packages/sdk/src/migrations/0106_diff.md` (new)

Document migration `0106` with its file path, function name, registry version and name, and zero table or index changes. Include the `0105` lock-order alignment, repeat-delete and revive idempotency, and a unified diff of `cms_soft_delete_session` against `0096`.

### 3. `packages/sdk/src/cms-migrations.ts` (edit)

- Add `import { turnControlSoftDeleteMigration } from "./migrations/turn-control-soft-delete-0106.js";`.
- Append `{ version: "0106", name: "turn_control_soft_delete", sql: turnControlSoftDeleteMigration(schema) },` right after `0105` in `CMS_MIGRATIONS`.

### 4. `packages/sdk/test/fixtures/composition-migrations.json` (edit — relaxed pin file)

- Recompute git blob SHA-1 (`sha1("blob <len>\0" + bytes)`) for `src/cms-migrations.ts` and update its entry.
- Insert `src/migrations/0106_diff.md` and `src/migrations/turn-control-soft-delete-0106.ts` in sorted `path` order.
- Leave every other entry untouched.

### 5. `packages/sdk/test/local/turn-control-cms.test.js` (append-only)

- Append new `it(...)` cases at the end of the existing `describe` block (or a sibling `describe` block for migration `0106`).
- Do not modify any existing test, helper, or assertion. Keep the revive test untouched.

### 6. Files intentionally left untouched

- `CHANGELOG.md`: do not edit here; record the proposed entry in `implementation-report.md`.
- Shipped migrations `0001` through `0105`: never edit shipped migrations.
- TypeScript callers of `softDeleteSession`: all six callers inherit the fix automatically through SQL.

---

## File Ownership

| File | Role | Change type |
|---|---|---|
| `packages/sdk/src/migrations/turn-control-soft-delete-0106.ts` | Migration `0106` SQL function | New |
| `packages/sdk/src/migrations/0106_diff.md` | Migration `0106` diff note | New |
| `packages/sdk/src/cms-migrations.ts:37,452` | Register `0106` after `0105` | Edit |
| `packages/sdk/test/fixtures/composition-migrations.json` | Update migration inventory pin | Edit (relaxed) |
| `packages/sdk/test/local/turn-control-cms.test.js:582` | Append migration `0106` regression tests | Append-only |
