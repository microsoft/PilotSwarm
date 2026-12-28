/**
 * Issues #467 & #625: real Copilot CLI + scripted local model (no real provider).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
const REMINDER_DELAY_MS = 15 * 60_000;
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { until, awaitOutcome } from "../helpers/turn-control-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const actor = { kind: "user", provider: "test", subject: "owner" };

/** Scales ONLY the 15-minute reminder timer inside a real-CLI test without adding any SDK knob. */
async function withScaledReminderDelay(scaledMs, fn) {
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (cb, delay, ...args) => origSetTimeout(
        cb,
        delay === REMINDER_DELAY_MS ? scaledMs : delay,
        ...args,
    );
    try {
        return await fn();
    } finally {
        globalThis.setTimeout = origSetTimeout;
    }
}

async function withDirectCliSession({ respond, turnTimeoutMs = 90_000, turnInactivityTimeoutMs = 300_000, nativeSubagents = "off" }, fn) {
    const home = mkdtempSync(join(tmpdir(), "ps-bg-cli-"));
    const server = await startScriptedModel({ respond });
    const registry = new ModelProviderRegistry({
        providers: [{
            id: "scripted",
            type: "openai",
            baseUrl: server.baseUrl,
            apiKey: "scripted-key",
            models: ["scripted-model"],
        }],
    });
    const manager = new SessionManager(undefined, null, {
        modelProviders: registry,
        nativeSubagents,
        turnTimeoutMs,
        turnInactivityTimeoutMs,
        workingDirectory: home,
    }, join(home, "sessions"));
    manager.setToolRegistry(new Map());
    manager.setFactStore({
        readFacts: async () => ({ facts: [], count: 0 }),
        storeFact: async () => ({}),
        deleteFact: async () => ({}),
    });

    try {
        const managed = await manager.getOrCreate(`cli-${randomUUID().slice(0, 8)}`, { model: "scripted:scripted-model" }, { turnIndex: 0 });
        return await fn({ managed, manager, server, home });
    } finally {
        await manager.shutdown();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

describe("issues #467 & #625: real Copilot CLI with scripted local model", () => {
    it("refuses wait_on_worker while an async attached shell runs, and completes cleanly when the shell ends", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 3 && echo ASYNC_DONE", description: "async job", mode: "async" } }] };
            if (step === 2) return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "wait for async job" } }] };
            if (step === 3) return { content: "Wait was refused; letting async job finish." };
            if (step === 4) return { tools: [{ name: "check_agents", args: {} }] };
            return { content: "ASYNC_FINAL_OK" };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            const events = [];
            const result = await managed.runTurn("Run async job", {
                onEvent: (e) => events.push(e),
                controlToolBridge: { checkAgents: async () => "children: none" },
            });
            const waitComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
            expect(waitComplete?.data?.success).toBe(false);
            expect(String(waitComplete?.data?.error?.message ?? "")).toContain("async job");
            expect(events.some((e) => e.eventType === "session.wait_started")).toBe(false);
            expect(events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "check_agents")?.data?.success).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("ASYNC_FINAL_OK");
        });
    });

    it("refuses wait_on_worker when a sync bash command exceeds initial_wait and moves to background", { timeout: 90_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 33 && echo INIT_WAIT_DONE", description: "slow build", initial_wait: 30 } }] };
            if (step === 2) return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "wait for slow build" } }] };
            if (step === 3) return { content: "Waiting for background completion notice." };
            return { content: "INITIAL_WAIT_FINAL_OK" };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            const events = [];
            const result = await managed.runTurn("Run slow build", { onEvent: (e) => events.push(e) });
            const waitComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
            expect(waitComplete?.data?.success).toBe(false);
            expect(String(waitComplete?.data?.error?.message ?? "")).toContain("slow build");
            expect(result.type).toBe("completed");
            expect(result.content).toBe("INITIAL_WAIT_FINAL_OK");
        });
    });

    it("refuses wait_on_worker when a live steer moves a running sync command to background", { timeout: 90_000 }, async () => {
        const env = await getEnv();
        let sawSteer = false;
        let calledWait = false;
        const respond = (_body, pos) => {
            if (pos.step === 0 && pos.turn === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 6 && echo STEER_BG_DONE", description: "steered shell", initial_wait: 30 } }] };
            }
            if (pos.lastUserText.includes("STEER_NOW") && !calledWait) {
                sawSteer = true;
                calledWait = true;
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "wait after steer" } }] };
            }
            if (calledWait && pos.toolResults.some((r) => r.includes("steered shell"))) {
                return { content: "Noted refusal after steer." };
            }
            return { content: "STEER_BG_FINAL_OK" };
        };

        await withScriptedModel(env, { respond }, async ({ client, qualifiedModel }) => {
            const catalog = await createCatalog(env);
            try {
                const session = await client.createSession({ model: qualifiedModel });
                await session.send("Run steered shell");
                await until(async () => {
                    const evs = await catalog.getSessionEvents(session.sessionId);
                    return evs.some((e) => e.eventType === "tool.execution_start" && e.data?.toolName === "bash");
                }, "bash tool started", 30_000);
                await new Promise((r) => setTimeout(r, 800));
                const added = await catalog.turnControlAdd(session.sessionId, "steer", "STEER_NOW", randomUUID(), actor);
                expect(added.refused).toBeUndefined();
                await awaitOutcome(catalog, session.sessionId, added.seq, "steer", 30_000);
                await until(async () => (await catalog.getSession(session.sessionId))?.state === "idle", "session returned to idle", 45_000);

                const evs = await catalog.getSessionEvents(session.sessionId);
                expect(sawSteer).toBe(true);
                const waitComplete = evs.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
                expect(waitComplete?.data?.success).toBe(false);
                expect(String(waitComplete?.data?.error?.message ?? "")).toContain("steered shell");
                expect(evs.some((e) => e.eventType === "session.wait_started")).toBe(false);
            } finally {
                await catalog.close();
            }
        });
    });

    it("refuses wait while attached + detached shells coexist (naming only attached), then accepts wait with detached server still running", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return {
                    tools: [
                        { name: "bash", args: { command: "sleep 20", description: "detached server", mode: "async", detach: true } },
                        { name: "bash", args: { command: "sleep 3 && echo SHORT_DONE", description: "short attached job", mode: "async" } },
                    ],
                };
            }
            if (step === 2) return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "too early" } }] };
            if (step === 3) return { content: "Refused while short attached job runs." };
            if (step === 4) return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "check server later" } }] };
            return { content: "Detached server still running; waiting 60s." };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            try {
                const events = [];
                const result = await managed.runTurn("Start detached server and attached job", { onEvent: (e) => events.push(e) });
                const waitCompletes = events.filter((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
                expect(waitCompletes).toHaveLength(2);
                // First wait refused while attached job ran (fails on base!), naming only attached job.
                expect(waitCompletes[0].data?.success).toBe(false);
                const errText = String(waitCompletes[0].data?.error?.message ?? "");
                expect(errText).toContain("short attached job");
                expect(errText).not.toContain("detached server");
                // Second wait accepted while detached server is genuinely still running in rpc.tasks.list()!
                expect(waitCompletes[1].data?.success).toBe(true);
                const liveAfter = (await managed.getCopilotSession().rpc.tasks.list()).tasks ?? [];
                expect(liveAfter.some((t) => t.type === "shell" && t.attachmentMode === "detached" && t.status === "running" && t.description === "detached server")).toBe(true);
                expect(result.type).toBe("wait");
                expect(result.seconds).toBe(60);
                expect(result.preserveWorkerAffinity).toBe(true);
            } finally {
                try { await managed.cancelBackgroundTasks({ rounds: 2 }); } catch {}
            }
        });
    });

    it("real finished native task leaves an idle entry: wait is refused while an attached shell runs, then accepted with the real idle native task present", { timeout: 90_000 }, async () => {
        const home = mkdtempSync(join(tmpdir(), "ps-bg-native-"));
        const policy = await createFeaturePolicy();
        let parentStep = 0;
        const parentRequest = (body) => body.tools?.some((t) => t.function?.name === "wait");
        const server = await createNativeCopilotProvider((body) => {
            if (!parentRequest(body)) {
                return { content: "NATIVE_EXPLORE_RESULT" };
            }
            parentStep += 1;
            if (parentStep === 1) {
                return {
                    tools: [{
                        name: "task",
                        args: {
                            name: "probe",
                            agent_type: "swarm-explore",
                            mode: "sync",
                            description: "real native probe",
                            prompt: "Return NATIVE_EXPLORE_RESULT",
                        },
                    }],
                };
            }
            if (parentStep === 2) {
                return { tools: [{ name: "bash", args: { command: "sleep 3 && echo ATT_DONE", description: "brief attached cmd", mode: "async" } }] };
            }
            if (parentStep === 3) {
                return { tools: [{ name: "wait", args: { seconds: 60, reason: "refused while attached runs" } }] };
            }
            if (parentStep === 4) {
                return { content: "Waiting for brief attached cmd to finish." };
            }
            if (parentStep === 5) {
                return { tools: [{ name: "wait", args: { seconds: 60, reason: "accepted with idle native task" } }] };
            }
            return { content: "Waiting cleanly after real native task." };
        });
        const registry = new ModelProviderRegistry({
            providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: ["gpt-5.6-terra"] }],
        });
        const manager = new SessionManager(undefined, null, {
            nativeSubagents: "sync",
            modelProviders: registry,
            turnTimeoutMs: 60_000,
            workingDirectory: home,
        }, join(home, "session-state"));
        manager.setFeatureFlagCache(policy.cache);
        manager.setToolRegistry(new Map());
        manager.setFactStore({
            readFacts: async () => ({ facts: [], count: 0 }),
            storeFact: async () => ({}),
            deleteFact: async () => ({}),
        });

        try {
            const managed = await manager.getOrCreate(`native-${randomUUID().slice(0, 8)}`, { model: "fixture:gpt-5.6-terra", workingDirectory: home }, { turnIndex: 0 });
            const observedTaskLists = [];
            const cs = managed.getCopilotSession();
            const origList = cs.rpc.tasks.list.bind(cs.rpc.tasks);
            cs.rpc.tasks.list = async () => {
                const res = await origList();
                observedTaskLists.push(res.tasks ?? []);
                return res;
            };
            const events = [];
            const result = await managed.runTurn("Run real native task then wait", { onEvent: (e) => events.push(e) });
            // Real Copilot CLI populates a real { type: "agent", status: "idle" } row during the turn (before settleNativeSubagents cleans it up at turn end).
            expect(observedTaskLists.some((list) => list.some((t) => t.type === "agent" && t.status === "idle"))).toBe(true);
            const waitCompletes = events.filter((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait");
            expect(waitCompletes).toHaveLength(2);
            expect(waitCompletes[0].data?.success).toBe(false);
            expect(String(waitCompletes[0].data?.error?.message ?? "")).toContain("brief attached cmd");
            expect(waitCompletes[1].data?.success).toBe(true);
            expect(result.type).toBe("wait");
            expect(result.seconds).toBe(60);
        } finally {
            await manager.shutdown();
            await policy.cache.stop();
            await server.close();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("keeps CMS row running after an accepted wait (probe timeout) so PilotSwarmManagementClient.stopSessionTurn stops the held-open turn", { timeout: 90_000 }, async () => {
        const env = await getEnv();
        let step = 0;
        let workerRef = null;
        let sessionIdRef = null;
        let hangWaitProbe = false;
        const respond = () => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 30", description: "held open shell", mode: "async" } }] };
            if (step === 2) {
                // Install the hanging probe synchronously before returning wait_on_worker so it cannot race the tool call.
                const managed = workerRef?.sessionManager.get(sessionIdRef);
                const cs = managed?.getCopilotSession();
                if (cs?.rpc?.tasks?.list) {
                    const origList = cs.rpc.tasks.list.bind(cs.rpc.tasks);
                    hangWaitProbe = true;
                    cs.rpc.tasks.list = () => (hangWaitProbe ? new Promise(() => {}) : origList());
                }
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "accepted via probe timeout" } }] };
            }
            return { content: "Holding open after accepted wait." };
        };

        await withScriptedModel(env, { respond }, async ({ client, worker, qualifiedModel }) => {
            workerRef = worker;
            const catalog = await createCatalog(env);
            const mgmt = new PilotSwarmManagementClient({
                store: env.store,
                duroxideSchema: env.duroxideSchema,
                cmsSchema: env.cmsSchema,
                factsSchema: env.factsSchema,
            });
            await mgmt.start();
            try {
                const session = await client.createSession({ model: qualifiedModel });
                sessionIdRef = session.sessionId;
                await session.send("Hold open after accepted wait");

                await until(async () => {
                    const evs = await catalog.getSessionEvents(session.sessionId);
                    return evs.some((e) => e.eventType === "session.wait_started")
                        && evs.some((e) => e.eventType === "assistant.message" && String(e.data?.content ?? "").includes("Holding open after accepted wait"));
                }, "wait_started emitted and step finished while shell holds turn open", 30_000);
                hangWaitProbe = false;

                // On origin/main, mid-turn updateSession already flipped state="waiting" and cleared active_turn_index=NULL!
                const rowBeforeStop = await catalog.getSession(session.sessionId);
                expect(rowBeforeStop?.state).toBe("running");

                const stopResult = await mgmt.stopSessionTurn(session.sessionId, { reason: "User pressed Stop", caller: actor });
                expect(stopResult.outcome).toBe("stopped");

                await until(async () => (await catalog.getSession(session.sessionId))?.state === "idle", "stopped turn settled to idle", 30_000);
            } finally {
                hangWaitProbe = false;
                await mgmt.stop();
                await catalog.close();
            }
        });
    });

    it("drops a stored wait in real CLI when the task probe timed out, and returns the final answer", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 9 && echo DROP_DONE", description: "probe timeout shell", mode: "async" } }] };
            if (step === 2) return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "stale wait" } }] };
            if (step === 3) return { content: "Wait acknowledged despite probe timeout." };
            if (step === 4) return { tools: [{ name: "check_agents", args: {} }] };
            return { content: "FINAL_AFTER_STALE_WAIT_DROP" };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            const cs = managed.getCopilotSession();
            const origList = cs.rpc.tasks.list.bind(cs.rpc.tasks);
            let hangProbe = true;
            cs.on("assistant.idle", () => { hangProbe = false; });
            cs.rpc.tasks.list = () => (hangProbe ? new Promise(() => {}) : origList());
            const logs = [];
            const events = [];
            const result = await managed.runTurn("Probe timeout then drop stale wait", {
                trace: (m) => logs.push(m),
                onEvent: (e) => events.push(e),
                controlToolBridge: { checkAgents: async () => "children: ok" },
            });
            expect(events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker")?.data?.success).toBe(true);
            expect(events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "check_agents")?.data?.success).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("FINAL_AFTER_STALE_WAIT_DROP");
            expect(logs.some((l) => /dropped stale/i.test(l))).toBe(true);
        });
    });

    it("turn without wait and forgotten command: sends one reminder, logs live checks, does not kill, ends at turnTimeoutMs naming command", { timeout: 60_000 }, async () => {
        let step = 0;
        const remindersSeen = [];
        const respond = (_body, pos) => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 60", description: "forgotten endless cmd", mode: "async" } }] };
            if (step === 2) return { content: "Finished my task (forgot the command)." };
            if (pos.lastUserText.includes("[SYSTEM: This turn is still open")) {
                remindersSeen.push(pos.lastUserText);
                return { content: "Leaving forgotten endless cmd running." };
            }
            return { content: "Still waiting." };
        };

        await withScaledReminderDelay(2_500, () => withDirectCliSession({ respond, turnInactivityTimeoutMs: 2_000, turnTimeoutMs: 9_000 }, async ({ managed }) => {
            const logs = [];
            const result = await managed.runTurn("Start forgotten command", { trace: (m) => logs.push(m) });
            expect(remindersSeen).toHaveLength(1);
            expect(remindersSeen[0]).toContain("forgotten endless cmd");
            expect(logs.some((l) => l.includes("forgotten endless cmd") && /live|holding/i.test(l))).toBe(true);
            expect(result.type).toBe("error");
            expect(result.message).toContain("taking too long");
            expect(logs.some((l) => /ended/i.test(l) && l.includes("forgotten endless cmd"))).toBe(true);
        }));
    });

    it("long command that ends by itself after the reminder finishes the turn normally in real CLI", { timeout: 60_000 }, async () => {
        let step = 0;
        let sawReminder = false;
        const respond = (_body, pos) => {
            step += 1;
            if (step === 1) return { tools: [{ name: "bash", args: { command: "sleep 5 && echo LONG_OK", description: "long natural build", mode: "async" } }] };
            if (step === 2) return { content: "Started long natural build." };
            if (pos.lastUserText.includes("[SYSTEM: This turn is still open")) {
                sawReminder = true;
                return { content: "Letting long natural build finish on its own." };
            }
            return { content: "LONG_BUILD_COMPLETED_NORMALLY" };
        };

        await withScaledReminderDelay(1_800, () => withDirectCliSession({ respond, turnInactivityTimeoutMs: 1_500, turnTimeoutMs: 30_000 }, async ({ managed }) => {
            const result = await managed.runTurn("Run long build");
            expect(sawReminder).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("LONG_BUILD_COMPLETED_NORMALLY");
        }));
    });
});
