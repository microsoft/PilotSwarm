import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { managedSessionFence } from "../helpers/managed-session-fence.mjs";
import { createRuntime } from "../../src/orchestration/runtime.ts";
import { publishStatus, writeCommandResponse, writeLatestResponse } from "../../src/orchestration/lifecycle.ts";
import { armSignalWait, buildSignalStateView, receiveSignalMessage, takeReadySignal } from "../../src/orchestration/signals.ts";
import { durableSessionOrchestration_1_0_89 } from "../../src/orchestration_1_0_89/index.ts";
import { durableSessionOrchestration_1_0_90 } from "../../src/orchestration_1_0_90/index.ts";
import { durableSessionOrchestration_1_0_91 } from "../../src/orchestration/index.ts";
import { DURABLE_SESSION_ORCHESTRATION_NAME } from "../../src/orchestration-registry.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import { AGENT_HANDOFF_CAPABILITY, TURN_CONTROL_CAPABILITY, SIGNALS_CAPABILITY, WORKFLOW_REQUEST_CAPABILITY, TOOL_COMPOSITION_CAPABILITY } from "../../src/activity-routing.ts";
import { ManagedSession } from "../../src/managed-session.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { PilotSwarmClient } from "../../src/client.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { RESPONSE_LATEST_KEY, commandResponseKey } from "../../src/types.ts";

const { PostgresProvider, Runtime, Client, MAX_KV_VALUE_BYTES } = createRequire(import.meta.url)("duroxide");
const MAX_CUSTOM_STATUS_BYTES = 256 * 1024;
const BIG_300KB = "line\"\\\u0001😀\n".repeat(32_000); // ~384 KB UTF-8, >600 KB JSON-escaped

async function waitUntil(fn, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function runGen(gen) {
    let step = gen.next();
    while (!step.done) {
        const eff = step.value;
        if (eff && typeof eff === "object" && eff.effect === "utcNow") step = gen.next(1_750_000_000_000);
        else if (eff && typeof eff === "object" && eff.effect === "newGuid") step = gen.next(randomUUID());
        else if (eff && typeof eff === "object" && eff.effect === "activity") step = gen.next({ policy: null, allowedAgentNames: [] });
        else step = gen.next(undefined);
    }
    return step.value;
}

function makeBoundedFakeCtx() {
    const kv = new Map();
    const customStatuses = [];
    const ctx = {
        traceInfo() {}, traceWarn() {}, traceError() {},
        getValue: (k) => kv.get(k) ?? null,
        setValue: (k, v) => {
            const bytes = Buffer.byteLength(v, "utf8");
            if (bytes > MAX_KV_VALUE_BYTES) throw new Error(`KV value for key '${k}' (${bytes} bytes) exceeds limit (${MAX_KV_VALUE_BYTES} bytes)`);
            kv.set(k, v);
        },
        clearValue: (k) => kv.delete(k),
        setCustomStatus: (v) => {
            const bytes = Buffer.byteLength(v, "utf8");
            if (bytes > MAX_CUSTOM_STATUS_BYTES) throw new Error(`customStatus (${bytes} bytes) exceeds limit (${MAX_CUSTOM_STATUS_BYTES} bytes)`);
            customStatuses.push(v);
        },
        utcNow: () => ({ effect: "utcNow" }),
        newGuid: () => ({ effect: "newGuid" }),
        scheduleActivity: () => ({ effect: "activity" }),
    };
    return { ctx, kv, customStatuses };
}

describe("issue 629: two-layer KV and custom-status guards", () => {
    let env, provider, dClient, catalog, mgmt, psClient;
    let loadKnowledgeCalls = 0;

    function buildWorker(nodeId, turnFn, { unguardedV7 = false, includeLive = true } = {}) {
        const rt = new Runtime(provider, {
            workerTagFilter: { defaultAnd: [AGENT_HANDOFF_CAPABILITY, TURN_CONTROL_CAPABILITY, SIGNALS_CAPABILITY, WORKFLOW_REQUEST_CAPABILITY, TOOL_COMPOSITION_CAPABILITY] },
            workerNodeId: `${env.runId}-${nodeId}`,
            workerConcurrency: 4,
            orchestrationConcurrency: 4,
            dispatcherPollIntervalMs: 20,
            workerLockTimeoutMs: 2_000,
            sessionIdleTimeoutMs: 2_000,
            sessionLockTimeoutMs: 2_000,
            logLevel: "error",
        });
        rt.registerOrchestrationVersioned(DURABLE_SESSION_ORCHESTRATION_NAME, "1.0.89", durableSessionOrchestration_1_0_89);
        rt.registerOrchestrationVersioned(DURABLE_SESSION_ORCHESTRATION_NAME, "1.0.90", durableSessionOrchestration_1_0_90);
        if (includeLive) rt.registerOrchestrationVersioned(DURABLE_SESSION_ORCHESTRATION_NAME, "1.0.91", durableSessionOrchestration_1_0_91);
        rt.registerOrchestration("probe-kv-limit", function* (ctx, input) {
            ctx.setValue("probe.key", "x".repeat(input.bytes));
            return "ok";
        });
        rt.registerOrchestration("probe-custom-status", function* (ctx, input) {
            ctx.setCustomStatus("x".repeat(input.bytes));
            return "ok";
        });
        rt.registerOrchestration("stale-retry-then-fail", function* (ctx) {
            ctx.setCustomStatus(JSON.stringify({ status: "error", iteration: 1, error: "transient retry 1/3" }));
            ctx.setValue(RESPONSE_LATEST_KEY, JSON.stringify({ content: BIG_300KB }));
            return "unreachable";
        });
        rt.registerOrchestration("fail-with-huge-error", function* (_ctx) {
            throw new Error(`fatalboom:${"E".repeat(10_000)}`);
        });
        const session = { ...managedSessionFence(ManagedSession), abort: () => {}, runTurn: turnFn };
        const sessionManager = {
            withRunTurnLock: async (_sid, _op, fn) => await fn(),
            getOrCreate: async () => session,
            getModelSummary: () => undefined,
            refreshModelProviders: async () => {},
            normalizeModelRef: (m) => m,
            getModelProviders: () => new ModelProviderRegistry({ providers: [{ id: "fixture-type", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: ["gpt-4.1"] }] }),
            getWorkspaceProvider: () => null,
            getFeatureFlagCache: () => null,
            invalidateWarmSession: async () => {},
            resetSessionState: async () => {},
            getSessionStateDir: () => env.baseDir,
            getSessionPolicy: () => ({ policy: null, allowedAgents: [] }),
            getCapabilities: () => ({ tools: [], agents: [], skills: [] }),
            clearTurnCut: () => {},
            markTurnCut: () => {},
            isTurnCut: () => false,
            setLiveTurnState: () => {},
        };
        const targetRt = unguardedV7
            ? {
                registerActivity(name, handler) {
                    if (name === "runTurnV7" || name === "runTurnEpochV7") {
                        rt.registerActivity(name, async (_actCtx, input) => await turnFn(input.prompt, {}));
                        return;
                    }
                    rt.registerActivity(name, handler);
                },
            }
            : rt;
        registerActivities(targetRt, sessionManager, null, undefined, catalog, provider, env.store, env.cmsSchema, undefined, undefined, undefined, { workerNodeId: nodeId });
        rt.registerActivity("loadKnowledgeIndex", async () => { loadKnowledgeCalls++; return { skills: [], asks: [] }; });
        return rt;
    }

    async function startSession(version = "1.0.91", extra = {}) {
        const sid = randomUUID();
        const orchId = `session-${sid}`;
        await catalog.createSession(sid, { orchestrationId: orchId, state: "running" });
        await dClient.startOrchestrationVersioned(orchId, DURABLE_SESSION_ORCHESTRATION_NAME, {
            sessionId: sid, config: {}, sourceOrchestrationVersion: version, blobEnabled: false, idleTimeout: -1, inputGracePeriod: -1, ...extra,
        }, version);
        return { sid, orchId };
    }

    async function waitResp(orchId, minVersion, expectedType) {
        const parsed = await waitUntil(async () => {
            const st = await dClient.getStatus(orchId);
            if (st.status === "Failed") throw new Error(`Orchestration failed: ${st.error ?? st.output ?? "unknown"}`);
            const raw = await dClient.getValue(orchId, RESPONSE_LATEST_KEY);
            if (!raw) return null;
            expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
            const p = JSON.parse(raw);
            return p.version >= minVersion ? p : null;
        }, 20_000);
        if (expectedType) expect(parsed.type).toBe(expectedType);
        expect((await dClient.getStatus(orchId)).status).toBe("Running");
        return parsed;
    }

    beforeAll(async () => {
        env = createTestEnv("oversized_orch_pg");
        provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
        dClient = new Client(provider);
        catalog = await createCatalog(env);
        await catalog.providers.createProvider({ name: "fixture-prov", typeId: "fixture-type", class: "shared", secretRef: { apiKey: "k" } }, null, true);
        await catalog.providers.setClusterDefault({ provider: "fixture-prov", model: "fixture-prov:gpt-4.1", reasoning: null, context: null }, true);
        mgmt = new PilotSwarmManagementClient({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema });
        psClient = new PilotSwarmClient({ store: env.store, cmsSchema: env.cmsSchema, duroxideSchema: env.duroxideSchema });
        await mgmt.start();
        await psClient.start();
    }, 30_000);

    afterAll(async () => {
        await psClient?.stop().catch(() => {});
        await mgmt?.stop().catch(() => {});
        await catalog?.close?.();
        await env?.cleanup();
    });

    it("live duroxide enforces 65,536-byte KV and 262,144-byte customStatus limits", { timeout: 30_000 }, async () => {
        const w = buildWorker("limits", async () => ({ type: "completed", content: "ok", events: [] }));
        try {
            await w.start();
            const okKv = `kv-ok-${randomUUID()}`;
            await dClient.startOrchestration(okKv, "probe-kv-limit", { bytes: MAX_KV_VALUE_BYTES });
            expect((await dClient.waitForOrchestration(okKv, 15_000)).status).toBe("Completed");
            const badKv = `kv-bad-${randomUUID()}`;
            await dClient.startOrchestration(badKv, "probe-kv-limit", { bytes: MAX_KV_VALUE_BYTES + 1 });
            const badKvRes = await dClient.waitForOrchestration(badKv, 15_000);
            expect(badKvRes.status).toBe("Failed");
            expect(String(badKvRes.error ?? badKvRes.output ?? "")).toMatch(/65536|exceeds limit/i);

            const okCs = `cs-ok-${randomUUID()}`;
            await dClient.startOrchestration(okCs, "probe-custom-status", { bytes: MAX_CUSTOM_STATUS_BYTES });
            expect((await dClient.waitForOrchestration(okCs, 15_000)).status).toBe("Completed");
            const badCs = `cs-bad-${randomUUID()}`;
            await dClient.startOrchestration(badCs, "probe-custom-status", { bytes: MAX_CUSTOM_STATUS_BYTES + 1 });
            const badCsRes = await dClient.waitForOrchestration(badCs, 15_000);
            expect(badCsRes.status).toBe("Failed");
            expect(String(badCsRes.error ?? badCsRes.output ?? "")).toMatch(/262144|custom status/i);
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("completed: 300 KB escaped UTF-8 reply stays Running on real PG16 1.0.91", { timeout: 30_000 }, async () => {
        const w = buildWorker("completed", async () => ({ type: "completed", content: BIG_300KB, events: [] }));
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "go" });
            const r = await waitResp(orchId, 1, "completed");
            expect(r.content).toMatch(/transcript/i);
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("wait: 300 KB content and 300 KB wait reason stay Running on real PG16 1.0.91", { timeout: 30_000 }, async () => {
        const w = buildWorker("wait", async () => ({ type: "wait", seconds: 3600, reason: BIG_300KB, content: BIG_300KB, events: [] }));
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "go" });
            const r = await waitResp(orchId, 1, "wait");
            expect(r.content).toMatch(/transcript/i);
            expect(r.waitReason).toMatch(/Truncated:/);
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("signal_wait: 300 KB content and 300 KB reason stay Running on real PG16 1.0.91", { timeout: 30_000 }, async () => {
        const w = buildWorker("signal-wait", async () => ({ type: "signal_wait", mode: "signal", action: "wait", names: ["go"], reason: BIG_300KB, content: BIG_300KB, events: [] }));
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "go" });
            const r = await waitResp(orchId, 1, "wait");
            expect(r.content).toMatch(/transcript/i);
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("input_required question: 300 KB question with ['A','B'] is answered with 'A' through the real queue on PG16 1.0.91", { timeout: 30_000 }, async () => {
        const seenPrompts = [];
        let idx = 0;
        const w = buildWorker("input-req-q", async (prompt) => {
            seenPrompts.push(prompt);
            return idx++ === 0
                ? { type: "input_required", question: BIG_300KB, choices: ["A", "B"], allowFreeform: false, events: [] }
                : { type: "completed", content: "answered-A", events: [] };
        });
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "ask-big-q" });
            const r1 = await waitResp(orchId, 1, "input_required");
            expect(r1.question).toMatch(/Truncated:/);
            expect(r1.choices).toEqual(["A", "B"]);
            expect(r1.allowFreeform).toBe(false);
            await dClient.enqueueEvent(orchId, "messages", { answer: "A", expectedQuestion: { question: r1.question, iteration: r1.iteration } });
            const r2 = await waitResp(orchId, 2, "completed");
            expect(r2.content).toBe("answered-A");
            expect(seenPrompts.at(-1)).toContain("A");
            expect(JSON.parse((await dClient.getStatus(orchId)).customStatus ?? "{}").pendingQuestion).toBeUndefined();
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("input_required choices: short question with >65,536 bytes of choices keeps exact prefix, opens allowFreeform, and records left-out count on PG16 1.0.91", { timeout: 30_000 }, async () => {
        const oversizedChoices = Array.from({ length: 10 }, (_, i) => `choice-${i}-${"c".repeat(7_000)}`);
        expect(Buffer.byteLength(JSON.stringify(oversizedChoices), "utf8")).toBeGreaterThan(MAX_KV_VALUE_BYTES);
        let idx = 0;
        const w = buildWorker("input-req-c", async () => (
            idx++ === 0
                ? { type: "input_required", question: "Pick one", choices: oversizedChoices, allowFreeform: false, events: [] }
                : { type: "completed", content: "answered-oversized", events: [] }
        ));
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "ask-big-c" });
            const r1 = await waitResp(orchId, 1, "input_required");
            expect(r1.allowFreeform).toBe(true);
            expect(r1.choices).toEqual(oversizedChoices.slice(0, 3));
            expect(r1.question).toBe("Pick one (7 of 10 choices left out: too long)");
            await dClient.enqueueEvent(orchId, "messages", { answer: r1.choices[0], expectedQuestion: { question: r1.question, iteration: r1.iteration } });
            expect((await waitResp(orchId, 2, "completed")).content).toBe("answered-oversized");
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("error: 300 KB error turn stays Running on real PG16 1.0.91 and records exactly one field-only cut event", { timeout: 30_000 }, async () => {
        let n = 0;
        const w = buildWorker("error-turn", async () => (
            n++ === 0 ? { type: "error", message: BIG_300KB, retryable: false, events: [] } : { type: "completed", content: "alive", events: [] }
        ));
        try {
            await w.start();
            const { sid, orchId } = await startSession("1.0.91");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "err" });
            const r1 = await waitResp(orchId, 1, "error");
            expect(r1.content).toMatch(/Truncated:/);
            const evs = (await catalog.getSessionEvents(sid)).filter((e) => e.eventType === "session.oversized_reply");
            expect(evs).toHaveLength(1);
            expect(evs[0].data).toEqual({ field: "message", sizeBytes: Buffer.byteLength(JSON.stringify(BIG_300KB), "utf8"), limitBytes: 12_288, action: "cut" });
            expect("model" in evs[0].data).toBe(false);
            await dClient.enqueueEvent(orchId, "messages", { prompt: "after" });
            expect((await waitResp(orchId, 2, "completed")).content).toBe("alive");
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("error classifiers: long errors ending in ' 401 Unauthorized' and 'Connection is closed' keep their classification on frozen 1.0.89 and 1.0.90 and current 1.0.91", { timeout: 70_000 }, async () => {
        for (const version of ["1.0.89", "1.0.90", "1.0.91"]) {
            let authCalls = 0, connCalls = 0;
            const w = buildWorker(`err-cls-${version}`, async (prompt) => {
                if (prompt === "auth-err") { authCalls++; return { type: "error", message: `HEAD:${"d".repeat(15_000)} 401 Unauthorized`, retryable: true, events: [] }; }
                if (prompt === "half-status") return { type: "error", message: `${"d".repeat(13_000)}9401 ${"p".repeat(1_018)}`, retryable: true, events: [] };
                connCalls++;
                return { type: "error", message: `HEAD:${"d".repeat(15_000)} Connection is closed`, retryable: true, events: [] };
            }, { includeLive: version === "1.0.91" });
            const cancelIds = [];
            try {
                await w.start();
                const sAuth = await startSession(version);
                cancelIds.push(sAuth.orchId);
                await dClient.enqueueEvent(sAuth.orchId, "messages", { prompt: "auth-err" });
                const rAuth = await waitResp(sAuth.orchId, 1, "error");
                expect(authCalls).toBe(1);
                expect(rAuth.content).toContain("401 Unauthorized");
                expect(rAuth.content).not.toContain("Failed after 3 attempts:");

                const sConn = await startSession(version);
                cancelIds.push(sConn.orchId);
                await dClient.enqueueEvent(sConn.orchId, "messages", { prompt: "conn-err" });
                const csConn = await waitUntil(async () => {
                    const st = await dClient.getStatus(sConn.orchId);
                    if (st.status === "Failed") throw new Error(`Orchestration failed: ${st.error ?? st.output}`);
                    try { const cs = JSON.parse(st.customStatus ?? "{}"); return cs.status === "error" ? cs : null; } catch { return null; }
                }, 15_000);
                expect(connCalls).toBeGreaterThanOrEqual(1);
                expect(csConn.recoverableTransportLoss).toBe(true);
                expect(csConn.error).toContain("Connection is closed");

                // "9401" cut to "401" is no authentication failure: the turn takes the normal retry and writes no final answer.
                const sHalf = await startSession(version);
                cancelIds.push(sHalf.orchId);
                await dClient.enqueueEvent(sHalf.orchId, "messages", { prompt: "half-status" });
                const csHalf = await waitUntil(async () => {
                    try { const cs = JSON.parse((await dClient.getStatus(sHalf.orchId)).customStatus ?? "{}"); return cs.status === "error" ? cs : null; } catch { return null; }
                }, 15_000);
                expect(csHalf.error).toMatch(/retry/i);
                expect(csHalf.error).not.toContain("rejected the authentication token");
                expect(await dClient.getValue(sHalf.orchId, RESPONSE_LATEST_KEY)).toBeNull();
            } finally {
                for (const id of cancelIds) await dClient.cancelInstance(id, "test cleanup").catch(() => {});
                await w.shutdown(3_000).catch(() => {});
            }
        }
    });

    it("command response: ~80 KB unknown-command echo stays Running with explicit bounded error on real PG16 1.0.91", { timeout: 30_000 }, async () => {
        const w = buildWorker("cmd-resp", async () => ({ type: "completed", content: "ok", events: [] }));
        try {
            await w.start();
            const { orchId } = await startSession("1.0.91");
            const cmdId = `cmd-${randomUUID().slice(0, 8)}`;
            const oversizedCmd = "x".repeat(40_000);
            await dClient.enqueueEvent(orchId, "messages", { type: "cmd", id: cmdId, cmd: oversizedCmd });
            const raw = await dClient.waitForValue(orchId, commandResponseKey(cmdId), 15_000);
            expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
            const parsed = JSON.parse(raw);
            expect(parsed.id).toBe(cmdId);
            expect(parsed.cmd).toBe(oversizedCmd);
            expect(parsed.error).toMatch(/exceeded KV size limit/i);
            expect((await dClient.getStatus(orchId)).status).toBe("Running");
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it("signal index overflow (no wait armed): evicts oldest above 65,536 bytes, clears evicted slots, preserves FIFO order, nextSeq, and drop events", () => {
        const { ctx, kv } = makeBoundedFakeCtx();
        const recordedEvents = [];
        const runtime = runGen(createRuntime(ctx, { sessionId: "sig-idx-overflow", config: {} }, { currentVersion: "1.0.91", latestVersion: "1.0.91" }));
        runtime.manager = {
            recordSessionEvent: (_sid, evs) => { recordedEvents.push(...evs); return { effect: "event" }; },
            updateCmsState: () => ({ effect: "cms" }),
        };
        const send = (i) => runGen(receiveSignalMessage(runtime, { version: 1, signalId: `sig-${i}`, name: "deploy_done", source: { kind: "api" }, payloadRef: "\u0001".repeat(494), data: { n: i }, wake: false }));
        const readIndex = () => JSON.parse(kv.get("signalbuf.index"));
        const size = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
        const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, k) => `sig-${from + k}`);

        for (let i = 0; i < 20; i++) send(i);
        const before = readIndex();
        expect(before.items.map((x) => x.signalId)).toEqual(ids(0, 19));
        send(20);
        const after = readIndex();
        // Before the removal only the index is over the limit; the view still fits.
        const unbounded = { ...before, nextSeq: after.nextSeq, items: [...before.items, after.items.at(-1)] };
        expect(size(unbounded)).toBe(65_546);
        expect(size(buildSignalStateView(runtime, unbounded))).toBe(65_466);
        expect(after.items.map((x) => x.signalId)).toEqual(ids(1, 20));

        for (let i = 21; i < 25; i++) send(i);
        const idx = readIndex();
        expect(size(idx)).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
        const storedView = JSON.parse(kv.get("signals.state.v1"));
        expect(size(storedView)).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
        expect(storedView.bufferedCount).toBe(20);
        expect(storedView.buffered.map((x) => x.signalId)).toEqual(ids(5, 24));
        expect(idx.nextSeq).toBe(26);
        expect(idx.items.map((x) => x.signalId)).toEqual(ids(5, 24));
        expect(idx.items.map((x) => x.seq)).toEqual(Array.from({ length: 20 }, (_, k) => k + 6));
        for (let seq = 1; seq <= 25; seq++) expect(kv.has(`signalbuf.${seq}`)).toBe(seq > 5);
        const dropped = recordedEvents.filter((e) => e.eventType === "session.signal_dropped");
        expect(dropped.map((e) => e.data.signalId)).toEqual(ids(0, 4));
        runGen(armSignalWait(runtime, { mode: "signal", names: ["deploy_done"], reason: "ready" }));
        expect(runGen(takeReadySignal(runtime))?.signal?.signalId).toBe("sig-5");
    });

    it("signal view-only overflow: 32 valid entries <= 65,536 survive untouched and arming an oversized wait shortens buffered[] only", () => {
        const { ctx, kv } = makeBoundedFakeCtx();
        const runtime = runGen(createRuntime(ctx, { sessionId: "sig-view-overflow", config: {} }, { currentVersion: "1.0.91", latestVersion: "1.0.91" }));
        const ref938 = "\"".repeat(938);
        for (let i = 0; i < 32; i++) {
            runGen(receiveSignalMessage(runtime, { version: 1, signalId: `s-${i}`, name: "s", source: { kind: "api" }, payloadRef: ref938, data: { n: i }, wake: false }));
        }
        const idx938 = JSON.parse(kv.get("signalbuf.index"));
        expect(Buffer.byteLength(kv.get("signalbuf.index"), "utf8")).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
        expect(idx938.nextSeq).toBe(33);
        expect(idx938.items.map((x) => x.signalId)).toEqual(Array.from({ length: 32 }, (_, i) => `s-${i}`));

        const longNames = Array.from({ length: 8 }, (_, i) => `${"n".repeat(58)}_${i}`);
        runGen(armSignalWait(runtime, { mode: "signal", names: longNames, reason: "waiting-" + "r".repeat(1_020) }));
        const view = JSON.parse(kv.get("signals.state.v1"));
        expect(Buffer.byteLength(kv.get("signals.state.v1"), "utf8")).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
        expect(view.pendingWait?.names).toEqual(longNames);
        expect(view.bufferedCount).toBe(32);
        expect(view.buffered.length).toBeGreaterThan(0);
        expect(view.buffered.length).toBeLessThan(32);
        expect(JSON.parse(kv.get("signalbuf.index")).items).toHaveLength(32);

        runGen(writeCommandResponse(runtime, { id: "c1", cmd: "get_info", result: { huge: BIG_300KB } }));
        expect(JSON.parse(kv.get(commandResponseKey("c1"))).error).toMatch(/exceeded KV size limit/i);
        runGen(writeLatestResponse(runtime, { iteration: 1, type: "completed", content: BIG_300KB }));
        expect(Buffer.byteLength(kv.get(RESPONSE_LATEST_KEY), "utf8")).toBeLessThanOrEqual(MAX_KV_VALUE_BYTES);
        publishStatus(runtime, "waiting", { waitReason: BIG_300KB, error: BIG_300KB });
    });

    it.each(["1.0.89", "1.0.90"])("frozen %s real handler survives 300 KB completed reply, 300 KB wait reason, and 300 KB error on the third retry attempt via Layer 1 + pre-upgrade winner", { timeout: 30_000 }, async (version) => {
        const w89 = buildWorker(`frozen-${version}`, async (prompt) => {
            if (prompt === "t1-completed") return { type: "completed", content: BIG_300KB, events: [] };
            if (prompt === "t2-wait") return { type: "wait", seconds: 3600, content: "ok", reason: BIG_300KB, events: [] };
            if (prompt === "t3-error-3rd") return { type: "error", message: BIG_300KB, retryable: true, events: [] };
            return { type: "completed", content: "recovered-frozen", events: [] };
        }, { includeLive: false });
        const toCancel = [];
        try {
            await w89.start();
            // 1 & 2. 300 KB completed reply + 300 KB wait reason on the real frozen version (real turn.ts adds waitStartedAt + version + iteration)
            const sA = await startSession(version);
            toCancel.push(sA.orchId);
            await dClient.enqueueEvent(sA.orchId, "messages", { prompt: "t1-completed" });
            const r1 = await waitResp(sA.orchId, 1, "completed");
            expect(r1.content).toMatch(/transcript/i);
            await dClient.enqueueEvent(sA.orchId, "messages", { prompt: "t2-wait" });
            const r2 = await waitResp(sA.orchId, 2, "wait");
            expect(r2.waitReason).toMatch(/Truncated:/);

            // 3. 300 KB error on the 3rd attempt (retryCount: 2 -> attempt 3 hits "Failed after 3 attempts: ...") on the real frozen version!
            const sB = await startSession(version, { retryCount: 2 });
            toCancel.push(sB.orchId);
            await dClient.enqueueEvent(sB.orchId, "messages", { prompt: "t3-error-3rd" });
            const r3 = await waitResp(sB.orchId, 1, "error");
            expect(r3.content).toMatch(/Failed after 3 attempts:/);
            expect(r3.content).toMatch(/Truncated:/);
            await dClient.enqueueEvent(sB.orchId, "messages", { prompt: "t4-alive" });
            expect((await waitResp(sB.orchId, 2, "completed")).content).toBe("recovered-frozen");
        } finally {
            for (const id of toCancel) await dClient.cancelInstance(id, "test cleanup").catch(() => {});
            await w89.shutdown(3_000).catch(() => {});
        }

        // Pre-upgrade saved winner (.ps-turn-commit.json): bounded without rerunning model
        const stateDir = mkdtempSync(join(tmpdir(), "ps-629-pre-"));
        try {
            const sid = randomUUID();
            await catalog.createSession(sid, { orchestrationId: `session-${sid}`, state: "running" });
            const dir = join(stateDir, sid);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "workspace.yaml"), "version: 1\n");
            writeFileSync(join(dir, ".ps-turn-commit.json"), JSON.stringify({ turnKey: "tk-pre-1", result: { type: "error", message: BIG_300KB, retryable: false, events: [] } }));
            const store = {
                supportsVersionedSnapshots: true,
                probeSnapshot: async () => ({ exists: true, version: 1, turnKey: "tk-pre-1", contentHash: "h1", legacy: false }),
                hydrateSnapshot: async () => ({ version: 1, turnKey: "tk-pre-1", contentHash: "h1", legacy: false }),
                commitSnapshot: async () => ({ published: true, version: 2, contentHash: "h2" }),
            };
            let calls = 0;
            const hPre = makeRunTurnHarness({
                catalogExtras: { turnStart: async () => ({}), turnEnd: async () => ({ late: [] }) },
                sessionStore: store,
                sessionStateDir: stateDir,
                turn: async () => { calls++; return { type: "completed", content: "nope", events: [] }; },
            });
            const recovered = await hPre.runTurn(sid, { prompt: "go", snapshot: { turnKey: "tk-pre-1", expectedVersion: "0", enabled: true } }, "runTurnV7");
            expect(calls).toBe(0);
            expect(recovered.type).toBe("error");
            expect(Buffer.byteLength(JSON.stringify(recovered.message), "utf8")).toBeLessThanOrEqual(12_288);
            expect(recovered.message).toMatch(/Truncated:/);
            const earlyEvs = hPre.recordedEvents.filter((e) => e.eventType === "session.oversized_reply");
            expect(earlyEvs).toHaveLength(1);
            expect(earlyEvs[0].data).toEqual({ field: "message", sizeBytes: Buffer.byteLength(JSON.stringify(BIG_300KB), "utf8"), limitBytes: 12_288, action: "cut" });
        } finally {
            rmSync(stateDir, { recursive: true, force: true });
        }
    });

    it("failed orchestration writes cleaned bounded last_error into sessions row while preserving terminal workflow errors", { timeout: 30_000 }, async () => {
        const w = buildWorker("fail-sync", async () => ({ type: "completed", content: BIG_300KB, events: [] }), { unguardedV7: true, includeLive: false });
        try {
            await w.start();
            // 1. Unguarded 300 KB reply fails frozen 1.0.89 -> failure text synced into sessions.last_error
            const { sid, orchId } = await startSession("1.0.89");
            await dClient.enqueueEvent(orchId, "messages", { prompt: "fail-300kb" });
            const out = await dClient.waitForOrchestration(orchId, 20_000);
            expect(out.status).toBe("Failed");
            expect((await mgmt.getSession(sid))?.error).toMatch(/response\.latest|65536/i);
            expect((await catalog.getSession(sid))?.lastError).toMatch(/response\.latest|65536/i);

            // 2. Stale non-terminal retry customStatus.error loses to terminal duroxide Failed error in both clients
            const staleSid = randomUUID(), staleOrch = `session-${staleSid}`;
            await catalog.createSession(staleSid, { orchestrationId: staleOrch, state: "running" });
            await dClient.startOrchestration(staleOrch, "stale-retry-then-fail", {});
            await dClient.waitForOrchestration(staleOrch, 15_000);
            expect((await mgmt.getSession(staleSid))?.error).toMatch(/response\.latest|65536/i);
            expect((await psClient._getSessionInfo(staleSid)).error).toMatch(/response\.latest|65536/i);

            // 3. Authoritative workflow terminal row error is preserved
            const wfSid = randomUUID(), wfOrch = `session-${wfSid}`;
            await catalog.createSession(wfSid, { orchestrationId: wfOrch, state: "failed", sessionKind: "workflow" });
            await catalog.updateSession(wfSid, { state: "failed", lastError: "Workflow step failed cleanly" });
            await dClient.startOrchestration(wfOrch, "stale-retry-then-fail", {});
            await dClient.waitForOrchestration(wfOrch, 15_000);
            expect((await mgmt.getSession(wfSid))?.error).toBe("Workflow step failed cleanly");
            expect((await psClient._getSessionInfo(wfSid)).error).toBe("Workflow step failed cleanly");

            // 4. Huge >10 KiB failure text is bounded <= 4 KiB
            const bigSid = randomUUID(), bigOrch = `session-${bigSid}`;
            await catalog.createSession(bigSid, { orchestrationId: bigOrch, state: "running" });
            await dClient.startOrchestration(bigOrch, "fail-with-huge-error", {});
            await dClient.waitForOrchestration(bigOrch, 15_000);
            await mgmt.getSession(bigSid);
            const bigRow = await catalog.getSession(bigSid);
            expect(bigRow?.lastError).toMatch(/fatalboom:/);
            expect(Buffer.byteLength(bigRow?.lastError ?? "", "utf8")).toBeLessThanOrEqual(4096);
        } finally {
            await w.shutdown(3_000).catch(() => {});
        }
    });

    it.each(["1.0.89", "1.0.90"])("frozen %s worker-replacement replay preserves complete committed history including event data", { timeout: 30_000 }, async (version) => {
        let replayCalls = 0;
        const loadBefore = loadKnowledgeCalls;
        const { sid, orchId } = await startSession(version);
        let w1History = [], w1ExecId = 0;
        const w1 = buildWorker(`replay-w1-${version}`, async (prompt) => { replayCalls++; return { type: "completed", content: `w1:${prompt}`, events: [] }; }, { includeLive: false });
        try {
            await w1.start();
            await dClient.enqueueEvent(orchId, "messages", { prompt: "turn-1" });
            expect((await waitResp(orchId, 1, "completed")).content).toBe("w1:turn-1");
            await waitUntil(async () => {
                try { return JSON.parse((await dClient.getStatus(orchId)).customStatus ?? "{}").status === "idle"; } catch { return false; }
            }, 10_000);
            const info1 = await dClient.getInstanceInfo(orchId);
            expect(info1.orchestrationVersion).toBe(version);
            w1ExecId = info1.currentExecutionId;
            w1History = await dClient.readExecutionHistory(orchId, w1ExecId);
        } finally {
            await w1.shutdown(3_000).catch(() => {});
        }
        const w2 = buildWorker(`replay-w2-${version}`, async () => { replayCalls++; return { type: "completed", content: BIG_300KB, events: [] }; }, { includeLive: true });
        try {
            await w2.start();
            await dClient.enqueueEvent(orchId, "messages", { prompt: "turn-2" });
            const r2 = await waitResp(orchId, 2, "completed");
            const info2 = await dClient.getInstanceInfo(orchId);
            expect(info2.currentExecutionId).toBe(w1ExecId);
            const w2History = await dClient.readExecutionHistory(orchId, w1ExecId);
            expect(w1History.length).toBeGreaterThan(0);
            expect(w1History.some((e) => e.data !== undefined && e.data !== null && e.data !== "")).toBe(true);
            expect(w2History.slice(0, w1History.length)).toEqual(w1History);
            expect(replayCalls).toBe(2);
            expect(loadKnowledgeCalls - loadBefore).toBe(2);
            expect(r2.content).toMatch(/transcript/i);
        } finally {
            await w2.shutdown(3_000).catch(() => {});
        }
    });
});
