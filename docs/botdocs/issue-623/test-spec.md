# Issue 623 Test Specification

**Base commit:** `microsoft/PilotSwarm` `main` at `25f8b38983` (0.8.28)
**Rule:** Add new test files only. Do not edit or delete any line of an existing test file. Every new test case must fail on base `25f8b38983` for the expected reason before product code changes.

## New Regression Test Files

### 1. Unit tests: `packages/sdk/test/unit/workspace-issue-623.test.mjs`

Uses a realistic catalog double implementing `getSessionEventsBefore` with `beforeSeq`, `limit`, and `eventTypes` filtering (matching `cms_get_session_events_before`), plus real filesystem roots for `canvasWorkspace`.

| Case ID | Scenario | Expected result after fix | Expected failure on base `25f8b38983` |
|---|---|---|---|
| `U1` | 250 `session.workspace_adopted` events after folder events (`changed`, `opened`, `defaults`, `turn_started`) | `getSessionWorkspace` returns identical `workspace`, `defaults`, `path`, `extraPaths`, `revision`, `turnRevision`, and `status` as without them; `canvasWorkspace` reads a file in `home`. | `workspace`, `defaults`, and `path` become `null`; `canvasWorkspace` fails with `the session has no folder "home"`. |
| `U2a`–`U2e` | 250 events of each of the other five types (`workspace_defaults`, `workspace_available`, `workspace_unavailable`, `workspace_opened`, `workspace_changed`) plus interleaved `changed -> opened -> changed` order | For each type, the view matches the baseline view across folders, paths, `revision`, `turnRevision`, and `held` (`status`). | Folder, default, path, or `adopted` fields drop out when 250 events of another type fill the shared 200-event window. |
| `U3` | Held session (`session.workspace_unavailable` after `changed`) followed by 250 `session.workspace_adopted` events | View stays `status: "unavailable"` with `lastError` intact, `workspace` intact, and `heldPrompts` counted. | `workspace` and `unavailable` fall outside the 200-event window, so `status` becomes `"none"` instead of `"unavailable"`. |
| `U4` | `sameAdoption` compares reports whose `skipped`, `personal`, and `loaded` objects have PostgreSQL `JSONB` key order | `sameAdoption` returns `true` for equal content in different key orders and `false` on any real difference. | `sameAdoption` returns `false` because raw `JSON.stringify` depends on property order. |
| `U5` | 250 sparse extra-only `workspace_changed` events (`path: null`, no kept `extraPaths.logs`) plus a move-away-and-back control outside the 200-event window | Unchanged `work` and `logs` paths survive and stay available to `workspaceFileFolders`; move-away-and-back keeps `path: null` and `logs` absent. | On base and on single-window reads, `path` and `extraPaths.logs` drop to `null`/`undefined`. |
| `U6` | Deterministic mid-read interleaving where revision 2 `changed` and `unavailable` commit after `workspace_changed` reads revision 1 | View reports a consistent state (`revision: 1`, `status: "ready"`, `lastError: null`), never mixing revision 1 with revision 2's error. | Independent reads without a common `cutSeq` report `revision: 1` as `status: "unavailable"` with revision 2's error. |

### 2. Local worker and PostgreSQL integration tests: `packages/sdk/test/local/workspace-issue-623.test.js`

Runs real `PilotSwarmWorker`, real `PgSessionCatalog` on disposable PostgreSQL 16, real Copilot CLI, and the scripted model. Cold worker reopens stop worker A and start a fresh worker B so `noteWorkspaceAdoption` reloads from PostgreSQL.

| Case ID | Scenario | Expected result after fix | Expected failure on base `25f8b38983` |
|---|---|---|---|
| `L1` / `L3` | Session with own agent (`summarizer`) and repo agent (`reviewer`). Run Turn 1 on worker A, reopen on worker B, add `helper` on C, remove `summarizer` on D. | Cold reopen writes 0 events and 0 notes; add writes 1 event and 1 note (`added helper, removed none`); remove writes 1 event and 1 note (`added none, removed summarizer`). | Cold reopen writes a duplicate `session.workspace_adopted` event and duplicate `"Your own agents changed: added summarizer, removed none."` note. |
| `L2` | Session with a skill loaded by path (`load_skill`) and repo content: fresh worker B opens next turn with no change | Zero new `session.workspace_adopted` events and zero adoption notes on worker B. | Worker B writes a duplicate `session.workspace_adopted` event and duplicate `"Loaded skills changed"` note. |
| `L4` | E.1 personal-only proof: session with only a personal agent (`summarizer`), no repo items or skips. Run Turn 1, cold reopen Turn 2, remove `summarizer` Turn 3. | Turn 1 records 1 event and 1 initial note (`Your own agents available`); Turn 2 records 0; Turn 3 records 1 event and 1 removal note. | Turn 1 writes 0 `session.workspace_adopted` events and 0 notes because `empty` ignores `personal`. |
| `L4b` | E.1 loaded-only proof: session with an attached folder, no repo or personal items and no skips. Load `custom-skill` by path, apply on Turn 2, cold reopen Turn 3. | Turn 2 records 1 event naming `loaded.skills: ["custom-skill"]` and 1 note (`Loaded skills available: custom-skill.`); Turn 3 writes 0 events and 0 notes. | Turn 2 writes 0 `session.workspace_adopted` events and 0 notes because `empty` ignores `loaded`. |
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
