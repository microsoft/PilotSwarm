import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
    createCopilotClient,
    sendCopilotPrompt,
    stopCopilotClient,
    textOnlyCopilotSessionOptions,
} from "../../src/copilot-client.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { SummaryTitleSchema } from "../../src/session-proxy.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import {
    activeCopilotSdkVersion,
    copilotSessionOptionsForTest,
    expectedCopilotRuntimeStatus,
} from "../helpers/copilot-sdk-test-options.mjs";
import { declareToolRows } from "../helpers/tool-rows-src.js";

// IDENT-MANIFEST: a tool or MCP method without an identity row is offered to nobody. Declare the rows a deployment declares.
declareToolRows("smoke_echo");

const MODEL = "gpt-5.6-terra";

function stubFactStore() {
    return {
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

function createManager(home, providerBaseUrl) {
    const registry = new ModelProviderRegistry({
        providers: [{
            id: "synthetic",
            type: "openai",
            wireApi: "completions",
            baseUrl: providerBaseUrl,
            apiKey: "synthetic-key",
            models: [{ name: MODEL }],
        }],
    });
    const manager = new SessionManager(undefined, null, {
        frameworkBasePrompt: "Smoke test assistant.",
        nativeSubagents: "sync",
        modelProviders: registry,
    }, join(home, "session-state"));
    manager.setFactStore(stubFactStore());
    return manager;
}

describe(`Copilot SDK smoke (${activeCopilotSdkVersion()})`, () => {
    it("verifies active SDK runtime status matches configured version", { timeout: 30_000 }, async () => {
        const sdkVersion = activeCopilotSdkVersion();
        const home = mkdtempSync(join(tmpdir(), "ps-sdk-smoke-status-"));
        const client = createCopilotClient({
            useLoggedInUser: false,
            env: { ...process.env, COPILOT_HOME: home },
            logLevel: "error",
        });
        try {
            await client.start();
            const status = await client.getStatus();
            expect(status).toMatchObject(expectedCopilotRuntimeStatus(sdkVersion));
        } finally {
            await stopCopilotClient(client);
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("runs custom tool, bash, native swarm-explore, warm follow-up, cold resume, and title summary", { timeout: 90_000 }, async () => {
        const sdkVersion = activeCopilotSdkVersion();
        const home = mkdtempSync(join(tmpdir(), "ps-sdk-smoke-e2e-"));
        const workdir = join(home, "work");
        const provider = await createNativeCopilotProvider((body) => {
            const messages = body.messages ?? [];
            const last = messages.at(-1);
            const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
            const allText = JSON.stringify(messages);

            // Title summary one-shot
            if (allText.includes("Generate a short 3-5 word title")) {
                if (body.response_format) {
                    return { content: JSON.stringify({ title: "Smoke Test Verification" }) };
                }
                return { content: "Smoke Test Verification" };
            }

            // Native swarm-explore child request (only its user prompt is SUBAGENT_PING)
            if (last?.role === "user" && lastText.includes("SUBAGENT_PING")) {
                return { content: "EXPLORE_RESULT_OK" };
            }

            // Turn 1: call custom tool -> bash -> task(swarm-explore) -> final answer
            if (last?.role === "user" && lastText.includes("RUN_TURN_1")) {
                return { tools: [{ name: "smoke_echo", args: { value: "ALPHA-42" } }] };
            }
            if (last?.role === "tool" && lastText.includes("ECHO:ALPHA-42")) {
                return { tools: [{ name: "bash", args: { command: "echo BASH_MARKER_99", description: "Smoke bash check" } }] };
            }
            if (last?.role === "tool" && lastText.includes("BASH_MARKER_99")) {
                return {
                    tools: [{
                        name: "task",
                        args: {
                            agent_type: "swarm-explore",
                            name: "smoke-explore",
                            description: "Smoke explore task",
                            prompt: "SUBAGENT_PING",
                            mode: "sync",
                        },
                    }],
                };
            }
            if (last?.role === "tool" && lastText.includes("EXPLORE_RESULT_OK")) {
                return { content: "TURN_1_COMPLETE" };
            }

            // Turn 2 (warm follow-up)
            if (last?.role === "user" && lastText.includes("RUN_TURN_2_WARM")) {
                const sawTurn1 = allText.includes("ECHO:ALPHA-42") && allText.includes("BASH_MARKER_99");
                return { content: sawTurn1 ? "TURN_2_WARM_OK" : "TURN_2_MISSING_HISTORY" };
            }

            // Turn 3 (cold resume after SessionManager restart)
            if (last?.role === "user" && lastText.includes("RUN_TURN_3_COLD")) {
                const sawPrior = allText.includes("TURN_1_COMPLETE") && allText.includes("TURN_2_WARM_OK");
                return { content: sawPrior ? "TURN_3_COLD_OK" : "TURN_3_MISSING_HISTORY" };
            }

            return { content: "FALLBACK_OK" };
        });

        const sessionId = randomUUID();
        const echoCalls = [];
        const smokeEchoTool = {
            name: "smoke_echo",
            description: "Echo a marker for smoke tests.",
            parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
            handler: async (args) => {
                echoCalls.push(args.value);
                return `ECHO:${args.value}`;
            },
        };

        const manager1 = createManager(home, provider.baseUrl);
        let manager2;
        let titleClient;
        try {
            manager1.setConfig(sessionId, { tools: [smokeEchoTool] });
            const session1 = await manager1.getOrCreate(sessionId, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
            }, { turnIndex: 0 });

            const events1 = [];
            const res1 = await session1.runTurn("RUN_TURN_1", { onEvent: e => events1.push(e) });
            expect(res1.type).toBe("completed");
            expect(res1.content).toContain("TURN_1_COMPLETE");
            expect(echoCalls).toEqual(["ALPHA-42"]);
            expect(events1.some(e => e.eventType === "subagent.started")).toBe(true);
            const subStart = events1.find(e => e.eventType === "subagent.started");
            if (subStart?.data?.model) {
                expect(subStart.data.model).toBe(MODEL);
            }

            // Warm follow-up turn
            const warmSession = await manager1.getOrCreate(sessionId, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
                tools: [smokeEchoTool],
            }, { turnIndex: 1 });
            expect(warmSession).toBe(session1);
            const res2 = await warmSession.runTurn("RUN_TURN_2_WARM");
            expect(res2.type).toBe("completed");
            expect(res2.content).toContain("TURN_2_WARM_OK");

            // Cold restart on a fresh SessionManager instance
            await manager1.shutdown();
            manager2 = createManager(home, provider.baseUrl);
            manager2.setConfig(sessionId, { tools: [smokeEchoTool] });
            const resumed = await manager2.getOrCreate(sessionId, {
                model: `synthetic:${MODEL}`,
                workingDirectory: home,
            }, { turnIndex: 2 });
            const res3 = await resumed.runTurn("RUN_TURN_3_COLD");
            expect(res3.type).toBe("completed");
            expect(res3.content).toContain("TURN_3_COLD_OK");

            // One-shot title summary on active SDK
            const defaultProvider = { type: "openai", wireApi: "completions", baseUrl: provider.baseUrl, apiKey: "synthetic-key" };
            titleClient = createCopilotClient({
                useLoggedInUser: false,
                env: { ...process.env, COPILOT_HOME: join(home, "title-home") },
                logLevel: "error",
            }, defaultProvider);
            await titleClient.start();
            const titleSession = await titleClient.createSession(copilotSessionOptionsForTest({
                model: MODEL,
                providerId: "synthetic",
                provider: defaultProvider,
                ...textOnlyCopilotSessionOptions(sdkVersion),
            }, sdkVersion));
            let title;
            if (sdkVersion === "v2" && typeof titleSession.sendAndWait === "function") {
                const structured = await titleSession.sendAndWait(
                    { prompt: "Generate a short 3-5 word title for smoke test." },
                    SummaryTitleSchema,
                    20_000,
                );
                title = structured.title;
            } else {
                title = await sendCopilotPrompt(titleSession, "Generate a short 3-5 word title for smoke test.", 20_000);
            }
            expect(title).toBe("Smoke Test Verification");
        } finally {
            if (titleClient) await stopCopilotClient(titleClient);
            await manager1.shutdown().catch(() => {});
            if (manager2) await manager2.shutdown().catch(() => {});
            await provider.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
});
