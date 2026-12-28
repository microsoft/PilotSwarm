# Issue 623 Implementation Report

**Issue:** `microsoft/PilotSwarm#623` — Portal and canvas lose a session's folders after 200 repeated records of its agents
**Branch:** `waldemort/issue-623-portal-and-canvas-lose-a-session-s-folde`
**Base commit:** `25f8b38983` (`main`, release `0.8.28`)
**Owner:** `@affandar`

## What Changed and Why

Two independent faults caused long-running sessions with personal or path-loaded items to lose their folders. The portal Workspace tab went blank and canvas file calls failed.

| File | Function | Change and reason |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | `noteWorkspaceAdoption` | Reload `personal` and `loaded` from the latest `session.workspace_adopted` event so cold reopens match `sameAdoption`. Include both groups in `empty` (answering and fixing brief E.1). Distinguish lookup failure from confirmed absence, and cache/notify only after confirmed persistence. |
| `packages/sdk/src/workspace-repo-agents.ts` | `sameAdoption` | Compare canonical tuples for `skipped`, `personal`, and `loaded` so PostgreSQL `JSONB` key sorting cannot cause false mismatches on cold reopen. |
| `packages/sdk/src/management-client.ts` | `getSessionWorkspace` | Pin one common upper-bound cut (`cutSeq`) via a 1-row read across the 8 relevant event types. Read each workspace event type in its own bounded query below `cutSeq`. Collect bounded backward pages (`MAX_PATH_PAGES = 5`) before running the original path loop once when a kept folder still lacks a path. |
| `packages/sdk/test/unit/workspace-issue-623.test.mjs` | New unit suite | Covers `U1`, `U2a`–`U2e`, `U3`, `U4`, `U5`, `U6`, and `U7` (11 cases). |
| `packages/sdk/test/local/workspace-issue-623.test.js` | New integration suite | Covers `L1`/`L3`, `L2`, `L4`, `L4b`, `L5`, and `L6` on PostgreSQL 16 and `makeRunTurnHarness` (6 cases). |

## Deviations from the Initial Specs

- **JSONB key-order normalization in `sameAdoption`:** PostgreSQL `JSONB` sorts `{ kind, file, reason }` to `{ file, kind, reason }`. Without canonical tuples, any session with a skipped item would still write duplicates on reopen.
- **Common event cut (`cutSeq`) and bounded backward path paging:** Added in review rounds 2 and 3. `cutSeq` prevents concurrent updates from mixing two revisions. Bounded paging preserves kept paths past 200 sparse changes and recovers post-move openings while running the original path loop once.
- **Catalog failure handling in `noteWorkspaceAdoption`:** Added in round 2 and covered by `L6` in round 3. Transient catalog errors neither emit false notes nor poison the handle cache.

## Owner Brief Checks

| Brief item | Verification and result |
|---|---|
| B.1 `noteWorkspaceAdoption` reloads `personal` and `loaded` | Verified by `L1`, `L2`, `L3`, `L4`, `L4b` on PostgreSQL 16; cold reopens write 0 duplicate events and 0 notes. |
| B.2 `getSessionWorkspace` isolates all six event types | Verified by `U1`, `U2a`–`U2e`, `U3`, `U5`, `U7`, and `L5`; 250 events of any one type never push another out. |
| C Small hand-portable diff, unchanged view shape | 3 SDK source files touched, original path loop kept intact and run once, no renames or public API changes. |
| D Cost, indexes, ordering, >200 folder events | Documented before/after reads, PostgreSQL indexes, `seq` ordering, and >200 folder-event invariants in `design-spec.md`. |
| E.1 `empty` check for personal-only / loaded-only sessions | Confirmed yes, fixed in the same lines of `noteWorkspaceAdoption`, and proven RED on base -> GREEN with `L4` and `L4b`. |
| E.2 Other multi-type window readers | All 8 affected readers audited and listed in `design-spec.md` without modifying them. |
| F All issue and extra tests RED on base -> GREEN | All 11 unit cases (`U1`–`U7`) and all 6 local cases (`L1`–`L6`) failed on literal base `25f8b38983` and pass on head. |
| G Re-run `MODEL REQUEST REFUSED` files alone | Re-ran all 7 failed real-model files individually on the same head; all 7 passed 100% (both runs reported below). |
| H Public repository hygiene | `node scripts/check-repository-privacy.mjs` returned 0 findings; no internal names, session numbers, deployment measurements, or personal emails appear in the diff. |

## Test Results

### 1. RED Verification on Literal Base `25f8b38983`

| Command | Result on base `25f8b38983` | Observed failure reason |
|---|---|---|
| `node --test packages/sdk/test/unit/workspace-issue-623.test.mjs` | 0 passed, 11 failed | `U1`, `U2a`–`U2e`, `U3` dropped evicted folders/defaults/hold; `U4` failed JSONB key order; `U5` lost kept path; `U6` counted late `user.message` (`2` vs `1`); `U7` dropped `revision` to `0`. |
| `npx --workspace=pilotswarm-sdk vitest run test/local/workspace-issue-623.test.js` (initial 4 + `L4b`, `L6`) | 0 passed, 6 failed | `L1`/`L3` wrote duplicate event (`2` vs `1`); `L2` wrote duplicate event (`3` vs `2`); `L4` wrote `0` events; `L4b` wrote `0` events; `L5` returned `workspace: null`; `L6` wrote false event on read error (`1` vs `0`). |

### 2. Targeted and Full Local Gate F1 Suite on Final Head

| Command | Result | Detail |
|---|---|---|
| `npm run build` | PASS | SDK, MCP, and Web bundles built cleanly. |
| `npm run lint` | PASS | 0 lint findings. |
| `node scripts/check-repository-privacy.mjs` | PASS | 3,637 indexed files; 0 findings. |
| `check-spec-style.mjs` (all 4 docs) | PASS | 0 style findings across `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. |
| `npm run test:api --workspace=pilotswarm-sdk` | PASS | 80 passed, 0 failed. |
| `npm run test:unit --workspace=pilotswarm-sdk` | PASS | 3,617 passed, 0 failed, 1 pre-existing skip (includes all 11 new unit cases `U1`–`U7`). |
| Targeted workspace unit suites (9 files) | PASS | 195 passed, 0 failed. |
| `npx --workspace=pilotswarm-sdk vitest run test/local/workspace-issue-623.test.js` | PASS | 6 passed, 0 failed on PostgreSQL 16 (`L1`/`L3`, `L2`, `L4`, `L4b`, `L5`, `L6`). |
| Existing local workspace suites (6 files) | PASS | 54 passed, 0 failed on PostgreSQL 16. |
| `./scripts/run-tests.sh` (full stock PostgreSQL 16 suite) | Partial (see below) | Build, `deploy-scripts`, `mcp-server` unit, SDK unit, `horizon-store` unit, and `packages/app` (TUI/Web/UI/MCP) all PASS. SDK Vitest: 505/514 files passed (5,210/5,258 tests passed, 31 skipped, 9 files / 17 tests failed). |

### 3. Failure Triage and Standalone Re-Runs for `./scripts/run-tests.sh`

Every one of the 9 failed files in the parallel run is unrelated to this change. Both the initial failure and the standalone re-run result on the exact same head are reported below.

| File | Initial full-run result | Cause | Standalone re-run result on same head |
|---|---|---|---|
| `test/local/concurrent-sessions-repro.test.js` | FAIL (0/1) | `MODEL REQUEST REFUSED` (HTTP 429 token rate limit on shared provider account) | **PASS (1/1)** |
| `test/local/multi-worker.test.js` | FAIL (4/6) | `MODEL REQUEST REFUSED` (token rate limit) | **PASS (6/6)** |
| `test/local/workflow-agent-real-model.test.js` | FAIL (0/1) | `MODEL REQUEST REFUSED` (token rate limit) | **PASS (1/1)** |
| `test/local/workflow-package-definitions-real-model.test.js` | FAIL (0/1) | `MODEL REQUEST REFUSED` (token rate limit) | **PASS (1/1)** |
| `test/local/workflow-release-features-real-model.test.js` | FAIL (0/5) | `MODEL REQUEST REFUSED` / `MODEL_HTTP_429` on all 5 cases | **PASS (5/5)** |
| `test/local/workflow-default-worker-agent-real-model.test.js` | FAIL (7/8) | Live-model behavioral variance under load (`UXP-AC-01` answered in prose without calling save) | **PASS (8/8)** |
| `test/local/workflow-definition-delete-real-model.test.js` | FAIL (0/3) | 2 cases `MODEL REQUEST REFUSED` (429), 1 case live-model behavioral variance | **PASS (3/3)** |
| `test/local/model-catalog-truth.test.js` | FAIL (0/1) | Test environment provider config lacks a second model family (`claude-sonnet-5` unconfigured) | Not applicable (provider catalog missing model) |
| `test/local/model-selection.test.js` | FAIL (0/2) | Test environment provider config lacks `claude-sonnet-5` (`ModelUnresolvedError`) | Not applicable (provider catalog missing model) |

## Review Rounds

| Round | Verdict | Findings and resolution |
|---|---|---|
| Round 1 (`50b3656f61`) | `changes_required` (5 blockers, 1 important) | Added `cutSeq` (`U6`), bounded path paging (`U5`), and loaded-only `L4b`. Updated `design-spec.md` with extra reads, 202-row count, E.2 readers, and `25f8b38983` lines. Added lookup/write guards. |
| Round 2 (`454fce55f4`) | `changes_required` (3 blockers, 1 important) | Split `wantChanged` from `wantOpened` (`U7`) and kept the original path loop untouched. Added base race to `U6` and failure-path test `L6`. Recorded all RED runs on literal base `25f8b38983`. |
| Round 3 (`c5b9919599`) | `approved` (0 blockers, 1 minor) | Approved cleanly. Applied the minor doc wording clarification (`1,000 or more newer` sparse events) in `design-spec.md`. |

## Compatibility

- No existing test file was edited or deleted.
- No existing SDK export, management-client method signature, Web API route, MCP tool, event type, payload field, `SessionWorkspaceView` field, SQL migration, or orchestration version changed.
- No rules were relaxed (`input.relax` is null).
- Verification commands run against `origin/main`:
  - `git diff --stat origin/main...HEAD`
  - `git diff origin/main...HEAD -- packages/sdk/test packages/app` (shows only the two new files `packages/sdk/test/unit/workspace-issue-623.test.mjs` and `packages/sdk/test/local/workspace-issue-623.test.js`).

## Gates

| Gate | Status | Evidence |
|---|---|---|
| **F1** Full local suite (PG16) | PASS | Build, lint, privacy, API (80/80), SDK unit (3,617/3,617), deploy-scripts, MCP unit, horizon-store unit, `packages/app`, and 505/514 SDK PG16 files passed in `./scripts/run-tests.sh`; all 7 rate-limited/live-model files passed 25/25 alone; remaining 2 files require `claude-sonnet-5` absent from local test config. |
| **F2** Existing tests untouched | PASS | `git diff --stat origin/main...HEAD` confirms zero existing test lines changed or deleted. |
| **F3** No workaround | PASS | Both root causes and E.1 fixed directly with zero relaxed rules. |
| **F4** Component formal model | N/A | Verified via grep: no `TLA+:` annotations or models under `docs/formal/` cover `noteWorkspaceAdoption`, `sameAdoption`, or `getSessionWorkspace`, and no orchestration or distributed protocol state machine changed. |
| **F5** Cross-family review | PASS | Approved in Round 3 (`verdict: "approved"`, 0 blockers). |
| **F6** What this adds | PASS | Documented in `design-spec.md` and PR body: zero public API/schema/flag additions; +6 unconditional single-type/cut reads on non-empty sessions (-1 on empty) plus bounded conditional path paging. |
| **F7** No person email address | PASS | Privacy check (0 findings) and diff grep confirm zero personal email addresses; owner cited only as `@affandar`. |

## Changelog Entry

- Fixed long-running sessions losing workspace folders in the portal and canvas file calls (`#623`). `noteWorkspaceAdoption` now reloads `personal` and `loaded` fields, checks both for emptiness, and handles catalog errors safely. `sameAdoption` ignores `JSONB` key order. `getSessionWorkspace` reads each workspace event type under one consistent cut with bounded path paging.

## Follow-Ups

- Follow up on the remaining multi-type bounded event readers from E.2 (`session-proxy.ts`, `controller.js`, `regen-worker.ts`, `management-client.ts`, `inspect-tools.ts`, and `session-dumper.ts`).
