# Implementation Report: Issue #515 — Unified 100-Child Limit

- **Issue:** [microsoft/PilotSwarm#515](https://github.com/microsoft/PilotSwarm/issues/515)
- **Branch:** `waldemort/issue-515-spawn-agent-the-50-child-limit-counts-di`
- **Stacked Base:** PR #511 (`waldemort/issue-193-session-delete-reports-session-deleted-e` at `ab5b5fc13`) merged with `origin/main` (`e72cfe00e`) at `c04e176c4`
- **Review Outcome:** Approved in Round 2 (`verdict: approved`)

## What Changed and Why

PilotSwarm previously enforced two different child limits across `spawn_agent` paths. Orchestration `1.0.87` counted every non-ended child up to 50. In contrast, the in-turn bridge and `childBudgetCountSql` counted only `pending` and `running` sub-agents up to 50. Normal workers always run `spawn_agent` in-turn, so idle sub-agents bypassed the cap.

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/child-budget.ts` | Raised `WORKFLOW_CHILD_BUDGET_MAX` to `100`. Expanded `CHILD_BUDGET_AGENT_STATES` to `["pending", "running", "waiting", "idle", "input_required", "error"]`. Updated `childBudgetWords`, added `spawnAgentBudgetRefusal`, and updated the catalog-less fallback to count non-system children whose status is undefined or in `CHILD_BUDGET_AGENT_STATES`. | Establishes one shared 100-child non-ended budget and one refusal text for in-turn `spawn_agent`, atomic catalog creation, and Workflow `Start`. |
| `packages/sdk/src/orchestration/state.ts` | Updated literal `MAX_SUB_AGENTS` from `50` to `100` without importing `child-budget.ts`. | Matches the 100-child cap in unreleased `1.0.88` while keeping future freezes replay-safe. |
| `packages/sdk/src/orchestration/agents.ts` | Updated the literal `handleSubAgentAction` refusal template to match `spawnAgentBudgetRefusal` byte for byte without importing `child-budget.ts`. | Unifies the orchestration refusal text with the in-turn path while preserving freeze replay safety. |
| `packages/sdk/src/workflow/session-definitions.ts` | Reused `childBudgetWords` in `requireWorkflowStartLimits` and updated the comment on `WORKFLOW_START_MAX_RUNNING_CHILDREN`. | Removes the duplicate refusal string and keeps Workflow `Start` wording aligned. |
| `packages/sdk/src/session-proxy.ts` | Formatted atomic `CHILD_LIMIT` errors (when `!createdChildSessionId`) with ` — ` and updated the comment above `spawnAgentAdmission`. | Ensures a concurrent-race refusal from `createSession` matches `spawnAgentBudgetRefusal` byte for byte. |
| `packages/sdk/plugins/workflow/skills/workflow-limits/SKILL.md`, `workflow-patterns/SKILL.md` | Updated documented child limit from `50` running to `100` non-ended sub-agents (idle ones included) and active Workflows. | Keeps agent skill guidance accurate within the 8 KiB skill byte budget. |
| `docs/user-guide/workflows.md`, `docs/architecture/system.md`, `docs/architecture/orchestration/design.md` | Updated live docs from `50` and "running sub-agents" to `100` and non-ended sub-agents plus active Workflows. | Matches owner `documented-limit` direction. |
| `packages/sdk/test/unit/spawn-agent-child-budget.test.mjs`, `packages/sdk/test/local/spawn-agent-child-budget.test.js` | Added unit and real PostgreSQL 16 regression tests (verified RED before fix, GREEN after fix). | Proves 100-idle-child refusal on both paths, all 6 non-ended vs 3 ended states, over-100 recovery, replay-safety literal pins, undefined fallback status, and frozen `1.0.87` invariance. |
| 6 existing test files | Updated assertions, comments, and titles from `50`/`49` and `running`-only to `100`/`99` and non-ended (listed in Compatibility below). | Authorized under `existing-test-edit`. |

## Deviations from Initial Specs

1. **Replay-safe literals in orchestration `1.0.88`:** Round 1 originally aliased `MAX_SUB_AGENTS = WORKFLOW_CHILD_BUDGET_MAX` and imported `spawnAgentBudgetRefusal` in `orchestration/`. Following Round 1 review, `state.ts` and `agents.ts` now keep literal `100` and literal refusal text. Unit tests in `spawn-agent-child-budget.test.mjs` pin parity so freezing `1.0.88` stays replay-safe.
2. **Refusal wording mentions failed sub-agents:** Added `"or failed"` (`Complete, cancel, or delete finished or failed sub-agents`) after Round 1 review highlighted retry-exhausted children staying in CMS `state = 'error'`.
3. **Additional existing test file edited for comments/title:** Updated stale `running`/`49`/`50` wording in `packages/sdk/test/local/workflow-start-review.test.js` (6th edited existing test file; zero assertions changed).

## Tests Run

All tests ran on `pse-devws4` (`/workspace/tasks/pilotswarm-issue-515`) with Node `v24.22.1`, ambient `PG*` and `AZURE_*` variables unset, and disposable PostgreSQL 16 on `127.0.0.1:5515`.

| Command | Result | Details |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` compiled cleanly (0 errors). |
| `node --test packages/sdk/test/unit/spawn-agent-child-budget.test.mjs packages/sdk/test/unit/workflow-child-budget.test.mjs packages/sdk/test/unit/workflow-scripts-gate.test.mjs packages/sdk/test/unit/workflow-start-replay.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs packages/sdk/test/unit/workflows-always-on.test.mjs` | Passed | 59 passed, 0 failed. |
| `node --test packages/sdk/test/unit/workflow-authoring-skill.test.mjs packages/sdk/test/unit/workflow-follow-guidance.test.mjs packages/sdk/test/unit/workflow-definition-test-gaps.test.mjs packages/sdk/test/unit/workflow-router-pattern.test.mjs packages/sdk/test/unit/skills-index.test.mjs packages/sdk/test/unit/prompt-system-context.test.mjs` | Passed | 60 passed, 0 failed. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/child-lifecycle-parent-view.test.js` | Passed | 17 passed, 0 failed. |
| `DATABASE_URL=postgresql://postgres@127.0.0.1:5515/pilotswarm npm exec --workspace=pilotswarm-sdk -- vitest run test/local/spawn-agent-child-budget.test.js test/local/workflow-start-limits.test.js test/local/workflow-start-review.test.js test/local/workflow-child-spawn-store.test.js test/local/workflow-session-definitions.test.js test/local/workflow-migration-0088.test.js` | Passed | 6 files, 34 passed, 0 failed. |
| Operator SQL verification against default `copilot_sessions` schema on PG16 | Passed | Executed cleanly with 0 errors. |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,398 indexed files, 0 findings. |
| `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-515/*.md` | Passed | 0 findings across all 4 specs. |

## Review Rounds

| Round | Verdict | Findings and Resolution |
|---|---|---|
| Round 1 (`e5e11d2b6`) | `changes_required` | 1 blocker, 2 important, 6 minor. All 9 fixed in `326cf47bf`: switched operator SQL to default `copilot_sessions` schema and verified on PG16; made `1.0.88` `MAX_SUB_AGENTS` and refusal text replay-safe literals with unit pins; added `"finished or failed sub-agents"` and expanded `error`-state and Workflow-parent notes in `design-spec.md`; added unit coverage for `status === undefined` fallback and `session-proxy.ts` `CHILD_LIMIT` catch formatting; separated text refusal vs `CHILD_LIMIT` in step 2; documented release-note deferral; cleaned up stale comments and titles. |
| Round 2 (`326cf47bf`) | `approved` | 0 blockers, 0 important, 2 minor nits. Both fixed before publish: renamed `describe(...)` in `workflow-start-review.test.js` from `running children` to `non-ended children` and updated `test-spec.md` to list the undefined-status and replay-safety/catch unit tests. |

## Compatibility

No SQL migration was added, no new orchestration version was opened, and no frozen orchestration (`1.0.87` and earlier) was modified. No flags, environment variables, config keys, tools, or tool arguments were added. Only one additive helper export (`spawnAgentBudgetRefusal`) was added to `child-budget.ts`.

### Rules relaxed for this change

| Rule | Why needed | Exact files, values, and assertions touched | Owner approval |
|---|---|---|---|
| `orchestration-version` | Orchestration `1.0.88` must raise `MAX_SUB_AGENTS` from 50 to 100 and align its refusal text with `child-budget.ts`. | `packages/sdk/src/orchestration/state.ts` (literal `MAX_SUB_AGENTS`: `50` -> `100`); `packages/sdk/src/orchestration/agents.ts` (literal refusal text matching `spawnAgentBudgetRefusal`). Both stay literals for freeze replay safety. All frozen versions (`1.0.87` and earlier) are untouched. | Affan Dar (2026-12-12 21:09 PST): change unreleased `1.0.88` in place from base PR #511; do not open a new version. |
| `existing-test-edit` | Six existing test files assert or document the old limit `50`, the old `["pending", "running"]` filter, or the old refusal wording. | `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, and `workflow-start-review.test.js` (line-by-line list below). | Affan Dar (2026-12-12 21:09 PST): edit existing tests asserting `50`, old refusal text, or pending/running-only count. |
| `documented-limit` | Docs and workflow skills state the old cap `50` and old "running only" wording. | `docs/user-guide/workflows.md`, `docs/architecture/system.md`, `docs/architecture/orchestration/design.md`, `workflow-limits/SKILL.md`, and `workflow-patterns/SKILL.md`. Proposed changelog entry is below (not in `CHANGELOG.md`). | Affan Dar (2026-12-12 21:09 PST): update every documented place from 50 to 100 and the one rule. |

### Edited lines in existing test files

Checked with `git diff --stat c04e176c4...HEAD` (stacked merge base with PR #511 + `origin/main`), `git diff -U0 c04e176c4...HEAD -- packages/sdk/test/`, and `git diff --stat origin/main...HEAD` (which additionally includes PR #511's commits on the stacked base branch).

| Existing Test File | Edited Lines |
|---|---|
| `packages/sdk/test/local/child-lifecycle-parent-view.test.js` | Lines 182–183 (`[49, 50]` -> `[99, 100]`, `expect(MAX_SUB_AGENTS).toBe(100)`); line 191 (refusal regex updated to unified 100-child text). |
| `packages/sdk/test/local/workflow-child-spawn-store.test.js` | Lines 6 and 194 (comments `50 running` -> `100 non-ended`); line 200 (`toBe(50)` -> `toBe(100)`). |
| `packages/sdk/test/local/workflow-start-limits.test.js` | Lines 2–4, 38, 49 (header, test title, and comment updated to non-ended / 100); lines 55–59 (moved `idle` out of excluded list; added `cancelled` and `failed` to excluded list); lines 65–85 (asserted `idle` counts as 1, updated `49`/`50` -> `99`/`100`, updated refusal regex). |
| `packages/sdk/test/local/workflow-start-review.test.js` | Lines 2, 7–8, 70, 114, 124, 134 (header, `describe` title, `it` title, and comments updated from `running`/`49`/`50` to `non-ended`/`99`/`100`; zero assertions changed). |
| `packages/sdk/test/unit/workflow-child-budget.test.mjs` | Lines 28–30, 34, 37 (`50` -> `100`, `CHILD_BUDGET_AGENT_STATES` expanded to 6 non-ended states, unified `childBudgetWords`); lines 43–50, 56–61, 72 (`50`/`49` -> `100`/`99`, unified regex); lines 82–93 (`50` -> `100`, fallback test adds `idle`, expects count `3` and unified refusal text). |
| `packages/sdk/test/unit/workflow-scripts-gate.test.mjs` | Lines 231–233 (comment and test title `50 running` -> `100 non-ended`); lines 286, 289, 291–292, 296 (`50`/`49` -> `100`/`99` and unified refusal regex). |

## Changelog entry

- **Unified 100-child limit for `spawn_agent` and Workflow `Start` (#515):** Raised the shared per-parent child limit from 50 to 100 (`WORKFLOW_CHILD_BUDGET_MAX` and orchestration `1.0.88` `MAX_SUB_AGENTS`). In-turn `spawnAgentAdmission`, PostgreSQL `childBudgetCountSql`, orchestration `1.0.88`, and Workflow `Start` now enforce one rule with one refusal message. Every non-ended sub-agent (`pending`, `running`, `waiting`, `idle`, `input_required`, `error`) and every active or claimed Workflow counts. This corrects the 0.8.25 release note, which described only the orchestration cap while normal workers still ran the pending/running-only filter.
- **Upgrade note (#515):** Existing child sessions are never stopped or deleted on upgrade. A parent already holding 100 or more non-ended children gets refused on its next spawn or Workflow `Start` until it closes children below 100. Workflow sessions acting as parents now also count idle `session: continue` agent-step children against this cap. Operators can inspect over-cap parents before upgrading using the `copilot_sessions` SQL query in `docs/botdocs/issue-515/design-spec.md`, `check_agents(full: true)`, or MCP `list_agents`.

## Follow-ups

1. When PR #511 merges to `main`, retarget or refresh this PR's base diff so only issue #515 commits appear against `main`.
2. Decide in a separate issue how retry-exhausted children (`state = 'error'` in CMS after notifying the parent `type=failed`) should be tracked. Choose whether CMS should release their child-budget slot or align parent tracking.
