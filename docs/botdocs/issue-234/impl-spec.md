# Issue 234 Implementation Spec

Status: Proposed for `microsoft/PilotSwarm#234`
Base commit: `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

## Overview

This plan updates 26 handler-level refusal return sites in `packages/sdk/src/managed-session.ts` to call `failureToolResult(...)`.
It adds a dedicated regression test file first (TDD red phase) and then applies the minimal production edit.
Under the approved `existing-test-edit` relaxation, it updates five string assertions across three existing test files.

## File Ownership

| File | Action | Purpose |
|---|---|---|
| `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js` | Create | Regression tests for all 26 refusal sites, success paths, preserved boundary/pass-through paths, real SDK `success: false` emission, and `toolErrors` counting. |
| `packages/sdk/src/managed-session.ts` | Edit | Convert 26 handler-level refusal returns in `cron`, `show_artifact`, `set_session_model`, and `spawn_agent` to `failureToolResult(...)`. |
| `packages/sdk/test/local/session-title-tools.test.js` | Edit (relaxed) | Update lines 111 and 164 to read refusal text from the structured failure object. |
| `packages/sdk/test/local/inline-control-tools.test.js` | Edit (relaxed) | Update lines 798–800 and 1128 to read refusal text from the structured failure object. |
| `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` | Edit (relaxed) | Update line 144 to read refusal text from the structured failure object. |

## Ordered Implementation Steps

### Step 1: Add Failing Regression Tests (TDD Red)

Create `packages/sdk/test/local/non-canvas-control-tool-refusals.test.js` covering:
1. All 3 `cron` handler-level refusals.
2. All 3 `show_artifact` handler-level refusals (missing filename, missing `opts.onEvent`, throwing `opts.onEvent`).
3. All 8 `set_session_model` handler-level refusal sites (9 refusal messages across validation and missing `controlBridge`).
4. All 12 `spawn_agent` handler-level refusal sites.
5. Real `@github/copilot-sdk` CLI turn via `createNativeCopilotProvider` verifying `tool.execution_complete` emits `success: false` with the exact handler refusal in `error.message`. Verify `isFailureToolCompletion` (the telemetry/metrics classifier in `session-proxy.ts`) returns `true` and `completeTurnWriteback` records `toolErrors: 4`. UI `"Failed"` rendering lives in `packages/app/ui/core/src/chat-activity.js` and is verified by `chat-activity.test.mjs`.
6. Successful control calls and preserved `blockedAfterTurnBoundary`, `acknowledgeTurnBoundary` (including failed model switch + `detectFailedModelSwitch`), and bridge pass-through returns.

Run vitest on the new file before editing `managed-session.ts` and confirm the refusal tests fail because handlers still return plain strings.

### Step 2: Update `packages/sdk/src/managed-session.ts`

In `ManagedSession.buildToolHandlers`, wrap each of the 26 handler-level refusal returns in `failureToolResult(...)`, stripping only the leading `"Error: "` prefix and keeping the exact refusal text:

| # | Tool | Original line | Refusal message passed to `failureToolResult(...)` |
|---|---|---|---|
| 1 | `cron` | 2626 | `"cron requires seconds or action='cancel'."` |
| 2 | `cron` | 2629 | `"cron interval must be at least 15 seconds."` |
| 3 | `cron` | 2634 | `"cron reason is required when setting a schedule."` |
| 4 | `show_artifact` | 2794 | `"show_artifact requires a filename."` |
| 5 | `show_artifact` | 2796 | `"show_artifact is unavailable in this session (no event channel)."` |
| 6 | `show_artifact` | 2809 | `` `could not present ${filename}.` `` |
| 7 | `set_session_model` | 3248 | `"model must not be empty."` |
| 8 | `set_session_model` | 3249 | `"at least one of model or title is required."` |
| 9 | `set_session_model` | 3251 | `"title must be nonempty text, or exactly an empty string to unlock."` |
| 10 | `set_session_model` | 3253 | `"reasoning_effort requires model."` |
| 11 | `set_session_model` | 3254 | `"context_tier requires model."` |
| 12 | `set_session_model` | 3256 | `"context_tier must be one of default, long_context."` |
| 13 | `set_session_model` | 3260 | `"reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max."` |
| 14 | `set_session_model` | 3262–3264 | `model ? "set_session_model is unavailable in this session." : "session title changes are unavailable in this session."` |
| 15 | `spawn_agent` | 3397 | `"deprecated tool_names cannot be combined with grant or tools."` |
| 16 | `spawn_agent` | 3399 | `"grant must be all, none, or a list of distinct tool, package: or mcp: names."` |
| 17 | `spawn_agent` | 3400 | `"tools must be none or a list of 1 to 64 distinct tool names."` |
| 18 | `spawn_agent` | 3402 | `"grant and tools require session orchestration 1.0.84."` |
| 19 | `spawn_agent` | 3405 | `"a session inside a Workflow cannot choose a different workspace. Omit workspace to inherit the Workflow's Start-time selection."` |
| 20 | `spawn_agent` | 3418 | `` `${checked.code}: ${checked.message}` `` |
| 21 | `spawn_agent` | 3427 | `"required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task."` |
| 22 | `spawn_agent` | 3430 | `"agent_name or task is required."` |
| 23 | `spawn_agent` | 3434 | `"reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max."` |
| 24 | `spawn_agent` | 3437 | `"context_tier must be one of default, long_context."` |
| 25 | `spawn_agent` | 3440 | `"lock_title must be a boolean."` |
| 26 | `spawn_agent` | 3445 | `"lock_title=true requires a title or a named agent with a default title."` |

Leave these lines untouched:
- `blockedAfterTurnBoundary(...)` in `show_artifact`, `set_session_model`, and `spawn_agent`.
- `workflowScheduleRefusal(...)` in `cron`.
- `if (!model) return result;` and both `acknowledgeTurnBoundary("set_session_model")` returns in `set_session_model`.
- `controlBridge.spawnAgent(...)` and `acknowledgeTurnBoundary("spawn_agent")` in `spawn_agent`.
- All frozen orchestration files.

### Step 3: Update the Five Existing Test Assertions (Relaxed)

Apply minimal assertion updates in the three authorized test files so each verifies `resultType: "failure"` and reads the exact same refusal text from `error` / `textResultForLlm`:
1. `packages/sdk/test/local/session-title-tools.test.js` (lines 111 and 164).
2. `packages/sdk/test/local/inline-control-tools.test.js` (lines 798–800 and 1128).
3. `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` (line 144).

### Step 4: Build, Verify, and Commit

1. Run `npm run build --workspace=pilotswarm-sdk` so `packages/sdk/dist/` reflects the edit before `node --test` unit tests run.
2. Run all targeted tests from `test-spec.md`.
3. Run `node scripts/check-repository-privacy.mjs`.
4. Verify git author/committer identity has no `root@` entries and commit on `waldemort/issue-234-non-canvas-control-tool-refusals-are-ret`.
