/**
 * Regression suite for issue #466 and part of #402:
 *
 * When handleGenericRetry exhausts MAX_RETRIES (3 attempts), orchestration 1.0.88 must:
 *   1. Set state.blockedError so dequeueMessages parks in customStatus.status = "error" (not "idle").
 *   2. Write RESPONSE_LATEST_KEY ({ type: "error", content }).
 *   3. Record one durable session.error event carrying clientMessageIds.
 *   4. Notify parentSessionId with [CHILD_UPDATE ... type=failed ... verdict=failed state=failed]
 *      on both initial spawn_agent turns and follow-up message_agent turns.
 *   5. Clear state.blockedError when a later turn (newly dequeued or already queued in FIFO) succeeds.
 *   6. Keep PilotSwarmClient._getSessionInfo from overwriting an active "error" CMS row.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/orchestration-version.ts";
import { RESPONSE_LATEST_KEY } from "../../src/types.ts";
import { PilotSwarmClient } from "../../src/client.ts";
import { applyChildUpdate, parseChildUpdate } from "../../src/orchestration/agents.ts";
import { bufferChildUpdate } from "../../src/orchestration/lifecycle.ts";
import { decide } from "../../src/orchestration/queue.ts";
import { createInitialState, deriveOptions } from "../../src/orchestration/state.ts";

let mockSession;
let mockManager;

vi.mock("../../src/session-proxy.js", () => ({
    createSessionProxy: () => mockSession,
    createSessionManagerProxy: () => mockManager,
}));

function createHarness({
    turnResults = null,
    throwMessage = "WorkflowToolAuthorityError: ancestor not on this worker",
    prompts = [{ prompt: "analyze logs", clientMessageIds: ["cm-1"] }],
    laterPrompts = [],
} = {}) {
    const turns = [];
    const cmsStateCalls = [];
    const recordedEvents = [];
    const parentMessages = [];
    const customStatuses = [];
    const script = turnResults ? [...turnResults] : null;
    const queue = prompts.map((p) => JSON.stringify(p));
    const pendingLater = laterPrompts.map((p) => JSON.stringify(p));

    mockSession = new Proxy({}, {
        get: (_t, prop) => {
            if (prop === "runTurn") {
                return (prompt, bootstrap, turnIndex, opts) => {
                    turns.push({ prompt, turnIndex, opts: opts ?? {} });
                    return { effect: "runTurn" };
                };
            }
            return (...args) => ({ effect: `session.${String(prop)}`, args });
        },
    });
    mockManager = new Proxy({}, {
        get: (_t, prop) => (...args) => ({ effect: `manager.${String(prop)}`, args }),
    });

    const values = new Map();
    const ctx = {
        traceInfo: () => {},
        traceWarn: () => {},
        setCustomStatus: (raw) => {
            customStatuses.push(typeof raw === "string" ? JSON.parse(raw) : raw);
        },
        getValue: (k) => (values.has(k) ? values.get(k) : null),
        setValue: (k, v) => values.set(k, v),
        clearValue: (k) => values.delete(k),
        utcNow: () => ({ effect: "utcNow" }),
        newGuid: () => ({ effect: "newGuid" }),
        scheduleTimer: (ms) => ({ effect: "scheduleTimer", ms }),
        dequeueEvent: (name) => ({ effect: "dequeueEvent", name }),
        race: (left, right) => ({ effect: "race", left, right }),
        continueAsNewVersioned: (input, version) => ({ effect: "continueAsNew", input, version }),
        hasQueuedEvents: () => queue.length > 0 || pendingLater.length > 0,
    };

    let now = 1_750_000_000_000;
    const resolve = (effect) => {
        if (!effect || typeof effect !== "object") return undefined;
        switch (effect.effect) {
            case "utcNow": return (now += 1000);
            case "newGuid": return "00000000-0000-0000-0000-000000000001";
            case "dequeueEvent": {
                if (queue.length > 0) return queue.shift();
                if (pendingLater.length > 0) return pendingLater.shift();
                throw new Error("dequeue underflow");
            }
            case "runTurn":
                if (script) {
                    if (script.length === 0) throw new Error("runTurn past the script");
                    const next = script.shift();
                    if (next?.throwError) return next;
                    return next;
                }
                return { throwError: new Error(throwMessage) };
            case "race": {
                const sides = [effect.left, effect.right];
                const dequeueIx = sides.findIndex((s) => s?.effect === "dequeueEvent");
                if (dequeueIx >= 0 && queue.length > 0) return { index: dequeueIx, value: queue.shift() };
                const timerIx = sides.findIndex((s) => s?.effect === "scheduleTimer");
                if (timerIx >= 0 && sides[timerIx].ms <= 1000) return { index: timerIx };
                if (dequeueIx >= 0 && pendingLater.length > 0) return { index: dequeueIx, value: pendingLater.shift() };
                return { effect: "PARKED" };
            }
            default:
                if (effect.effect === "manager.updateCmsState") {
                    cmsStateCalls.push(effect.args);
                    return undefined;
                }
                if (effect.effect === "manager.recordSessionEvent") {
                    const [sessionId, events] = effect.args;
                    for (const ev of events || []) recordedEvents.push({ sessionId, ...ev });
                    return undefined;
                }
                if (effect.effect === "manager.sendToSession") {
                    parentMessages.push(effect.args);
                    return undefined;
                }
                if (effect.effect === "manager.getWorkerSessionPolicy") {
                    return { policy: null, allowedAgentNames: [] };
                }
                if (effect.effect === "manager.resolveAgentConfig") return null;
                if (effect.effect === "manager.listModels") return [];
                if (effect.effect === "manager.loadKnowledgeIndex") return null;
                if (effect.effect === "manager.getSessionStatus") return null;
                if (effect.effect === "manager.getOrchestrationStats") return null;
                if (effect.effect === "manager.listChildSessions") return [];
                return undefined;
        }
    };

    const readLatestResponse = () => {
        const raw = values.get(RESPONSE_LATEST_KEY);
        return typeof raw === "string" ? JSON.parse(raw) : raw ?? null;
    };

    return {
        ctx,
        turns,
        cmsStateCalls,
        recordedEvents,
        parentMessages,
        customStatuses,
        values,
        readLatestResponse,
        resolve,
    };
}

function drive(gen, harness, { maxSteps = 600 } = {}) {
    let input;
    let pendingThrow = null;
    for (let i = 0; i < maxSteps; i += 1) {
        const next = pendingThrow ? gen.throw(pendingThrow) : gen.next(input);
        pendingThrow = null;
        if (next.done) return { kind: "return", value: next.value };
        const effect = next.value;
        if (effect?.effect === "continueAsNew") {
            return { kind: "continueAsNew", input: effect.input, version: effect.version };
        }
        if (effect?.effect === "dequeueEvent" && !harness.ctx.hasQueuedEvents()) {
            return { kind: "blocked" };
        }
        const resolved = harness.resolve(effect);
        if (resolved?.throwError) {
            pendingThrow = resolved.throwError;
            input = undefined;
            continue;
        }
        input = resolved;
        if (input?.effect === "PARKED") return { kind: "parked" };
    }
    throw new Error("drive exceeded step limit");
}

async function latestHandler() {
    const mod = await import("../../src/orchestration.ts");
    const fn = mod[`durableSessionOrchestration_${DURABLE_SESSION_LATEST_VERSION.replace(/\./g, "_")}`];
    expect(fn, `latest handler for ${DURABLE_SESSION_LATEST_VERSION}`).toBeTypeOf("function");
    return fn;
}

const INPUT = (overrides = {}) => ({
    sessionId: "exhaust-state-test",
    config: { model: "azure-openai:gpt-5.4-mini" },
    iteration: 0,
    isSystem: false,
    blobEnabled: false,
    ...overrides,
});

async function runThreeAttempts(inputOverrides, harnessOpts = {}) {
    const handler = await latestHandler();
    let input = INPUT(inputOverrides);
    const attempts = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        const opts = attempt === 1
            ? harnessOpts
            : { ...harnessOpts, prompts: [], laterPrompts: attempt === 3 ? (harnessOpts.laterPrompts ?? []) : [] };
        const harness = createHarness(opts);
        const out = drive(handler(harness.ctx, input), harness);
        attempts.push({ harness, out });
        if (out.kind === "continueAsNew") {
            input = INPUT({ ...inputOverrides, ...out.input });
        }
    }
    return attempts;
}

function feedChildNoticeToParent(notice, wakeOn) {
    const input = {
        sessionId: "parent-1",
        config: {},
        iteration: 1,
        subAgents: [{
            sessionId: "child-1",
            orchId: "session-child-1",
            task: "analyze logs",
            status: "running",
            contract: { wakeOn },
        }],
    };
    const options = deriveOptions(input);
    const values = new Map();
    const runtime = {
        input,
        options,
        state: createInitialState(input, options),
        versions: { currentVersion: DURABLE_SESSION_LATEST_VERSION, latestVersion: DURABLE_SESSION_LATEST_VERSION },
        ctx: {
            traceInfo() {},
            setCustomStatus() {},
            getValue: (k) => values.get(k) ?? null,
            setValue: (k, v) => values.set(k, v),
            clearValue: (k) => values.delete(k),
            utcNow: () => ({ kind: "now" }),
        },
        manager: {
            recordSessionEvent: () => ({ kind: "ignored" }),
            getSessionStatus: () => ({ kind: "status" }),
        },
        session: {},
    };
    const parsed = parseChildUpdate(notice);
    expect(parsed).toBeTruthy();
    const applyGen = applyChildUpdate(runtime, parsed, { lookupStatus: false });
    let step = applyGen.next();
    while (!step.done) step = applyGen.next();
    bufferChildUpdate(runtime, parsed, 1000);
    runtime.state.pendingChildDigest.ready = true;

    const turnStarted = () => (runtime.turnsStarted ?? 0) > 0;
    const dec = decide(runtime);
    let next = { done: false };
    for (let n = 0; !next.done && !turnStarted() && n < 100; n += 1) {
        try {
            next = dec.next(next.value?.kind === "now" ? 1000 : undefined);
        } catch (err) {
            if (!turnStarted()) throw err;
        }
    }
    if (!next.done) dec.return();
    return {
        parsed,
        agent: runtime.state.subAgents[0],
        turnStarted: turnStarted(),
    };
}

describe("handleGenericRetry exhaustion preserves error state, durable event, and parent notice (#466 / #402)", () => {
    beforeEach(() => {
        mockSession = null;
        mockManager = null;
    });

    it("thrown runTurn across 3 attempts parks in status error, writes latestResponse, and records durable session.error with clientMessageIds", async () => {
        const [a1, a2, a3] = await runThreeAttempts({}, {
            prompts: [{ prompt: "analyze logs", clientMessageIds: ["cm-throw-1"] }],
            throwMessage: "WorkflowToolAuthorityError: ancestor not on this worker",
        });

        expect(a1.out.kind).toBe("continueAsNew");
        expect(a2.out.kind).toBe("continueAsNew");
        expect(a3.out.kind).toBe("blocked");

        const lastStatus = a3.harness.customStatuses.at(-1);
        expect(lastStatus.status).toBe("error");
        expect(lastStatus.retriesExhausted).toBe(true);
        expect(String(lastStatus.error)).toMatch(/^Failed after 3 attempts:.*WorkflowToolAuthorityError/);

        const latest = a3.harness.readLatestResponse();
        expect(latest).toMatchObject({
            type: "error",
            iteration: 0,
        });
        expect(String(latest.content)).toMatch(/^Failed after 3 attempts:.*WorkflowToolAuthorityError/);

        const errorEvents = a3.harness.recordedEvents.filter((e) => e.eventType === "session.error");
        expect(errorEvents).toHaveLength(1);
        expect(errorEvents[0].data).toMatchObject({
            retriesExhausted: true,
            attempts: 3,
            phase: "runTurn.throw",
            clientMessageIds: ["cm-throw-1"],
        });
        expect(String(errorEvents[0].data.message)).toMatch(/^Failed after 3 attempts:.*WorkflowToolAuthorityError/);
        expect(a3.harness.parentMessages).toEqual([]);
    });

    it("returned empty-response error across 3 attempts (#402) records one durable session.error with clientMessageIds and parks in status error", async () => {
        const emptyErr = {
            type: "error",
            message: "Execution failed: No response was returned. Send your message again to retry.",
        };
        const [a1, a2, a3] = await runThreeAttempts({}, {
            prompts: [{ prompt: "summarize the incident", clientMessageIds: ["cm-empty-1"] }],
            turnResults: [emptyErr],
        });

        expect(a1.out.kind).toBe("continueAsNew");
        expect(a2.out.kind).toBe("continueAsNew");
        expect(a3.out.kind).toBe("blocked");

        const lastStatus = a3.harness.customStatuses.at(-1);
        expect(lastStatus.status).toBe("error");
        expect(lastStatus.retriesExhausted).toBe(true);
        expect(lastStatus.error).toBe(
            "Failed after 3 attempts: Execution failed: No response was returned. Send your message again to retry.",
        );

        const latest = a3.harness.readLatestResponse();
        expect(latest?.type).toBe("error");
        expect(latest?.content).toBe(lastStatus.error);

        const errorEvents = a3.harness.recordedEvents.filter((e) => e.eventType === "session.error");
        expect(errorEvents).toHaveLength(1);
        expect(errorEvents[0].data).toEqual({
            message: lastStatus.error,
            retriesExhausted: true,
            attempts: 3,
            phase: "turn.result.error",
            clientMessageIds: ["cm-empty-1"],
        });
    });

    it.each([
        ["initial spawn_agent turn", { iteration: 0, reportedFirstCompletionToParent: false }],
        ["follow-up message_agent turn", { iteration: 2, reportedFirstCompletionToParent: true }],
    ])("child notifies parent with failed CHILD_UPDATE on %s and wakes material_change and completion parents", async (_label, overrides) => {
        const [, , a3] = await runThreeAttempts(
            { sessionId: "child-1", parentSessionId: "parent-1", ...overrides },
            { prompts: [{ prompt: "do work", clientMessageIds: ["cm-child-1"] }] },
        );

        expect(a3.out.kind).toBe("blocked");
        expect(a3.harness.parentMessages).toHaveLength(1);
        const [targetParent, notice] = a3.harness.parentMessages[0];
        expect(targetParent).toBe("parent-1");
        expect(notice).toMatch(
            new RegExp(`^\\[CHILD_UPDATE from=child-1 type=failed iter=${overrides.iteration} verdict=failed state=failed\\]\\nFailed after 3 attempts:`),
        );

        for (const wakeOn of ["material_change", "completion"]) {
            const parentView = feedChildNoticeToParent(notice, wakeOn);
            expect(parentView.parsed.state).toBe("failed");
            expect(parentView.parsed.verdict).toBe("failed");
            expect(parentView.agent.status).toBe("failed");
            expect(parentView.agent.result).toMatch(/^Failed after 3 attempts:/);
            expect(parentView.turnStarted, `wakeOn=${wakeOn} should wake parent`).toBe(true);
        }
    });

    it("a later successful turn clears blockedError and returns to idle (both newly dequeued and pre-queued in FIFO)", async () => {
        // 1. Newly dequeued prompt after parking in error.
        const [, , a3] = await runThreeAttempts({}, {
            prompts: [{ prompt: "first prompt", clientMessageIds: ["cm-fail"] }],
            laterPrompts: [{ prompt: "second prompt", clientMessageIds: ["cm-ok"] }],
            turnResults: [
                { throwError: new Error("transient outage") },
                { type: "completed", content: "recovered answer" },
            ],
        });
        expect(a3.out.kind).toBe("blocked");
        expect(a3.harness.turns).toHaveLength(2);
        expect(a3.harness.customStatuses.at(-1).status).toBe("idle");
        expect(a3.harness.readLatestResponse()).toMatchObject({ type: "completed", content: "recovered answer" });

        // 2. Prompt already queued in FIFO before the 3rd retry exhausts.
        const handler = await latestHandler();
        let h1 = createHarness({ prompts: [{ prompt: "failing prompt", clientMessageIds: ["cm-fail-2"] }] });
        let o1 = drive(handler(h1.ctx, INPUT()), h1);
        expect(o1.kind).toBe("continueAsNew");
        let h2 = createHarness({ prompts: [] });
        let o2 = drive(handler(h2.ctx, INPUT(o1.input)), h2);
        expect(o2.kind).toBe("continueAsNew");

        // On attempt 3, a second prompt is already waiting on the message queue while the owned retry runs first.
        const h3 = createHarness({
            prompts: [{ prompt: "queued before exhaustion", clientMessageIds: ["cm-prequeued"] }],
            turnResults: [
                { throwError: new Error("transient outage") },
                { type: "completed", content: "queued prompt succeeded" },
            ],
        });
        const o3 = drive(handler(h3.ctx, INPUT(o2.input)), h3);
        expect(o3.kind).toBe("blocked");
        expect(h3.turns).toHaveLength(2);
        expect(h3.customStatuses.at(-1).status).toBe("idle");
        expect(h3.readLatestResponse()).toMatchObject({ type: "completed", content: "queued prompt succeeded" });
    });

    it("PilotSwarmClient._getSessionInfo preserves active error CMS row when customStatus is error and still recovers stale error when idle", async () => {
        const makeRow = () => ({
            sessionId: "s-err",
            sessionKind: "agent",
            orchestrationId: "session-s-err",
            title: null,
            state: "error",
            model: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastActiveAt: null,
            deletedAt: null,
            currentIteration: 0,
            lastError: "Failed after 3 attempts: WorkflowToolAuthorityError",
            waitReason: null,
            parentSessionId: "parent-1",
            isSystem: false,
            agentId: null,
            splash: null,
        });

        const readWith = async (customStatusObj) => {
            const updates = [];
            const sdk = {
                _catalog: {
                    getSession: async () => makeRow(),
                    updateSession: async (id, patch) => { updates.push([id, patch]); },
                },
                duroxideClient: {
                    getStatus: async () => ({
                        status: "Running",
                        customStatus: JSON.stringify(customStatusObj),
                    }),
                },
                _getLatestResponse: async () => null,
            };
            const info = await PilotSwarmClient.prototype._getSessionInfo.call(sdk, "s-err");
            return { info, updates };
        };

        // Active exhausted error: customStatus is "error" -> CMS row MUST NOT be overwritten.
        const active = await readWith({
            status: "error",
            error: "Failed after 3 attempts: WorkflowToolAuthorityError",
            retriesExhausted: true,
            iteration: 0,
        });
        expect(active.updates).toEqual([]);
        expect(active.info.status).toBe("error");
        expect(active.info.error).toBe("Failed after 3 attempts: WorkflowToolAuthorityError");

        // Active error where CMS lastError is null -> effectiveError falls back to customStatus.error.
        const fallbackUpdates = [];
        const fallbackSdk = {
            _catalog: {
                getSession: async () => ({ ...makeRow(), lastError: null }),
                updateSession: async (id, patch) => { fallbackUpdates.push([id, patch]); },
            },
            duroxideClient: {
                getStatus: async () => ({
                    status: "Running",
                    customStatus: JSON.stringify({
                        status: "error",
                        error: "Failed after 3 attempts: runtime-only error",
                        retriesExhausted: true,
                        iteration: 0,
                    }),
                }),
            },
            _getLatestResponse: async () => null,
        };
        const fallbackInfo = await PilotSwarmClient.prototype._getSessionInfo.call(fallbackSdk, "s-err");
        expect(fallbackUpdates).toEqual([]);
        expect(fallbackInfo.status).toBe("error");
        expect(fallbackInfo.error).toBe("Failed after 3 attempts: runtime-only error");

        // Genuine recovery: customStatus is "idle" -> stale CMS row recovers to idle.
        const recovered = await readWith({ status: "idle", iteration: 1 });
        expect(recovered.updates).toEqual([["s-err", { state: "idle", lastError: null, waitReason: null }]]);
        expect(recovered.info.status).toBe("idle");
        expect(recovered.info.error).toBeUndefined();
    });
});
