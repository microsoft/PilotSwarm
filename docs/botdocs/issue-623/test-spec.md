# Issue 623 Test Specification

**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Rule:** Add new test files only. Do not edit or delete any line of an existing test file. Every new test case must fail on base `25f8b38983` for the expected reason before product code changes.

## New Regression Test Files

### 1. Unit tests: `packages/sdk/test/unit/workspace-issue-623.test.mjs`

Uses a realistic catalog double implementing `getSessionEventsBefore` with `beforeSeq`, `limit`, and `eventTypes` filtering (matching `cms_get_session_events_before`), plus real filesystem roots for `canvasWorkspace`.

| Case ID | Scenario | Expected result after fix | Expected failure on base `25f8b38983` |
|---|---|---|---|
| `U1` | 250 `session.workspace_adopted` events after folder events (`changed`, `opened`, `defaults`, `turn_started`) | `getSessionWorkspace` returns identical `workspace`, `defaults`, `path`, `extraPaths`, `revision`, `turnRevision`, and `status` as without them; `canvasWorkspace` reads a file in `home`. | `workspace`, `defaults`, and `path` become `null`; `canvasWorkspace` fails with `the session has no folder "home"`. |
| `U2` | 250 events of each of the other five types (`workspace_defaults`, `workspace_unavailable`, `workspace_available`, `workspace_opened`, `workspace_changed`) | For each type, the view matches the baseline view across folders, paths, `revision`, `turnRevision`, and `held` (`status`). | Folder, default, path, or `turnRevision` fields drop out when 250 events of another type fill the shared 200-event window. |
| `U3` | Held session (`session.workspace_unavailable` after `changed`) followed by 250 `session.workspace_adopted` events | View stays `status: "unavailable"` with `lastError` intact, `workspace` intact, and `heldPrompts` counted. | `workspace` and `unavailable` fall outside the 200-event window, so `status` becomes `"none"` instead of `"unavailable"`. |
| `U4` | `sameAdoption` compares reports whose `skipped` and `personal` objects have PostgreSQL `JSONB` key order (`file` before `kind`, `skills` before `agents`) | `sameAdoption` returns `true` for equal content in different key orders and `false` on any real difference. | `sameAdoption` returns `false` because raw `JSON.stringify` depends on property order. |

### 2. Local worker and PostgreSQL integration tests: `packages/sdk/test/local/workspace-issue-623.test.js`

Runs real `PilotSwarmWorker`, real `PgSessionCatalog` on disposable PostgreSQL 16, real Copilot CLI, and the scripted model. Cold worker reopens evict the session from `worker.sessionManager` (or start a fresh worker) so `noteWorkspaceAdoption` reloads from PostgreSQL.

| Case ID | Scenario | Expected result after fix | Expected failure on base `25f8b38983` |
|---|---|---|---|
| `L1` | Session with own agent (`summarizer`) and repo agent (`reviewer`): Turn 1 on worker 1, then Turn 2 on fresh worker 2 with no change | Turn 1 records 1 `session.workspace_adopted` and 1 note; Turn 2 records 0 new events and 0 notes. | Turn 2 writes a second `session.workspace_adopted` event and a duplicate `"Your own agents changed: added summarizer, removed none."` note. |
| `L2` | Session with a skill loaded by path (`load_skill`) and repo content: fresh worker 2 opens next turn with no change | Zero new `session.workspace_adopted` events and zero adoption notes on worker 2. | Worker 2 writes a duplicate `session.workspace_adopted` event and a duplicate `"Loaded skills changed: added ..., removed none."` note. |
| `L3` | Person adds a second own agent (`helper`) before next turn, then removes an own agent (`summarizer`) before the following turn | Add produces 1 record and 1 note naming `added helper, removed none`; remove produces 1 record and 1 note naming `added none, removed summarizer`. | Reload loses `personal` on every reopen, producing spurious `added` entries for unchanged agents and missing the clean single-change diff. |
| `L4` | E.1 proof: session with only a personal agent (`summarizer`), no repo items. Run Turn 1, cold reopen Turn 2, then remove `summarizer` on Turn 3. | Turn 1 records 1 `session.workspace_adopted` and 1 initial note (`Your own agents available`); Turn 2 records 0; Turn 3 records 1 event and 1 removal note (`removed summarizer`). | Turn 1 writes 0 `session.workspace_adopted` events and 0 notes because `empty` ignores `personal`. |
| `L5` | Real PostgreSQL 16 `getSessionWorkspace` with 250 `session.workspace_adopted` rows persisted after folder events | `getSessionWorkspace` returns exact `workspace`, `defaults`, `path`, `revision`, and `turnRevision`. | `workspace`, `defaults`, and `path` return `null` from real PostgreSQL 16. |

## Targeted Test Commands

Run against a disposable local PostgreSQL 16 database with ambient `PG*` and `AZURE_*` variables unset:

```bash
# Build SDK
npm run build --workspace=pilotswarm-sdk

# New unit tests
node --test packages/sdk/test/unit/workspace-issue-623.test.mjs

# Existing workspace unit tests
node --test \
  packages/sdk/test/unit/workspace-extras.test.mjs \
  packages/sdk/test/unit/workspace-repo-agents.test.mjs \
  packages/sdk/test/unit/workspace-defaults.test.mjs \
  packages/sdk/test/unit/workspace-loads.test.mjs \
  packages/sdk/test/unit/canvas-workspace.test.mjs \
  packages/sdk/test/unit/workspace-git.test.mjs \
  packages/sdk/test/unit/session-workspace-binding.test.mjs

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
