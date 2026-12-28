/**
 * Issues #467 & #625: real Copilot CLI + scripted local model (no real provider).
 *
 * Verifies:
 * - wait refused for all three ways into an attached background shell:
 *   (1) mode: "async", (2) initial_wait exceeded, (3) moved to background by a steer
 * - wait accepted with a detached server (detach: true)
 * - wait accepted when a finished native task left an idle entry
 * - Stop works while the turn is held open (CMS row stays running)
 * - a stored wait (when task probe times out) is dropped on the next step after assistant.idle
 * - a turn without any wait call and with a command that does not end: one reminder, logs,
 *   no auto-kill, ends at turnTimeoutMs naming the command
 * - a long command that ends by itself after the reminder completes normally
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ManagedSession } from "../../src/managed-session.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { until, awaitOutcome } from "../helpers/turn-control-harness.mjs";

const getEnv = useSuiteEnv(import.meta.url);
const actor = { kind: "user", provider: "test", subject: "owner" };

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
        const respond = (_body, pos) => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 3 && echo ASYNC_DONE", description: "async job", mode: "async" } }] };
            }
            if (step === 2) {
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "wait for async job" } }] };
            }
            if (step === 3) {
                return { content: "Wait was refused; letting async job finish." };
            }
            if (step === 4) {
                return { tools: [{ name: "check_agents", args: {} }] };
            }
            return { content: "ASYNC_FINAL_OK" };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            const events = [];
            const result = await managed.runTurn("Run async job", {
                onEvent: (e) => events.push(e),
                controlToolBridge: { checkAgents: async () => "children: none" },
            });
            const waitComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
            expect(waitComplete).toBeTruthy();
            expect(waitComplete.data?.success).toBe(false);
            expect(String(waitComplete.data?.error?.message ?? waitComplete.data?.result?.content ?? "")).toContain("async job");
            expect(events.some((e) => e.eventType === "session.wait_started")).toBe(false);
            const checkComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "check_agents");
            expect(checkComplete?.data?.success).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("ASYNC_FINAL_OK");
        });
    });

    it("refuses wait_on_worker when a sync bash command exceeds initial_wait and moves to background", { timeout: 90_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 33 && echo INIT_WAIT_DONE", description: "slow build", initial_wait: 30 } }] };
            }
            if (step === 2) {
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "wait for slow build" } }] };
            }
            if (step === 3) {
                return { content: "Waiting for background completion notice." };
            }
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
                // Give bash a moment to be running synchronously, then steer the turn.
                await new Promise((r) => setTimeout(r, 800));
                const added = await catalog.turnControlAdd(session.sessionId, "steer", "STEER_NOW", randomUUID(), actor);
                expect(added.refused).toBeUndefined();
                expect(added.seq).toBeGreaterThan(0);
                await awaitOutcome(catalog, session.sessionId, added.seq, "steer", 30_000);

                await until(async () => {
                    const row = await catalog.getSession(session.sessionId);
                    return row?.state === "idle";
                }, "session returned to idle", 45_000);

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

    it("accepts wait_on_worker with a detached server (detach: true)", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 15", description: "detached server", mode: "async", detach: true } }] };
            }
            if (step === 2) {
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "check server later" } }] };
            }
            return { content: "Detached server started; waiting 60s." };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            try {
                const result = await managed.runTurn("Start detached server and wait");
                expect(result.type).toBe("wait");
                expect(result.seconds).toBe(60);
                expect(result.preserveWorkerAffinity).toBe(true);
            } finally {
                try { await managed.cancelBackgroundTasks({ rounds: 2 }); } catch {}
            }
        });
    });

    it("accepts wait when a finished native task left an idle entry in rpc.tasks.list()", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "wait", args: { seconds: 60, reason: "after idle native task" } }] };
            }
            return { content: "Waiting cleanly." };
        };

        await withDirectCliSession({ respond }, async ({ managed }) => {
            const cs = managed.getCopilotSession();
            const origList = cs.rpc.tasks.list.bind(cs.rpc.tasks);
            cs.rpc.tasks.list = async () => {
                const real = await origList();
                return {
                    tasks: [
                        ...(real.tasks ?? []),
                        { id: "native-done-1", type: "agent", status: "idle", description: "finished native task", startedAt: new Date().toISOString() },
                    ],
                };
            };
            const result = await managed.runTurn("Wait after idle native task");
            expect(result.type).toBe("wait");
            expect(result.seconds).toBe(60);
        });
    });

    it("allows Stop to reach a turn held open by an attached background shell even after a wait tool ran", { timeout: 90_000 }, async () => {
        const env = await getEnv();
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 30", description: "held open shell", mode: "async" } }] };
            }
            if (step === 2) {
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "pause" } }] };
            }
            return { content: "Holding open on background shell." };
        };

        await withScriptedModel(env, { respond }, async ({ client, qualifiedModel }) => {
            const catalog = await createCatalog(env);
            try {
                const session = await client.createSession({ model: qualifiedModel });
                await session.send("Hold open");
                await until(async () => {
                    const evs = await catalog.getSessionEvents(session.sessionId);
                    return evs.some((e) => e.eventType === "assistant.message" && String(e.data?.content ?? "").includes("Holding open"));
                }, "assistant finished step while shell holds turn open", 30_000);

                const rowBeforeStop = await catalog.getSession(session.sessionId);
                expect(rowBeforeStop?.state).toBe("running");

                const stopAdded = await catalog.turnControlAdd(session.sessionId, "stop", "User pressed Stop", randomUUID(), actor);
                expect(stopAdded.refused).toBeUndefined();
                expect(stopAdded.seq).toBeGreaterThan(0);
                const outcome = await awaitOutcome(catalog, session.sessionId, stopAdded.seq, "stop", 30_000);
                expect(outcome).toBe("stopped");

                await until(async () => {
                    const row = await catalog.getSession(session.sessionId);
                    return row?.state === "idle";
                }, "stopped turn settled to idle", 30_000);
            } finally {
                await catalog.close();
            }
        });
    });

    it("drops a stored wait in real CLI when the task probe timed out, and returns the final answer", { timeout: 60_000 }, async () => {
        let step = 0;
        const respond = () => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 9 && echo DROP_DONE", description: "probe timeout shell", mode: "async" } }] };
            }
            if (step === 2) {
                return { tools: [{ name: "wait_on_worker", args: { seconds: 60, reason: "stale wait" } }] };
            }
            if (step === 3) {
                return { content: "Wait acknowledged despite probe timeout." };
            }
            if (step === 4) {
                return { tools: [{ name: "check_agents", args: {} }] };
            }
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
            const checkComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "check_agents");
            expect(checkComplete?.data?.success).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("FINAL_AFTER_STALE_WAIT_DROP");
            const waitComplete = events.find((e) => e.eventType === "tool.execution_complete" && e.data?.toolName === "wait_on_worker");
            expect(waitComplete?.data?.success).toBe(true);
            expect(logs.some((l) => /dropped stale/i.test(l))).toBe(true);
        });
    });

    it("turn without wait and forgotten command: sends one reminder, logs live checks, does not kill, ends at turnTimeoutMs naming command", { timeout: 60_000 }, async () => {
        let step = 0;
        const remindersSeen = [];
        const respond = (_body, pos) => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 60", description: "forgotten endless cmd", mode: "async" } }] };
            }
            if (step === 2) {
                return { content: "Finished my task (forgot the command)." };
            }
            if (pos.lastUserText.includes("[SYSTEM: This turn is still open")) {
                remindersSeen.push(pos.lastUserText);
                return { content: "Leaving forgotten endless cmd running." };
            }
            return { content: "Still waiting." };
        };

        await withDirectCliSession({ respond, turnInactivityTimeoutMs: 2_000, turnTimeoutMs: 9_000 }, async ({ managed }) => {
            managed.backgroundTaskReminderMs = 2_500;
            const logs = [];
            const result = await managed.runTurn("Start forgotten command", { trace: (m) => logs.push(m) });
            expect(remindersSeen).toHaveLength(1);
            expect(remindersSeen[0]).toContain("forgotten endless cmd");
            expect(logs.some((l) => l.includes("forgotten endless cmd") && /live|holding/i.test(l))).toBe(true);
            expect(result.type).toBe("error");
            expect(result.message).toContain("taking too long");
            expect(logs.some((l) => /ended/i.test(l) && l.includes("forgotten endless cmd"))).toBe(true);
        });
    });

    it("long command that ends by itself after the reminder finishes the turn normally in real CLI", { timeout: 60_000 }, async () => {
        let step = 0;
        let sawReminder = false;
        const respond = (_body, pos) => {
            step += 1;
            if (step === 1) {
                return { tools: [{ name: "bash", args: { command: "sleep 5 && echo LONG_OK", description: "long natural build", mode: "async" } }] };
            }
            if (step === 2) {
                return { content: "Started long natural build." };
            }
            if (pos.lastUserText.includes("[SYSTEM: This turn is still open")) {
                sawReminder = true;
                return { content: "Letting long natural build finish on its own." };
            }
            return { content: "LONG_BUILD_COMPLETED_NORMALLY" };
        };

        await withDirectCliSession({ respond, turnInactivityTimeoutMs: 1_500, turnTimeoutMs: 30_000 }, async ({ managed }) => {
            managed.backgroundTaskReminderMs = 1_800;
            const result = await managed.runTurn("Run long build");
            expect(sawReminder).toBe(true);
            expect(result.type).toBe("completed");
            expect(result.content).toBe("LONG_BUILD_COMPLETED_NORMALLY");
        });
    });
});
