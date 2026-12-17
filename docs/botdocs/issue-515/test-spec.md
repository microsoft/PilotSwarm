# Test Spec: Issue #515 — Unified 100-Child Limit

- **Environment:** `pse-devws4` worktree `/workspace/tasks/pilotswarm-issue-515` using Node `24.22.1` (`/workspace/toolchains/node-v24.22.1-linux-x64/bin`) and disposable local PostgreSQL 16 under `/workspace/pg/pilotswarm-issue-515`.
- **Safety:** Always `unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE` before every test command.

## New Regression Tests (RED before fix, GREEN after fix)

| Test File | What It Verifies | Expected RED Failure Before Fix |
|---|---|---|
| `packages/sdk/test/unit/spawn-agent-child-budget.test.mjs` | 1. `MAX_SUB_AGENTS`, `WORKFLOW_CHILD_BUDGET_MAX`, and `WORKFLOW_START_MAX_RUNNING_CHILDREN` all equal 100. 2. `spawnAgentAdmission` fallback counts all 6 non-ended states plus undefined-status children (8 counted), refuses at 100 idle children, and allows at 99. It excludes ended and system children. 3. Exact refusal text matches between `spawnAgentAdmission` and orchestration `1.0.88` `handleSubAgentAction` at 100 and 137. 4. Over-cap parent recovers once count drops to 99. 5. Frozen `1.0.87` keeps `MAX_SUB_AGENTS === 50`. 6. Replay-safety pin verifies `orchestration/state.ts` and `agents.ts` do not import `child-budget.ts`, and `session-proxy.ts` formats atomic `CHILD_LIMIT` errors with em-dash parity. | Constants equal 50 instead of 100; fallback counts 0 idle children instead of 100; refusal strings differ between `spawnAgentAdmission` and `handleSubAgentAction`. |
| `packages/sdk/test/local/spawn-agent-child-budget.test.js` | Real PostgreSQL CMS tests: 1. Parent with 100 `idle` children is counted as 100 by `countBudgetChildren`, refused by `spawnAgentAdmission`, and rejected with `CHILD_LIMIT` (no row created) by `createSession({ childBudget })`. 2. All 6 non-ended states count (`6`); all 3 ended states plus system, service, and soft-deleted rows count `0`. 3. Over-cap parent with 105 `idle` children gets refused with `105` and `(max 100)`. All 105 rows stay intact. Completing 6 children drops count to 99 and allows the next spawn. 4. Mixed 98 `idle` sub-agents + 2 active Workflows equals 100 and refuses until one ends. | `countBudgetChildren` returns 0 for 100 idle children; `createSession` admits child 101 instead of throwing `CHILD_LIMIT`; non-ended state mix returns 2 instead of 6. |

## Existing Targeted Tests Covering Touched Code

| Suite | Why Included | Exact Command |
|---|---|---|
| Build (`pilotswarm-sdk`) | Compiles TypeScript `src/` to `dist/` for unit tests | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH npm run build --workspace=pilotswarm-sdk` |
| Child-budget & orchestration unit tests | Covers `child-budget.ts`, `session-definitions.ts` limits, `workflow-start-replay`, `orchestration-registry-modules`, `workflows-always-on`, and frozen `1.0.87` SHA-256 pins | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH node --test packages/sdk/test/unit/spawn-agent-child-budget.test.mjs packages/sdk/test/unit/workflow-child-budget.test.mjs packages/sdk/test/unit/workflow-scripts-gate.test.mjs packages/sdk/test/unit/workflow-start-replay.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs packages/sdk/test/unit/workflows-always-on.test.mjs` |
| Prompt & skill size-budget unit tests | Required because `workflow-limits/SKILL.md` and `workflow-patterns/SKILL.md` are edited | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH node --test packages/sdk/test/unit/workflow-authoring-skill.test.mjs packages/sdk/test/unit/workflow-follow-guidance.test.mjs packages/sdk/test/unit/workflow-definition-test-gaps.test.mjs packages/sdk/test/unit/workflow-router-pattern.test.mjs packages/sdk/test/unit/skills-index.test.mjs packages/sdk/test/unit/prompt-system-context.test.mjs` |
| Orchestration parent-view local tests | Covers `handleSubAgentAction` cap at 99/100 for `idle`, `input_required`, `running`, `waiting` | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH npm exec --workspace=pilotswarm-sdk -- vitest run test/local/child-lifecycle-parent-view.test.js` |
| Local PostgreSQL child-budget suites | Runs new regression suite plus all existing PG child-budget tests against local PG16 | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH DATABASE_URL="$LOCAL_PG_URL" npm exec --workspace=pilotswarm-sdk -- vitest run test/local/spawn-agent-child-budget.test.js test/local/workflow-start-limits.test.js test/local/workflow-start-review.test.js test/local/workflow-child-spawn-store.test.js test/local/workflow-session-definitions.test.js test/local/workflow-migration-0088.test.js` |
| Repository privacy check | Verifies no internal hostnames or secrets entered code or docs | `PATH=/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH node scripts/check-repository-privacy.mjs` |

## Source References

| Suite | File | Commit |
|---|---|---|
| Existing unit budget tests | `packages/sdk/test/unit/workflow-child-budget.test.mjs:28-99` | `c04e176c4` |
| Existing scripts-gate limit test | `packages/sdk/test/unit/workflow-scripts-gate.test.mjs:284-299` | `c04e176c4` |
| Existing parent-view cap tests | `packages/sdk/test/local/child-lifecycle-parent-view.test.js:175-201` | `c04e176c4` |
| Existing PG start-limits test | `packages/sdk/test/local/workflow-start-limits.test.js:37-98` | `c04e176c4` |
| Existing PG child-spawn store test | `packages/sdk/test/local/workflow-child-spawn-store.test.js:194-208` | `c04e176c4` |
| Existing PG start-review race test | `packages/sdk/test/local/workflow-start-review.test.js:114-150` | `c04e176c4` |
| Existing PG migration-0088 index test | `packages/sdk/test/local/workflow-migration-0088.test.js:57-85` | `c04e176c4` |
| Existing 1.0.87 freeze pin test | `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs:1-160` | `c04e176c4` |
