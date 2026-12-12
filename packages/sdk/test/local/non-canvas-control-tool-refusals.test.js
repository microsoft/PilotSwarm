import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ManagedSession } from "../../src/managed-session.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { isFailureToolCompletion } from "../../src/session-proxy.ts";
import { detectFailedModelSwitch } from "../../src/orchestration/turn.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

function makeToolHarness({ config = {}, controlToolBridge, onEvent } = {}) {
    const session = { abort() {} };
    const managed = new ManagedSession("refusal-test-session", session, config);
    const state = {
        session,
        pendingActions: [],
        queuedActions: [],
        subAgents: [],
        waitThreshold: 0,
    };
    const handlers = managed.buildToolHandlers(state, {
        ...(controlToolBridge !== undefined ? { controlToolBridge } : {}),
        ...(onEvent !== undefined ? { onEvent } : {}),
    });
    return {
        state,
        handlers,
        call: (name, args = {}) => {
            const tool = handlers.find((entry) => entry.name === name);
            if (!tool) throw new Error(`Tool not registered: ${name}`);
            return tool.handler(args);
        },
    };
}

function expectFailureResult(result, expectedMessage) {
    expect(result).toEqual({
        resultType: "failure",
        error: expectedMessage,
        textResultForLlm: `Tool failed: ${expectedMessage}`,
        toolTelemetry: {},
    });
}

describe("non-canvas control tool refusals return failureToolResult", () => {
    describe("show_artifact (3 handler-level refusal sites)", () => {
        it("returns failureToolResult when filename is missing or blank", async () => {
            const onEvent = vi.fn();
            const h = makeToolHarness({ onEvent });
            for (const args of [{}, { filename: "" }, { filename: "   " }]) {
                expectFailureResult(
                    await h.call("show_artifact", args),
                    "show_artifact requires a filename.",
                );
            }
            expect(onEvent).not.toHaveBeenCalled();
        });

        it("returns failureToolResult when no event channel is available", async () => {
            const h = makeToolHarness();
            expectFailureResult(
                await h.call("show_artifact", { filename: "report.html" }),
                "show_artifact is unavailable in this session (no event channel).",
            );
        });

        it("returns failureToolResult when the synchronous presentation callback throws", async () => {
            const onEvent = vi.fn(() => {
                throw new Error("socket closed");
            });
            const h = makeToolHarness({ onEvent });
            expectFailureResult(
                await h.call("show_artifact", { filename: "report.html" }),
                "could not present report.html.",
            );
            expect(onEvent).toHaveBeenCalledTimes(1);
        });

        it("preserves successful show_artifact results", async () => {
            const onEvent = vi.fn();
            const h = makeToolHarness({ onEvent });
            const raw = await h.call("show_artifact", { filename: "report.html", fullscreen: true, note: "Latest" });
            expect(typeof raw).toBe("string");
            expect(JSON.parse(raw)).toMatchObject({
                shown: true,
                filename: "report.html",
                fullscreen: true,
                link: "artifact://refusal-test-session/report.html",
            });
            expect(onEvent).toHaveBeenCalledTimes(1);
        });
    });

    describe("cron (3 handler-level refusal sites)", () => {
        it.each([
            ["missing seconds and action", {}, "cron requires seconds or action='cancel'."],
            ["non-finite seconds", { seconds: Number.NaN, reason: "poll" }, "cron requires seconds or action='cancel'."],
            ["interval under 15 seconds", { seconds: 14, reason: "poll" }, "cron interval must be at least 15 seconds."],
            ["missing reason", { seconds: 30 }, "cron reason is required when setting a schedule."],
            ["blank reason", { seconds: 30, reason: "   " }, "cron reason is required when setting a schedule."],
        ])("returns failureToolResult for %s", async (_label, args, message) => {
            const h = makeToolHarness();
            expectFailureResult(await h.call("cron", args), message);
            expect(h.state.queuedActions).toEqual([]);
        });

        it("preserves successful cron set and cancel results", async () => {
            const h = makeToolHarness();
            const setRaw = await h.call("cron", { seconds: 60, reason: "check status" });
            expect(JSON.parse(setRaw)).toEqual({ status: "scheduled", interval: 60, reason: "check status" });
            const cancelRaw = await h.call("cron", { action: "cancel" });
            expect(JSON.parse(cancelRaw)).toEqual({ status: "cancelled" });
            expect(h.state.queuedActions).toEqual([
                { type: "cron", action: "set", intervalSeconds: 60, reason: "check status" },
                { type: "cron", action: "cancel" },
            ]);
        });
    });

    describe("set_session_model (8 handler-level refusal sites / 9 messages)", () => {
        it.each([
            ["empty model string", { model: "" }, "model must not be empty."],
            ["whitespace model string", { model: "   ", title: "Valid" }, "model must not be empty."],
            ["neither model nor title", {}, "at least one of model or title is required."],
            ["non-string title", { title: 42 }, "title must be nonempty text, or exactly an empty string to unlock."],
            ["whitespace-only title", { title: "   " }, "title must be nonempty text, or exactly an empty string to unlock."],
            ["reasoning_effort without model", { title: "Valid", reasoning_effort: "high" }, "reasoning_effort requires model."],
            ["context_tier without model", { title: "Valid", context_tier: "long_context" }, "context_tier requires model."],
            ["invalid context_tier", { model: "fixture:m1", context_tier: "huge" }, "context_tier must be one of default, long_context."],
            ["invalid reasoning_effort", { model: "fixture:m1", reasoning_effort: "turbo" }, "reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max."],
        ])("returns failureToolResult for %s", async (_label, args, message) => {
            const setSessionModel = vi.fn();
            const h = makeToolHarness({ controlToolBridge: { setSessionModel } });
            expectFailureResult(await h.call("set_session_model", args), message);
            expect(setSessionModel).not.toHaveBeenCalled();
            expect(h.state.pendingActions).toEqual([]);
        });

        it("returns failureToolResult when controlBridge is unavailable (model vs title-only)", async () => {
            const h = makeToolHarness();
            expectFailureResult(
                await h.call("set_session_model", { model: "fixture:m1" }),
                "set_session_model is unavailable in this session.",
            );
            expectFailureResult(
                await h.call("set_session_model", { title: "Renamed" }),
                "session title changes are unavailable in this session.",
            );
            expect(h.state.pendingActions).toEqual([]);
        });

        it("preserves title-only bridge pass-through and model-switch turn boundaries", async () => {
            const titleBridge = { setSessionModel: vi.fn(async () => "Error: title update failed.") };
            const hTitle = makeToolHarness({ controlToolBridge: titleBridge });
            expect(await hTitle.call("set_session_model", { title: "Renamed" })).toBe("Error: title update failed.");
            expect(hTitle.state.pendingActions).toEqual([]);

            const acceptedBridge = { setSessionModel: vi.fn(async () => "[SYSTEM: Model switch accepted.]") };
            const hAccepted = makeToolHarness({ controlToolBridge: acceptedBridge });
            const accepted = await hAccepted.call("set_session_model", { model: "fixture:m1" });
            expect(typeof accepted).toBe("string");
            expect(accepted).toContain("Model switch accepted.");
            expect(accepted).toContain("set_session_model acknowledged");
            expect(hAccepted.state.pendingActions).toHaveLength(1);

            const failedBridge = { setSessionModel: vi.fn(async () => "[SYSTEM: set_session_model failed: unknown model.]") };
            const hFailed = makeToolHarness({ controlToolBridge: failedBridge });
            const failed = await hFailed.call("set_session_model", { model: "fixture:missing" });
            expect(typeof failed).toBe("string");
            expect(failed).toContain("set_session_model failed: unknown model.");
            expect(failed).toContain("set_session_model acknowledged");
            expect(hFailed.state.pendingActions).toHaveLength(1);
            expect(detectFailedModelSwitch([
                { eventType: "tool.execution_complete", data: { toolName: "set_session_model", result: failed } },
            ])).toContain("set_session_model failed");
        });
    });

    describe("spawn_agent (12 handler-level refusal sites)", () => {
        it.each([
            [
                "deprecated tool_names combined with grant",
                { toolCompositionTurn: true },
                { task: "run", tool_names: ["read_facts"], grant: "none" },
                "deprecated tool_names cannot be combined with grant or tools.",
            ],
            [
                "deprecated tool_names combined with tools",
                { toolCompositionTurn: true },
                { task: "run", tool_names: ["read_facts"], tools: "none" },
                "deprecated tool_names cannot be combined with grant or tools.",
            ],
            [
                "invalid grant",
                { toolCompositionTurn: true },
                { task: "run", grant: "invalid-grant" },
                "grant must be all, none, or a list of distinct tool, package: or mcp: names.",
            ],
            [
                "invalid tools",
                { toolCompositionTurn: true },
                { task: "run", tools: [] },
                "tools must be none or a list of 1 to 64 distinct tool names.",
            ],
            [
                "grant without orchestration 1.0.84",
                { toolCompositionTurn: false },
                { task: "run", grant: "none" },
                "grant and tools require session orchestration 1.0.84.",
            ],
            [
                "workspace override inside a Workflow",
                { workflowInsideWorkflow: true, workspaceTools: true },
                { task: "run", workspace: "none" },
                "a session inside a Workflow cannot choose a different workspace. Omit workspace to inherit the Workflow's Start-time selection.",
            ],
            [
                "removed required_tool argument",
                {},
                { task: "run", required_tool: "catalog_search" },
                "required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task.",
            ],
            [
                "removed requiredTool argument",
                {},
                { task: "run", requiredTool: "catalog_search" },
                "required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task.",
            ],
            [
                "missing agent_name and task",
                {},
                {},
                "agent_name or task is required.",
            ],
            [
                "invalid reasoning_effort",
                {},
                { task: "run", reasoning_effort: "turbo" },
                "reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max.",
            ],
            [
                "invalid context_tier",
                {},
                { task: "run", context_tier: "huge" },
                "context_tier must be one of default, long_context.",
            ],
            [
                "non-boolean lock_title",
                {},
                { task: "run", lock_title: "yes" },
                "lock_title must be a boolean.",
            ],
            [
                "lock_title=true without title or agent_name",
                {},
                { task: "run", lock_title: true },
                "lock_title=true requires a title or a named agent with a default title.",
            ],
        ])("returns failureToolResult for %s", async (_label, config, args, message) => {
            const spawnAgent = vi.fn();
            const h = makeToolHarness({ config, controlToolBridge: { spawnAgent } });
            expectFailureResult(await h.call("spawn_agent", args), message);
            expect(spawnAgent).not.toHaveBeenCalled();
            expect(h.state.pendingActions).toEqual([]);
        });

        it("returns failureToolResult for invalid workspace text", async () => {
            const spawnAgent = vi.fn();
            const h = makeToolHarness({ config: { workspaceTools: true }, controlToolBridge: { spawnAgent } });
            const result = await h.call("spawn_agent", { task: "run", workspace: { root: "" } });
            expect(result).toMatchObject({
                resultType: "failure",
                toolTelemetry: {},
            });
            expect(result.error).toMatch(/^WORKSPACE_/);
            expect(result.textResultForLlm).toBe(`Tool failed: ${result.error}`);
            expect(spawnAgent).not.toHaveBeenCalled();
            expect(h.state.pendingActions).toEqual([]);
        });

        it("preserves inline bridge pass-through and fallback turn-boundary acknowledgement", async () => {
            const spawnAgent = vi.fn(async () => "spawned child-1");
            const hInline = makeToolHarness({ controlToolBridge: { spawnAgent } });
            expect(await hInline.call("spawn_agent", { task: "Investigate." })).toBe("spawned child-1");
            expect(spawnAgent).toHaveBeenCalledTimes(1);

            const hFallback = makeToolHarness();
            const ack = await hFallback.call("spawn_agent", { task: "Investigate." });
            expect(typeof ack).toBe("string");
            expect(ack).toContain("spawn_agent acknowledged");
            expect(hFallback.state.pendingActions).toEqual([expect.objectContaining({ type: "spawn_agent" })]);
        });
    });

    describe("deliberate turn-boundary guards stay unchanged", () => {
        it.each([
            ["show_artifact", { filename: "report.html" }],
            ["set_session_model", { title: "New" }],
            ["spawn_agent", { task: "Work" }],
        ])("%s returns blockedAfterTurnBoundary string after a terminal boundary", async (toolName, args) => {
            const h = makeToolHarness({ onEvent: vi.fn(), controlToolBridge: { setSessionModel: vi.fn(), spawnAgent: vi.fn() } });
            h.state.pendingActions.push({ type: "wait", seconds: 60, reason: "pause" });
            const result = await h.call(toolName, args);
            expect(typeof result).toBe("string");
            expect(result).toContain(`${toolName} was not executed`);
        });
    });

    describe("real Copilot SDK failure events and turn telemetry", () => {
        it("emits success:false and counts toolErrors in runTurn for all four tools", { timeout: 30_000 }, async () => {
            const home = mkdtempSync(join(tmpdir(), "ps-refusals-"));
            let step = 0;
            const server = await createNativeCopilotProvider(() => {
                step += 1;
                if (step === 1) {
                    return {
                        tools: [
                            { name: "show_artifact", args: { filename: "   " } },
                            { name: "cron", args: { seconds: 5, reason: "too fast" } },
                            { name: "set_session_model", args: { model: "" } },
                            { name: "spawn_agent", args: { task: "child", lock_title: true } },
                        ],
                    };
                }
                return { content: "All four tool calls were refused." };
            });

            const registry = new ModelProviderRegistry({
                providers: [{
                    id: "fixture",
                    type: "openai",
                    baseUrl: server.baseUrl,
                    apiKey: "local-scripted-provider",
                    models: ["gpt-5.6-sol"],
                }],
            });
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                nativeSubagents: "off",
                turnTimeoutMs: 15_000,
                workingDirectory: home,
            }, join(home, "sessions"));
            manager.setToolRegistry(new Map());
            manager.setFactStore({
                readFacts: async () => ({ facts: [], count: 0 }),
                storeFact: async () => ({}),
                deleteFact: async () => ({}),
            });

            try {
                const sessionId = "real-sdk-refusal-session";
                const managed = await manager.getOrCreate(sessionId, { model: "fixture:gpt-5.6-sol" }, { turnIndex: 0 });
                const completeTurnWriteback = vi.fn(async () => false);
                const harness = makeRunTurnHarness({
                    turn: (opts) => managed.runTurn("Exercise all four refused control tools.", opts),
                    catalogExtras: { completeTurnWriteback },
                });
                const turnResult = await harness.runTurn(sessionId);
                expect(turnResult.type).toBe("completed");

                const completions = harness.recordedEvents.filter((event) => event.eventType === "tool.execution_complete");
                expect(completions).toHaveLength(4);
                const expectedErrors = {
                    show_artifact: "show_artifact requires a filename.",
                    cron: "cron interval must be at least 15 seconds.",
                    set_session_model: "model must not be empty.",
                    spawn_agent: "lock_title=true requires a title or a named agent with a default title.",
                };
                const seenTools = new Set();
                for (const event of completions) {
                    const name = event.data?.toolName;
                    expect(expectedErrors).toHaveProperty(name);
                    seenTools.add(name);
                    expect(event.data?.success).toBe(false);
                    expect(event.data?.error?.message).toBe(expectedErrors[name]);
                    expect(isFailureToolCompletion(event.data)).toBe(true);
                }
                expect(seenTools).toEqual(new Set(Object.keys(expectedErrors)));

                expect(completeTurnWriteback).toHaveBeenCalledWith(expect.objectContaining({
                    toolCalls: 4,
                    toolErrors: 4,
                }));
            } finally {
                await manager.shutdown();
                await server.close();
                rmSync(home, { recursive: true, force: true });
            }
        });
    });
});
