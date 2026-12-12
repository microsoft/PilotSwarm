# Issue 234 Test Spec

Status: Proposed for `microsoft/PilotSwarm#234`
Base commit: `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

## Scope

All tests run on the assigned builder pod inside `/workspace/tasks/pilotswarm-issue-234` with `PG*` and `AZURE_*` unset and Node 24.22.1 on `PATH`.
No PostgreSQL database or external model provider is required.

## New Regression Tests (Must Fail Before Fix)

File: `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js`

| Test group | Coverage | Why it fails before the fix |
|---|---|---|
| `show_artifact` refusals (3 cases) | Empty/whitespace filename, missing `opts.onEvent`, synchronous throw inside `opts.onEvent`. | Handler returns a plain `"Error: ..."` string instead of `{ resultType: "failure", error, textResultForLlm }`. |
| `cron` refusals (3 cases) | Missing/non-finite `seconds`, interval `< 15`, missing/blank `reason`. | Handler returns a plain `"Error: ..."` string instead of a failure result object. |
| `set_session_model` refusals (9 cases across 8 sites) | Empty `model`, neither `model` nor `title`, invalid `title`, `reasoning_effort` without `model`, `context_tier` without `model`, invalid `context_tier`, invalid `reasoning_effort`, missing `controlBridge` (with and without `model`). | Handler returns a plain `"Error: ..."` string instead of a failure result object. |
| `spawn_agent` refusals (12 cases) | `tool_names` + `grant`/`tools`, invalid `grant`/`tools`, missing 1.0.84 support. Workflow workspace override and invalid workspace text. Removed `required_tool`, missing `agent_name`/`task`, invalid `reasoning_effort`/`context_tier`/`lock_title`, and `lock_title=true` without title or agent. | Handler returns a plain `"Error: ..."` string instead of a failure result object. |
| Real Copilot SDK end-to-end refusal and telemetry | Real `SessionManager` + local `createNativeCopilotProvider` invoking refused `show_artifact`, `cron`, `spawn_agent`, and `set_session_model` calls through `runTurn`. | Before the fix, `@github/copilot-sdk` emits `tool.execution_complete` with `success: true`, `isFailureToolCompletion` returns `false`, and `turnTelemetry.toolErrors` is `0`. After the fix, `success` is `false`, `error` carries the refusal text, `isFailureToolCompletion` returns `true`, and `toolErrors` matches the refusal count. |
| Preserved success, turn-boundary, and bridge paths | Successful `show_artifact`, `cron` set/cancel, `set_session_model` title/model switch, `spawn_agent` inline/fallback; `blockedAfterTurnBoundary`; failed model-switch `acknowledgeTurnBoundary` + `detectFailedModelSwitch`; bridge pass-throughs and `workflowScheduleRefusal`. | Guards against regressions in non-refusal paths. |

## Existing Test Files Covering Touched Code

| Test file | Runner | Reason included |
|---|---|---|
| `packages/sdk/test/local/inline-control-tools.test.js` | `vitest` | Covers `ManagedSession` control tools, canvas failures, `isFailureToolCompletion`, and two relaxed `spawn_agent` assertions (lines 798–800 and 1128). |
| `packages/sdk/test/local/session-title-tools.test.js` | `vitest` | Covers `set_session_model` title/model handling, `spawn_agent` title locking, and two relaxed assertions (lines 111 and 164). |
| `packages/sdk/test/local/workflow-agent-scheduling.test.js` | `vitest` | Verifies `cron` `workflowScheduleRefusal` bridge behavior stays unchanged. |
| `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` | `node --test` | Covers `spawn_agent` composition rules and one relaxed assertion (line 144). |
| `packages/sdk/test/unit/show-artifact-tool.test.mjs` | `node --test` | Verifies `show_artifact` declaration, schema sharing, registration, and event contract. |
| `packages/app/ui/core/test/chat-activity.test.mjs` | `node --test` | Verifies chat activity renders `tool.execution_complete` with `success: false` as `"Failed"`. |

## Exact Commands

```bash
# Common shell preamble inside pse-devws2-builder-0
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
cd /workspace/tasks/pilotswarm-issue-234

# 1. Build SDK
npm run build --workspace=pilotswarm-sdk

# 2. Targeted local vitest suites (new regression file + existing local coverage)
npm exec --workspace=pilotswarm-sdk -- vitest run \
  test/local/non-canvas-control-tool-refusals.test.js \
  test/local/inline-control-tools.test.js \
  test/local/session-title-tools.test.js \
  test/local/workflow-agent-scheduling.test.js

# 3. Targeted SDK unit tests (against built dist/)
node --test \
  packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs \
  packages/sdk/test/unit/show-artifact-tool.test.mjs

# 4. Targeted UI chat-activity status check
node --test packages/app/ui/core/test/chat-activity.test.mjs

# 5. Repository privacy check
node scripts/check-repository-privacy.mjs
```
