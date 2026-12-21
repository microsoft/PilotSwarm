# Issue 234 Implementation Report

Status: Ready for PR against `microsoft/PilotSwarm#234`
Base commit: `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)
Branch: `waldemort/issue-234-non-canvas-control-tool-refusals-are-ret`

## Summary of Changes

All 26 handler-level refusal sites in `ManagedSession.buildToolHandlers` now return `failureToolResult(...)` instead of plain `"Error: ..."` strings.
They span `cron` (3), `show_artifact` (3), `set_session_model` (8 sites / 9 messages), and `spawn_agent` (12).
Each refusal preserves its exact reason text without the redundant `"Error: "` prefix, matching the canvas tools from PR #232.
When any of these refusals runs inside `@github/copilot-sdk`, the runtime now emits `tool.execution_complete` with `success: false` and `error.message`, `session-proxy.ts` increments `turnTelemetry.toolErrors`, and chat activity renders `"Failed"`.

All non-refusal paths remain unchanged:
- `blockedAfterTurnBoundary(...)` in `show_artifact`, `set_session_model`, and `spawn_agent`.
- `acknowledgeTurnBoundary(...)` in `set_session_model` (both accepted and failed model switches so `detectFailedModelSwitch` works across active and frozen orchestrations) and fallback `spawn_agent`.
- Bridge pass-throughs (`set_session_model` title-only, `spawn_agent` inline) and the shared `workflowScheduleRefusal(...)` helper.
- All frozen orchestration files (`orchestration_1_0_XX`), SQL migrations, and `CHANGELOG.md`.

## Deviations from the Specs

1. **Telemetry assertion surface:** `test-spec.md` described verifying `toolErrors` via turn telemetry. In `session-proxy.ts`, `toolCalls` and `toolErrors` are persisted through `catalog.completeTurnWriteback(...)` rather than a `session.turn_completed` event, so the real Copilot SDK test asserts `completeTurnWriteback` directly (`toolCalls: 4, toolErrors: 4`).
2. **Post-review tightening:** Following Round 1 review, the real Copilot SDK test switched its `spawn_agent` call to schema-valid `{ task: "child", lock_title: true }` and asserted exact `event.data.error.message` per `toolName`. `design-spec.md` and `impl-spec.md` received three minor accuracy clarifications.

## Test Verification

All commands ran on `pse-devws2-builder-0` inside `/workspace/tasks/pilotswarm-issue-234` with `PG*` and `AZURE_*` unset and Node `v24.22.1`.

| Command | Result | Counts / Details |
|---|---|---|
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/non-canvas-control-tool-refusals.test.js` (TDD red, before fix) | Expected failure | 33 failed, 7 passed (40 total); real CLI test failed with `success: true` instead of `false`. |
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` succeeded, 0 errors. |
| `npm run lint` | Passed | `tsc --noEmit` succeeded, 0 errors. |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/non-canvas-control-tool-refusals.test.js test/local/inline-control-tools.test.js test/local/session-title-tools.test.js test/local/workflow-agent-scheduling.test.js` | Passed | 4 files passed, 317/317 tests passed (40 new + 178 + 77 + 22). |
| `node --test packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs packages/sdk/test/unit/show-artifact-tool.test.mjs` | Passed | 23/23 unit tests passed against built `dist/`. |
| `node --test packages/app/ui/core/test/chat-activity.test.mjs` | Passed | 5/5 UI chat-activity tests passed. |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,298 indexed files, 0 findings. |
| `node /ws/shared/skills/blackfinger-writing/scripts/check-spec-style.mjs docs/botdocs/issue-234/*.md` | Passed | 4 files checked, 0 findings. |

## Review Rounds

### Round 1 — Approved (0 blockers, 1 important, 3 minor)

| Severity | Finding | Action taken |
|---|---|---|
| Important | Real Copilot CLI test checked only `Boolean(event.data.error)` and passed enum-invalid `context_tier: "huge"`. | Updated `non-canvas-control-tool-refusals.test.js` to pass schema-valid `{ task: "child", lock_title: true }` and assert exact `event.data.error.message` for every `toolName`. |
| Minor | `detectFailedModelSwitch` no longer matches no-bridge `"set_session_model is unavailable"` on `data.result`. | Documented under **Compatibility and Risks** in `design-spec.md` (production unaffected because `runTurnImpl` always supplies `controlToolBridge`). |
| Minor | `workflowScheduleRefusal` was grouped under bridge pass-throughs, and `wait`/`wait_on_worker` were missing from the audit row. | Split `workflowScheduleRefusal` into its own follow-up row and added `wait` and `wait_on_worker` to the audit row in `design-spec.md`. |
| Minor | `impl-spec.md` Step 1.5 called `isFailureToolCompletion` a UI classifier. | Clarified that `isFailureToolCompletion` is the `session-proxy.ts` telemetry classifier and `chat-activity.js` drives UI `"Failed"` rendering. |

## Compatibility

- No existing SDK exports, tool names, schemas, event types, success result shapes, turn-boundary strings, orchestration versions, frozen copies, or SQL schemas changed.
- `existing-test-edit` was relaxed by the owner for the five plain-string assertions listed below. No other existing test line was edited or deleted.

### Rules Relaxed for This Change

| Rule | Why the fix cannot be made without it | Exactly what it touches | Owner approval |
|---|---|---|---|
| `existing-test-edit` | Five existing assertions inspect raw handler returns of `set_session_model` or `spawn_agent` as plain strings; returning `failureToolResult` makes string matchers fail on the object shape. | 1. `packages/sdk/test/local/session-title-tools.test.js` line 111.<br>2. `packages/sdk/test/local/session-title-tools.test.js` line 164.<br>3. `packages/sdk/test/local/inline-control-tools.test.js` lines 798–800.<br>4. `packages/sdk/test/local/inline-control-tools.test.js` line 1128.<br>5. `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` line 144. | Approved by the owner, Affan Dar, on 2026-12-11 (PST) for issue #234. Scope: convert the 26 handler-level refusals of `show_artifact`, `cron`, `spawn_agent`, and `set_session_model` to `failureToolResult`. Update only those five assertions to read the same text from the failure result. |

### Exact Existing Test Diff Verification

Verification commands run:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test/local/session-title-tools.test.js packages/sdk/test/local/inline-control-tools.test.js packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs
```

| File | Old assertion | New assertion |
|---|---|---|
| `packages/sdk/test/local/session-title-tools.test.js` (line 111) | `expect(await h.call("set_session_model", args)).toContain("Error:");` | `expect(await h.call("set_session_model", args)).toMatchObject({ resultType: "failure", error: expect.stringMatching(/\S/), textResultForLlm: expect.stringContaining("Tool failed:") });` |
| `packages/sdk/test/local/session-title-tools.test.js` (line 164) | `expect(await h.call("spawn_agent", { task: "Analyze.", lock_title: true })).toContain("requires a title");` | `expect(await h.call("spawn_agent", { task: "Analyze.", lock_title: true })).toMatchObject({ resultType: "failure", error: expect.stringContaining("requires a title"), textResultForLlm: expect.stringContaining("requires a title") });` |
| `packages/sdk/test/local/inline-control-tools.test.js` (lines 798–800) | Three `.toContain(...)` calls on `completion.data.result` (`required_tool is no longer supported by spawn_agent`, `ps_list_agents`, `agent_name`). | `expect(completion.data.result).toMatchObject({ resultType: "failure", error: expect.stringContaining("required_tool is no longer supported by spawn_agent"), textResultForLlm: expect.stringContaining("required_tool is no longer supported by spawn_agent") })` plus `toContain("ps_list_agents")` and `toContain("agent_name")` on `textResultForLlm`. |
| `packages/sdk/test/local/inline-control-tools.test.js` (line 1128) | `expect(await tool.handler({ task: "review", context_tier: "huge" })).toContain("context_tier must be one of");` | `expect(await tool.handler({ task: "review", context_tier: "huge" })).toMatchObject({ resultType: "failure", error: expect.stringContaining("context_tier must be one of"), textResultForLlm: expect.stringContaining("context_tier must be one of") });` |
| `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` (line 144) | `assert.match(result, /cannot be combined/);` | `assert.equal(result.resultType, "failure"); assert.match(result.error, /cannot be combined/); assert.match(result.textResultForLlm, /cannot be combined/);` |

## Changelog entry

- **Fixed non-canvas control tool refusal reporting (#234):** Handler-level refusals in `show_artifact`, `cron`, `set_session_model`, and `spawn_agent` now return structured `failureToolResult` objects. The SDK now emits `success: false`, chat renders `Failed`, and turn telemetry counts them in `toolErrors`.

## Follow-ups

- Convert `workflowScheduleRefusal` (shared by `wait`, `wait_on_worker`, `cron`, and `cron_at`) to `failureToolResult` alongside updates to `workflow-agent-scheduling.test.js`.
- Audit and convert remaining `buildToolHandlers` plain-string refusals (`report_cycle`, `cron_at`, `load_skill`, `use_package`, `regenerate_*`, `*_session_message`, `message_agent`, `stop_agent_turn`, workflow tools, `create_agent_session`, and `set_session_workspace`) in a dedicated follow-up PR.
- Consider updating `detectFailedModelSwitch` only if a future orchestration version needs to read `data.error.message` in addition to `data.result`.
