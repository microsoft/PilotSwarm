# Issue 234 Design Spec: Structured Failures for Non-Canvas Control Tool Refusals

Status: Proposed for `microsoft/PilotSwarm#234`
Base commit: `03c00d0d3175857afd5893ffc895bffaac5d4a19` (`origin/main`)

## Summary

Four built-in control tools return plain error strings when a handler refuses a call or fails to emit a presentation event.
The runtime treats plain strings as successful calls, so chat shows Done, error counts stay zero, and the model may claim success.
This change converts all 26 handler-level refusals in those four tools to structured failure results while preserving refusal texts, turn boundaries, and bridge pass-throughs.

## Background

During every agent turn, the session wrapper builds built-in control tool handlers and registers them with the model runtime.
When the model invokes a control tool, the runtime sends the return value back to the model.
It also emits a tool completion event for telemetry and UI rendering.

| Name | Meaning |
|---|---|
| `buildToolHandlers` | Method on `ManagedSession` that constructs per-turn built-in tool handlers, including `show_artifact`, `cron`, `set_session_model`, and `spawn_agent`. |
| `failureToolResult` | Helper returning `{ textResultForLlm, resultType: "failure", error, toolTelemetry: {} }`. |
| `tool.execution_complete` | Runtime event emitted after a tool handler returns; carries `success: false` when `resultType` is `"failure"`. |
| `isFailureToolCompletion` | Telemetry classifier in `session-proxy.ts` that increments `toolErrors` when a completion event reports failure. |
| `acknowledgeTurnBoundary` | Plain-string marker returned when a control tool intentionally schedules the turn to suspend. |

## Repro

An agent runs in a session where `show_artifact` fails because the event channel callback throws while presenting `"report.html"`.

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | The model calls `show_artifact` with `{ filename: "report.html" }`. | Handler enters `try` block and calls `opts.onEvent(...)`. |
| 2 | `opts.onEvent` throws an exception synchronously. | `catch` block returns the plain string `"Error: could not present report.html."`. |
| 3 | The model runtime normalizes the plain string return value. | `tool.execution_complete` emits with `success: true` and `result.content = "Error: could not present report.html."`. |
| 4 | `session-proxy.ts` classifies the completion event via `isFailureToolCompletion`. | Returns `false`; `turnTelemetry.toolErrors` remains `0`. |
| 5 | Chat activity renders the tool call status from `tool.execution_complete`. | Status renders as `"Done"` (wrong); nothing opened in the portal. |

The user sees a green `"Done"` badge for `show_artifact` even though the preview never opened.
Telemetry records zero tool errors, and the model can report success.
The same failure occurs for invalid arguments on `cron`, `spawn_agent`, and `set_session_model`, and for missing bridges or event channels.

## Why It Happens

In the Copilot SDK, any tool handler that returns a plain string is classified as `resultType: "success"`.
Only a structured tool result object with `resultType: "failure"` causes the runtime to emit `tool.execution_complete` with `success: false` and an `error` payload.

PR #232 updated the seven canvas tool handlers in `ManagedSession.buildToolHandlers` to call `failureToolResult(...)` and updated `isFailureToolCompletion` to check `eventData.success === false`.
Four non-canvas control tools in `ManagedSession.buildToolHandlers` kept returning plain `"Error: ..."` strings across 26 handler-level refusal sites:

| Control tool | Handler-level refusal sites | Failure categories |
|---|---|---|
| `cron` | 3 | Missing `seconds` / `action`, interval under 15s, missing `reason`. |
| `show_artifact` | 3 | Missing `filename`, missing `opts.onEvent`, `opts.onEvent` throw. |
| `set_session_model` | 8 (9 messages) | Empty `model`, missing `model` and `title`, invalid `title`, `reasoning_effort` or `context_tier` without `model`, invalid `context_tier`, invalid `reasoning_effort`, missing `controlBridge`. |
| `spawn_agent` | 12 | Invalid `grant`/`tools` or `tool_names` mix. Workspace override or invalid workspace text. Removed `required_tool`, missing `agent_name`/`task`, invalid `reasoning_effort`/`context_tier`/`lock_title`, or `lock_title=true` without title or agent. |

Exact line numbers are pinned in the **Source References** table below.

## The Fix

Every handler-level refusal in `show_artifact`, `cron`, `set_session_model`, and `spawn_agent` returns `failureToolResult(<message>)`.
Each call keeps the exact existing refusal text without the redundant `"Error: "` prefix, matching the canvas tools.
`blockedAfterTurnBoundary`, `acknowledgeTurnBoundary`, and bridge pass-through returns stay unchanged.

### Primary Trace: `show_artifact` Presentation Failure (Fixed)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | The model calls `show_artifact` with `{ filename: "report.html" }`. | Handler enters `try` block and calls `opts.onEvent(...)`. |
| 2 | **Changed:** `opts.onEvent` throws; `catch` returns `failureToolResult("could not present report.html.")`. | Return value has `resultType: "failure"`, `error: "could not present report.html."`, `textResultForLlm: "Tool failed: could not present report.html."`. |
| 3 | The model runtime inspects `resultType: "failure"`. | `tool.execution_complete` emits with `success: false` and `error` naming the refusal. |
| 4 | `session-proxy.ts` classifies the completion event via `isFailureToolCompletion`. | Returns `true`; `turnTelemetry.toolErrors` increments to `1`. |
| 5 | Chat activity renders the tool call status from `tool.execution_complete`. | Status renders as `"Failed"` (right), and the model sees `"Tool failed: could not present report.html."`. |

### Secondary Trace: Unsuccessful Model Switch via Bridge (Preserved)

| Step | What happens | Value or state after step |
|---|---|---|
| 1 | The model calls `set_session_model` with `{ model: "fixture:missing" }`. | Validation passes; handler calls `controlBridge.setSessionModel(...)`. |
| 2 | Bridge returns `"[SYSTEM: set_session_model failed: unknown model.]"`. | Handler pushes `{ type: "completed", content: "Model switch failed. Continuing on the unchanged model." }`. |
| 3 | Handler returns `` `${result}\n${acknowledgeTurnBoundary("set_session_model")}` ``. | Turn ends cleanly; `detectFailedModelSwitch` in active and frozen orchestrations detects the failure marker. |

## What the Fix Does Not Cover

This change is scoped to the 26 handler-level refusals in `show_artifact`, `cron`, `set_session_model`, and `spawn_agent`.
The following paths remain unchanged by design:

| Category | Concrete example | Why left unchanged |
|---|---|---|
| Turn-boundary guard | `show_artifact` called after `wait` returns `blockedAfterTurnBoundary("show_artifact")`. | Deliberate turn-control notice; changing it is outside refusal scope. |
| Turn-boundary acknowledgement | `set_session_model` with an unknown model returns `${result}\n${acknowledgeTurnBoundary("set_session_model")}`. | Active and frozen orchestrations `1.0.82`–`1.0.85` scan this plain-string result in `detectFailedModelSwitch`; frozen orchestration files cannot be edited. |
| Bridge pass-throughs | `set_session_model` title-only bridge reply `"Error: title update failed."` and `spawn_agent` bridge reply. | Callers and existing tests (`session-title-tools.test.js`) own bridge contracts separately. |
| Shared Workflow-deadline refusal | `cron`, `wait`, `wait_on_worker`, and `cron_at` return `workflowScheduleRefusal(...)` when a wake reaches the visit deadline. | Existing tests in `workflow-agent-scheduling.test.js` assert plain strings and are outside the authorized edit list; handle in a follow-up. |
| Other `buildToolHandlers` tools (audit) | `wait`, `wait_on_worker`, `report_cycle`, `cron_at`, `load_skill`, and `use_package`. `regenerate_context`/`regenerate_agent`, `send_session_message`/`reply_session_message`, `message_agent`, `stop_agent_turn`. Workflow tools (`spawn_workflow`, `enable_workflows`, etc.), `create_agent_session`, and `set_session_workspace`. | Separate existing tests assert plain `"Error: ..."` strings on several of these tools (`inline-control-tools.test.js`, `workflow-context-on-demand.test.js`, `workflow-agent-scheduling.test.js`); track them in a follow-up issue if desired. |

## Rejected Alternatives

| Alternative | Why rejected |
|---|---|
| Keep `"Error: "` inside `failureToolResult("Error: ...")` | Produces redundant `"Tool failed: Error: ..."` in `textResultForLlm` and contradicts all 25 canvas tool call sites added in PR #232. |
| Convert the unsuccessful `set_session_model` bridge path to `failureToolResult` | Frozen orchestrations (`1.0.82`–`1.0.85`) run `detectFailedModelSwitch` on plain string or `{ content }` results and cannot be edited. |
| Convert every remaining control tool in `buildToolHandlers` in the same PR | Would break unrelated tests (`workflow-agent-scheduling.test.js`, `workflow-context-on-demand.test.js`, `spawn_workflow`/`message_agent`/`stop_agent_turn` assertions) outside the approved scope. |
| Wrap `failureToolResult` inside `session-proxy.ts` by sniffing `"Error:"` strings | Ordinary successful tool outputs can contain `"Error:"` text; `isFailureToolCompletion` deliberately rejects string sniffing. |

## Compatibility and Risks

- **Tool surface compatibility:** Tool names, JSON schemas, success return shapes, `blockedAfterTurnBoundary`, `acknowledgeTurnBoundary`, and bridge pass-through shapes stay identical.
- **Telemetry count change:** Handler-level refusals on `show_artifact`, `cron`, `set_session_model`, and `spawn_agent` now emit `success: false` and increment `turnTelemetry.toolErrors` and `pilotswarm.tool_errors`. This matches PR #232's canvas behavior and is the intended fix.
- **Orchestration safety:** Zero changes to active or frozen orchestration code (`orchestration_1_0_XX`); replay determinism is unaffected. Note: `detectFailedModelSwitch` inspects `data.result`, so it no longer matches the no-bridge `"set_session_model is unavailable"` refusal (which now lives in `error.message`). Production is unaffected because `runTurnImpl` always passes `controlToolBridge`.
- **Existing test impact:** Five assertions in three existing test files called handlers directly or inspected `FakeCopilotSession` raw results as plain strings. Those five assertions are updated under the owner relaxation documented below.

## Rules Relaxed for This Change

| Rule | Why the fix cannot be made without it | Exactly what it touches | Owner approval |
|---|---|---|---|
| `existing-test-edit` | Five existing assertions inspect the raw handler return of `set_session_model` or `spawn_agent` with `.toContain(...)` or `assert.match(result, ...)` expecting a plain string; returning `failureToolResult` makes those five string matchers fail on the object shape. | 1. `packages/sdk/test/local/session-title-tools.test.js` line 111: old `expect(await h.call("set_session_model", args)).toContain("Error:")` -> new `expect(await h.call("set_session_model", args)).toMatchObject({ resultType: "failure", error: expect.stringMatching(/\S/), textResultForLlm: expect.stringContaining("Tool failed:") })`.<br>2. `packages/sdk/test/local/session-title-tools.test.js` line 164: old `expect(await h.call("spawn_agent", { task: "Analyze.", lock_title: true })).toContain("requires a title")` -> new `expect(await h.call("spawn_agent", { task: "Analyze.", lock_title: true })).toMatchObject({ resultType: "failure", error: expect.stringContaining("requires a title"), textResultForLlm: expect.stringContaining("requires a title") })`.<br>3. `packages/sdk/test/local/inline-control-tools.test.js` lines 798–800: old three `expect(completion.data.result).toContain(...)` assertions -> new `expect(completion.data.result).toMatchObject({ resultType: "failure", error: expect.stringContaining("required_tool is no longer supported by spawn_agent"), textResultForLlm: expect.stringContaining("required_tool is no longer supported by spawn_agent") })` plus `toContain("ps_list_agents")` and `toContain("agent_name")` on `completion.data.result.textResultForLlm`.<br>4. `packages/sdk/test/local/inline-control-tools.test.js` line 1128: old `expect(await tool.handler({ task: "review", context_tier: "huge" })).toContain("context_tier must be one of")` -> new `expect(await tool.handler({ task: "review", context_tier: "huge" })).toMatchObject({ resultType: "failure", error: expect.stringContaining("context_tier must be one of"), textResultForLlm: expect.stringContaining("context_tier must be one of") })`.<br>5. `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` line 144: old `assert.match(result, /cannot be combined/)` -> new `assert.equal(result.resultType, "failure"); assert.match(result.error, /cannot be combined/); assert.match(result.textResultForLlm, /cannot be combined/)`. | Approved by the owner, Affan Dar, on 2026-12-11 (PST) for issue #234. Scope: convert the 26 handler-level refusals of `show_artifact`, `cron`, `spawn_agent`, and `set_session_model` to `failureToolResult`. Update only those five assertions to read the same text from the failure result. |

## Source References

| Claim | Repo | File and lines | Commit SHA |
|---|---|---|---|
| `failureToolResult` helper shape | `pilotswarm` | `packages/sdk/src/managed-session.ts:947-955` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `cron` handler-level refusals (3 sites) | `pilotswarm` | `packages/sdk/src/managed-session.ts:2624-2639` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `show_artifact` handler-level refusals (3 sites) | `pilotswarm` | `packages/sdk/src/managed-session.ts:2791-2811` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Canvas `failureToolResult` precedent (PR #232) | `pilotswarm` | `packages/sdk/src/managed-session.ts:2837-3067` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `set_session_model` handler-level refusals (8 sites) and boundary paths | `pilotswarm` | `packages/sdk/src/managed-session.ts:3244-3287` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| `spawn_agent` handler-level refusals (12 sites) | `pilotswarm` | `packages/sdk/src/managed-session.ts:3393-3474` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Telemetry failure classification and `toolErrors` count | `pilotswarm` | `packages/sdk/src/session-proxy.ts:863-870` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Frozen `detectFailedModelSwitch` string scan | `pilotswarm` | `packages/sdk/src/orchestration/turn.ts:32-44` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Chat UI `"Failed"` vs `"Done"` status mapping | `pilotswarm` | `packages/app/ui/core/src/chat-activity.js:49-60` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Existing test assertions under `existing-test-edit` | `pilotswarm` | `packages/sdk/test/local/session-title-tools.test.js:111-164` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Existing test assertions under `existing-test-edit` | `pilotswarm` | `packages/sdk/test/local/inline-control-tools.test.js:798-1128` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
| Existing test assertion under `existing-test-edit` | `pilotswarm` | `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs:144` | `03c00d0d3175857afd5893ffc895bffaac5d4a19` |
