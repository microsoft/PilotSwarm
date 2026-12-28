# Issue 623 Test Specification

**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Rule:** Add new test files only. Do not edit or delete any line of an existing test file. Every new test case was executed against literal base `25f8b38983` and failed for the expected reason before product code changes.

## New Regression Test Files

### 1. Unit tests: `packages/sdk/test/unit/workspace-issue-623.test.mjs`

Uses a realistic catalog double implementing `getSessionEventsBefore` with `beforeSeq`, `limit`, and `eventTypes` filtering (matching `cms_get_session_events_before`), plus real filesystem roots for `canvasWorkspace`.

| Case ID | Scenario | Expected result after fix | Observed failure on base `25f8b38983` |
|---|---|---|---|
| `U1` | 250 `session.workspace_adopted` events after folder events (`changed`, `opened`, `defaults`, `turn_started`) | `getSessionWorkspace` matches the baseline view; `canvasWorkspace` reads `home/notes/todo.md`. | `workspace`, `defaults`, and `path` returned `null`; `status` returned `"none"`. |
| `U2a`–`U2e` | 250 events of each of the other five types (`defaults`, `available`, `unavailable`, `opened`, `changed`) plus `changed -> opened -> changed` order | All five match their baseline views across folders, paths, `revision`, `turnRevision`, and `status`. | All five failed independently (`U2a`–`U2e` all dropped evicted folder, default, or adoption fields). |
| `U3` | Held session (`session.workspace_unavailable` after `changed`) followed by 250 `session.workspace_adopted` events | View stays `status: "unavailable"` with `lastError`, `workspace`, `defaults`, and `heldPrompts: 1`. | `status` returned `"none"` instead of `"unavailable"`. |
| `U4` | `sameAdoption` with PostgreSQL `JSONB` key order in `skipped`, `personal`, and `loaded` | Returns `true` for equal content in any key order and `false` on real changes. | Returned `false` instead of `true` because raw `JSON.stringify` depends on property order. |
| `U5` | 250 sparse extra-only `workspace_changed` events (`path: null`, omitted kept `extraPaths.logs`) plus move-away-and-back control outside the 200-window | Unchanged `work` and `logs` paths survive; move-away-and-back keeps `path: null` and `logs` absent. | Failed: `kept working folder path survives 250 sparse extra-only changes` (`path` dropped to `null`). |
| `U6` | Concurrent writes mid-read: rev-1/rev-2 split-read interleavings (A, B) and held session with late queued `user.message` after initial read (C) | All three interleavings return a single consistent prefix; C reports `heldPrompts: 1`. | Failed on C: `late user.message after the initial read must stay outside the cut` (returned `2`). |
| `U7` | Move `logs` to `logs-y` without path, open `logs-y`, then 250 rev-2 `opened` events omitting optional `logs`, plus pre-move opening control | Post-move `logs-y` path is recovered; pre-move `logs` path stays cleared. | Failed on base (`revision` dropped to `0`) and on r2 (`post-move opening for logs-y must be recovered`). |

### 2. Local worker and PostgreSQL integration tests: `packages/sdk/test/local/workspace-issue-623.test.js`

Runs real `PilotSwarmWorker`, real `PgSessionCatalog` on disposable PostgreSQL 16, real Copilot CLI, the scripted model, and `makeRunTurnHarness` for catalog failure injection.

| Case ID | Scenario | Expected result after fix | Observed failure on base `25f8b38983` |
|---|---|---|---|
| `L1` / `L3` | Own agent (`summarizer`) and repo agent (`reviewer`). Run Turn 1 on worker A, reopen on worker B, add `helper` on C, remove `summarizer` on D. | Cold reopen writes 0 events and 0 notes; add writes 1 event and 1 note; remove writes 1 event and 1 note. | Failed: `cold reopen writes no duplicate adopted event: Expected 1 but got 2`. |
| `L2` | Skill loaded by path (`load_skill`) with repo content: fresh worker B opens next turn with no change | Zero new `session.workspace_adopted` events and zero adoption notes on worker B. | Failed: `cold reopen writes no duplicate adopted event for loaded skill: Expected 2 but got 3`. |
| `L4` | E.1 personal-only: only personal agent (`summarizer`), no repo items or skips. Run Turn 1, cold reopen Turn 2, remove `summarizer` Turn 3. | Turn 1 writes 1 event and 1 initial note; Turn 2 writes 0; Turn 3 writes 1 event and 1 removal note. | Failed: `personal-only session records its first workspace_adopted event: Expected 1 but got 0`. |
| `L4b` | E.1 loaded-only: attached folder, no repo or personal items, no skips. Load `custom-skill` by path, apply Turn 2, cold reopen Turn 3. | Turn 2 writes 1 event (`loaded.skills: ["custom-skill"]`) and 1 note; Turn 3 writes 0. | Failed: `loaded-only session records its first workspace_adopted event: Expected 1 but got 0`. |
| `L5` | Real PostgreSQL 16 `getSessionWorkspace` with 250 `session.workspace_adopted` rows after folder events | Returns exact `workspace`, `defaults`, `path`, `revision`, and `turnRevision`. | Failed: `Expected "{\"schema\":1,\"root\":\"repo\",\"folder\":\"app\"}" but got "null"`. |
| `L6` | Failed `getSessionEventsBefore` lookup on unchanged cold reopen, and definite pre-write failure in `recordEvents` followed by warm recovery | Neither failure fabricates an event/note or advances `recordedAdoption`; warm recovery writes 1 event and 1 note. | Failed: `failed lookup must not write a false adoption event: Expected 0 but got 1`. |

## Targeted Test Commands

Run against a disposable local PostgreSQL 16 database with ambient `PG*` and `AZURE_*` variables unset:

```bash
# Build SDK
npm run build --workspace=pilotswarm-sdk

# New unit tests (11 cases: U1, U2a-U2e, U3, U4, U5, U6, U7)
node --test packages/sdk/test/unit/workspace-issue-623.test.mjs

# Existing workspace unit tests
node --test \
  packages/sdk/test/unit/workspace-extras.test.mjs \
  packages/sdk/test/unit/workspace-repo-agents.test.mjs \
  packages/sdk/test/unit/workspace-defaults.test.mjs \
  packages/sdk/test/unit/workspace-loads.test.mjs \
  packages/sdk/test/unit/canvas-workspace.test.mjs \
  packages/sdk/test/unit/workspace-git.test.mjs \
  packages/sdk/test/unit/session-workspace-binding.test.mjs \
  packages/sdk/test/unit/workflow-start-refusal-order.test.mjs

# New and existing workspace local integration tests on PG16
GITHUB_TOKEN=placeholder-for-scripted-model \
  DATABASE_URL=postgres://postgres@127.0.0.1:55623/pilotswarm \
  npx --workspace=pilotswarm-sdk vitest run \
  test/local/workspace-issue-623.test.js \
  test/local/workspace-repo-agents.test.js \
  test/local/workspace-defaults.test.js \
  test/local/workspace-loads.test.js \
  test/local/workspace-turn.test.js \
  test/local/workspace-extras.test.js \
  test/local/workspace-webapi.test.js
```

## Full Local Suite (Finalize Gate F1)

At `ACTION finalize`, after merging latest `origin/main`:

1. `npm run build && npm run lint && node scripts/check-repository-privacy.mjs`
2. `npm run test:api --workspace=pilotswarm-sdk`
3. `npm run test:unit --workspace=pilotswarm-sdk`
4. `npm test --workspace=pilotswarm`
5. `npm run test:deploy-scripts`
6. Full local PostgreSQL 16 integration suite via `./scripts/run-tests.sh` (PostgreSQL part only; any `MODEL REQUEST REFUSED` failure re-run alone and both results reported).
