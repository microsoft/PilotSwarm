/**
 * Session regeneration orchestration harness tests (proposal §15.1) — the
 * generator driven deterministically with mocked effects, in the style of
 * child-update-batching.test.js. No LLM, no database, milliseconds.
 *
 * Covers: gate refusals, the staged pipeline (archive → distill → flip),
 * the flip-mutation table on the CAN input, the fail-safe on a distill
 * failure, the new execution's boundary emission, and the rebirth proof.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

let mockSession;
let mockManager;

// Only the two proxy factories are mocked; the rest of the module (registerActivities, the real activities the replay
// cases run) is the real one.
vi.mock("../../src/session-proxy.js", async (importOriginal) => ({
    ...(await importOriginal()),
    createSessionProxy: (_ctx, _sessionId, _affinityKey, config) => {
        mockSession._currentConfig = config;
        return mockSession;
    },
    createSessionManagerProxy: () => mockManager,
}));

const STOP = Symbol("stop");

function createHarness({ messages = [], inputOverrides = {}, failDistill = false, distillerPlan = ["completed"], startNowMs = 0, onDistill = null, spawnResult = null, onSpawn = null, frozenHandler = null, handlerFn = null, record = null, stopAt = null, replay = null } = {}) {
    const values = new Map();
    const scheduledMessages = [...messages]
        .map((entry) => ({ atMs: entry.atMs ?? 0, payload: entry.payload }))
        .sort((left, right) => left.atMs - right.atMs);

    const state = {
        nowMs: startNowMs,
        runTurnCall: null,
        continueAsNew: null,
        recordedEvents: [],
        archiveCalls: [],
        distillCalls: [],
        // Service-session distiller (1.0.68): spawn → poll → collect/cancel.
        spawnCalls: [],
        checkCalls: [],
        collectCalls: [],
        cancelCalls: [],
        boundaryCommits: [],
        regeneratedRecords: [],
        replayed: 0,
    };

    mockSession = {
        needsHydration: vi.fn(() => ({ effect: "needsHydration" })),
        hydrate: vi.fn(() => ({ effect: "hydrate" })),
        checkpoint: vi.fn(() => ({ effect: "checkpoint" })),
        dehydrate: vi.fn(() => ({ effect: "dehydrate" })),
        destroy: vi.fn(() => ({ effect: "destroy" })),
        runTurn: vi.fn((prompt, bootstrap, iteration, opts) => ({
            effect: "runTurn", prompt, bootstrap, iteration, opts,
        })),
    };

    mockManager = {
        loadKnowledgeIndex: vi.fn(() => ({ effect: "loadKnowledgeIndex" })),
        recordSessionEvent: vi.fn((sessionId, events) => ({ effect: "recordSessionEvent", sessionId, events })),
        summarizeSession: vi.fn(() => ({ effect: "summarizeSession" })),
        listChildSessions: vi.fn(() => ({ effect: "listChildSessions" })),
        getOrchestrationStats: vi.fn((sessionId) => ({ effect: "getOrchestrationStats", sessionId })),
        getSessionStatus: vi.fn((sessionId) => ({ effect: "getSessionStatus", sessionId })),
        sendCommandToSession: vi.fn(() => ({ effect: "sendCommandToSession" })),
        sendToSession: vi.fn(() => ({ effect: "sendToSession" })),
        updateCmsState: vi.fn(() => ({ effect: "updateCmsState" })),
        updateSessionModel: vi.fn(() => ({ effect: "updateSessionModel" })),
        getDescendantSessionIds: vi.fn(() => ({ effect: "getDescendantSessionIds" })),
        deleteSession: vi.fn(() => ({ effect: "deleteSession" })),
        runRegenArchive: vi.fn((sessionId, epoch, attemptId) => ({ effect: "runRegenArchive", sessionId, epoch, attemptId })),
        runRegenDistill: vi.fn((sessionId, epoch, attemptId, opts) => ({ effect: "runRegenDistill", sessionId, epoch, attemptId, opts })),
        runRegenSpawnDistiller: vi.fn((sessionId, epoch, attemptId, opts) => ({ effect: "runRegenSpawnDistiller", sessionId, epoch, attemptId, opts })),
        runRegenCheckDistiller: vi.fn((distillerSessionId) => ({ effect: "runRegenCheckDistiller", distillerSessionId })),
        runRegenCollectDistiller: vi.fn((sessionId, epoch, attemptId, distillerSessionId, opts) => ({ effect: "runRegenCollectDistiller", sessionId, epoch, attemptId, distillerSessionId, opts })),
        runRegenCancelDistiller: vi.fn((distillerSessionId) => ({ effect: "runRegenCancelDistiller", distillerSessionId })),
        commitEpochBoundary: vi.fn((sessionId, commit) => ({ effect: "commitEpochBoundary", sessionId, commit })),
        recordRegenerated: vi.fn((sessionId, payload) => ({ effect: "recordRegenerated", sessionId, payload })),
    };

    const ctx = {
        traceInfo: () => {},
        setCustomStatus: () => {},
        getValue: (key) => (values.has(key) ? values.get(key) : null),
        setValue: (key, value) => values.set(key, value),
        clearValue: (key) => values.delete(key),
        utcNow: () => ({ effect: "utcNow" }),
        dequeueEvent: () => ({ effect: "dequeueEvent" }),
        scheduleTimer: (ms) => ({ effect: "scheduleTimer", ms }),
        race: (left, right) => ({ effect: "race", left, right }),
        continueAsNewVersioned: (input, version) => ({ effect: "continueAsNewVersioned", input, version }),
        newGuid: () => ({ effect: "newGuid" }),
    };

    function normalizePayload(payload) {
        return typeof payload === "string" ? payload : JSON.stringify(payload);
    }

    function resolveBlockingDequeue() {
        const next = scheduledMessages.shift();
        if (!next) throw new Error("BLOCKING_DEQUEUE_WITH_NO_MESSAGES");
        state.nowMs = Math.max(state.nowMs, next.atMs);
        return normalizePayload(next.payload);
    }

    function resolveRace(left, right) {
        if (left?.effect === "runTurn") {
            state.runTurnCall = left;
            return STOP;
        }
        const timerMs = right?.effect === "scheduleTimer" ? right.ms : 0;
        const next = scheduledMessages[0];
        if (left?.effect === "dequeueEvent" && next && next.atMs <= state.nowMs + timerMs) {
            scheduledMessages.shift();
            state.nowMs = Math.max(state.nowMs, next.atMs);
            return { index: 0, value: normalizePayload(next.payload) };
        }
        state.nowMs += timerMs;
        return { index: 1, value: undefined };
    }

    function resolve(effect) {
        if (effect == null) return undefined;
        switch (effect.effect) {
            case "utcNow": return state.nowMs;
            case "needsHydration": return false;
            case "hydrate": case "checkpoint": case "dehydrate": case "destroy":
            case "loadKnowledgeIndex": case "summarizeSession": case "sendCommandToSession":
            case "sendToSession": case "updateCmsState": case "updateSessionModel":
            case "deleteSession":
                return undefined;
            case "recordSessionEvent":
                state.recordedEvents.push({ sessionId: effect.sessionId, events: effect.events });
                return undefined;
            case "listChildSessions": return JSON.stringify([]);
            case "getOrchestrationStats":
                return { historyEventCount: 0, historySizeBytes: 0, queuePendingCount: 0 };
            case "getSessionStatus": return JSON.stringify({ status: "running" });
            case "getDescendantSessionIds": return [];
            case "runRegenArchive":
                state.archiveCalls.push(effect);
                return { archiveArtifactId: `transcript-e${effect.epoch}-${effect.attemptId}.jsonl`, turnsArchived: 6, compactionsArchived: 2, archiveMs: 12 };
            case "runRegenDistill":
                state.distillCalls.push(effect);
                if (failDistill) return { __throw: new Error("distiller exploded") };
                if (onDistill) return onDistill(effect);
                return { packageArtifactId: `package-e${effect.epoch}-${effect.attemptId}.json`, bootstrap: "[CONTEXT REGENERATED] mission…", distillMs: 34, distillerModel: "m", packageBytes: 512 };
            case "runRegenSpawnDistiller":
                state.spawnCalls.push(effect);
                if (onSpawn) return onSpawn(effect);
                return spawnResult ?? { distillerSessionId: "distiller-svc-1", distillerModel: "cluster-default" };
            case "runRegenCheckDistiller": {
                const plan = distillerPlan;
                const status = plan[Math.min(state.checkCalls.length, plan.length - 1)];
                state.checkCalls.push(effect);
                return status === "failed" ? { status: "failed", reason: "failed" } : { status };
            }
            case "runRegenCollectDistiller":
                state.collectCalls.push(effect);
                return { packageArtifactId: `package-e${effect.epoch}-${effect.attemptId}.json`, bootstrap: "[CONTEXT REGENERATED] llm mission…", distillerModel: "cluster-default", distillMode: "llm", packageBytes: 2048 };
            case "runRegenCancelDistiller":
                state.cancelCalls.push(effect);
                return { ok: true };
            case "scheduleTimer":
                // Bare durable pause (the distiller poll): advance virtual time.
                state.nowMs += Number(effect.ms) || 0;
                return undefined;
            case "commitEpochBoundary":
                state.boundaryCommits.push(effect);
                return 4242;
            case "recordRegenerated":
                state.regeneratedRecords.push(effect);
                return 4243;
            case "newGuid": return "generated-guid";
            case "dequeueEvent": return resolveBlockingDequeue();
            case "race": return resolveRace(effect.left, effect.right);
            case "continueAsNewVersioned":
                state.continueAsNew = effect;
                return undefined;
            case "runTurn":
                state.runTurnCall = effect;
                return STOP;
            default:
                throw new Error(`Unknown effect: ${JSON.stringify(effect)}`);
        }
    }

    async function makeGenerator() {
        if (handlerFn) {
            return handlerFn(ctx, { sessionId: "regen-session", config: { model: "prov:model-x" }, iteration: 8, isSystem: false, blobEnabled: false, ...inputOverrides });
        }
        if (frozenHandler) {
            // A frozen handler (as an older execution replays it): loaded from its own hash-pinned tree.
            const frozen = await import(`../../src/orchestration_${frozenHandler.replace(/\./g, "_")}/index.ts`);
            return frozen[`durableSessionOrchestration_${frozenHandler.replace(/\./g, "_")}`](ctx, {
                sessionId: "regen-session", config: { model: "prov:model-x" }, iteration: 8, isSystem: false, blobEnabled: false, ...inputOverrides,
            });
        }
        const orchestrationModule = await import("../../src/orchestration.ts");
        const handlerName = `durableSessionOrchestration_${String(orchestrationModule.CURRENT_ORCHESTRATION_VERSION || "").replace(/\./g, "_")}`;
        const handler = orchestrationModule[handlerName];
        if (typeof handler !== "function") throw new Error(`missing handler ${handlerName}`);
        return handler(ctx, {
            sessionId: "regen-session",
            config: { model: "prov:model-x" },
            iteration: 8,
            isSystem: false,
            blobEnabled: false,
            ...inputOverrides,
        });
    }

    async function run({ resumeWith } = {}) {
        const gen = await makeGenerator();
        let input;
        let pendingThrow = null;
        for (let step = 0; step < 600; step += 1) {
            let next;
            try {
                next = pendingThrow ? gen.throw(pendingThrow) : gen.next(input);
            } catch (err) {
                // A drained-dry blocking dequeue means the session parked
                // waiting for its next message — a terminal state for the
                // harness, not an error.
                if (String(err?.message).includes("BLOCKING_DEQUEUE_WITH_NO_MESSAGES")) {
                    return { done: false, blocked: true, state };
                }
                throw err;
            } finally {
                pendingThrow = null;
            }
            if (next.done) return { done: true, value: next.value, state };
            // Recorded history (Duroxide's replay rule): each durable call must equal the recorded call (its kind and
            // input) at the same position, and gets the recorded completion. A recorded call without a completion was
            // scheduled but not completed when the history was recorded: it must still match, and then runs live.
            const call = JSON.parse(JSON.stringify(next.value ?? null));
            if (replay && state.replayed < replay.length) {
                const recorded = replay[state.replayed];
                state.replayed += 1;
                if (JSON.stringify(recorded.call) !== JSON.stringify(call)) {
                    throw new Error(`nondeterministic: schedule mismatch at event ${state.replayed - 1}: recorded ${JSON.stringify(recorded.call)}, replayed ${JSON.stringify(call)}`);
                }
                if ("reply" in recorded) { input = recorded.reply; continue; }
                if (recorded.void) { input = undefined; continue; }
                if ("throw" in recorded) { pendingThrow = new Error(recorded.throw); input = undefined; continue; }
            }
            if (record && stopAt?.(call)) {
                record.push({ call });
                return { done: false, stoppedAt: call, state };
            }
            let resolved;
            try {
                resolved = await resolve(next.value);
            } catch (err) {
                if (String(err?.message).includes("BLOCKING_DEQUEUE_WITH_NO_MESSAGES")) {
                    return { done: false, blocked: true, state };
                }
                throw err;
            }
            if (resolved === STOP) {
                if (resumeWith) {
                    input = resumeWith;
                    resumeWith = null;
                    continue;
                }
                return { done: false, runTurnCall: state.runTurnCall, state };
            }
            if (resolved && typeof resolved === "object" && "__throw" in resolved) {
                record?.push({ call, throw: String(resolved.__throw?.message ?? resolved.__throw) });
                pendingThrow = resolved.__throw;
                input = undefined;
                continue;
            }
            if (record) record.push(resolved === undefined ? { call, void: true } : { call, reply: JSON.parse(JSON.stringify(resolved)) });
            input = resolved;
        }
        throw new Error("Exceeded step limit.");
    }

    return { run, state };
}

const regenCmd = (over = {}) => ({
    type: "cmd",
    cmd: "regenerate",
    id: "regen-attempt-1",
    args: { source: "operator" },
    ...over,
});

function eventsOfType(state, type) {
    return state.recordedEvents.flatMap(({ events }) => events).filter((e) => e.eventType === type);
}

describe("session regeneration orchestration", () => {
    beforeEach(() => vi.resetModules());

    it("refuses an infant session with too_young (durable event + no pipeline)", async () => {
        const h = createHarness({
            inputOverrides: { iteration: 3 },
            messages: [{ atMs: 0, payload: regenCmd() }],
        });
        const r = await h.run();
        expect(r.done || r.blocked).toBe(true);
        const refused = eventsOfType(h.state, "session.regenerate_refused");
        expect(refused).toHaveLength(1);
        expect(refused[0].data.reason).toBe("too_young");
        expect(h.state.archiveCalls).toHaveLength(0);
        expect(h.state.continueAsNew?.input?.regen ?? undefined).toBeUndefined();
    });

    it("runs archive → distill → flip and applies the flip-mutation table (deterministic mode)", async () => {
        const h = createHarness({
            inputOverrides: {
                iteration: 8,
                contextUsage: { tokenLimit: 100, currentTokens: 90, utilization: 0.9, messagesLength: 5 },
                sharedPreambleSent: true,
                multiWriter: true,
            },
            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "operator", distill_mode: "deterministic" } }) }],
        });
        const result = await h.run();

        expect(eventsOfType(h.state, "session.regenerate_requested")).toHaveLength(1);
        expect(h.state.archiveCalls).toHaveLength(1);
        expect(h.state.distillCalls).toHaveLength(1);
        expect(h.state.distillCalls[0].opts.sessionModel).toBe("prov:model-x");
        expect(eventsOfType(h.state, "session.regenerate_failed")).toHaveLength(0);

        const can = h.state.continueAsNew;
        expect(can, "the flip must continue-as-new").toBeTruthy();
        const input = can.input;
        expect(input.transcriptEpoch).toBe(1);
        expect(input.epochStartPending).toBe(true);
        expect(input.epochStartIteration).toBe(8);
        expect(input.regen).toBeUndefined();
        expect(input.contextUsage).toBeUndefined();
        expect(input.sharedPreambleSent).toBe(false);
        expect(input.multiWriter).toBe(true);
        expect(input.iteration).toBe(8);
        expect(input.bootstrapPrompt).toBe(true);
        expect(String(input.prompt)).toContain("CONTEXT REGENERATED");
        expect(input.pendingEpochCommit).toMatchObject({
            fromEpoch: 0,
            toEpoch: 1,
            attemptId: "regen-attempt-1",
        });
        expect(input.pendingEpochCommit.archiveArtifactId).toContain("regen-attempt-1");
        expect(input.pendingEpochCommit.packageArtifactId).toContain("regen-attempt-1");
        expect(result.done).toBe(true);
    });

    it("fail-safe: a distill failure clears the pipeline and the session lives on", async () => {
        const h = createHarness({
            failDistill: true,
            inputOverrides: { iteration: 8 },
            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "operator", distill_mode: "deterministic" } }) }],
        });
        const r = await h.run();
        expect(r.done || r.blocked).toBe(true);
        const failed = eventsOfType(h.state, "session.regenerate_failed");
        expect(failed).toHaveLength(1);
        expect(failed[0].data.stage).toBe("archived");
        // Only the idle CAN may have run — never the flip.
        expect(h.state.continueAsNew?.input?.transcriptEpoch ?? 0).toBe(0);
        // A later attempt is accepted (state.regen was cleared): rerun with a
        // fresh harness whose distill succeeds.
        const retry = createHarness({
            inputOverrides: { iteration: 8 },
            messages: [{ atMs: 0, payload: regenCmd({ id: "regen-attempt-2", args: { source: "operator", distill_mode: "deterministic" } }) }],
        });
        await retry.run();
        expect(retry.state.continueAsNew).toBeTruthy();
    });

    // Issue 192 re-review F2: a prompt that arrives during a pending
    // regeneration releases the armed wait; when it is cancelled and the
    // pipeline then fails, the wait must still be armed (regeneration stages
    // bypass decide, so they settle the release themselves).
    it("a prompt cancelled during a regeneration that then fails leaves the wait armed", async () => {
        const h = createHarness({
            failDistill: true,
            inputOverrides: {
                iteration: 8,
                activeTimerState: { type: "wait", remainingMs: 600_000, originalDurationMs: 600_000, reason: "sleep" },
            },
            messages: [
                { atMs: 0, payload: regenCmd({ args: { source: "operator", distill_mode: "deterministic" } }) },
                { atMs: 1, payload: { prompt: "P", clientMessageIds: ["p"] } },
                { atMs: 2, payload: { cancelPending: ["p"] } },
            ],
        });
        const r = await h.run();
        expect(eventsOfType(h.state, "session.regenerate_failed")).toHaveLength(1);
        expect(r.blocked).not.toBe(true);
        expect(r.runTurnCall?.prompt).toMatch(/600 second wait is now complete/);
        expect(h.state.nowMs).toBeGreaterThanOrEqual(600_000);
    });

    // Issue 192 round 3: a successful flip during an agent wait must not
    // carry the wait without its poll, or the new execution holds its own
    // grounding prompt and continues as new without running it.
    it("a flip during an agent wait ends the wait, and the next execution runs the grounding turn", async () => {
        const waitInput = {
            iteration: 8,
            subAgents: [{ orchId: "agent-1", sessionId: "child-session-1", task: "watch", status: "running" }],
            waitingForAgentIds: ["agent-1"],
            activeTimerState: { type: "agent-poll", remainingMs: 30_000, originalDurationMs: 30_000, reason: "waiting for 1 agent(s)", agentIds: ["agent-1"] },
        };
        const h = createHarness({
            inputOverrides: waitInput,
            messages: [
                { atMs: 0, payload: regenCmd({ args: { source: "operator", distill_mode: "deterministic" } }) },
                { atMs: 1, payload: { prompt: "P", clientMessageIds: ["p"] } },
                { atMs: 2, payload: { cancelPending: ["p"] } },
            ],
        });
        await h.run();
        const flip = h.state.continueAsNew?.input;
        expect(flip?.transcriptEpoch, "the flip must continue-as-new").toBe(1);
        expect(flip.waitingForAgentIds ?? null).toBeNull();

        const next = createHarness({ inputOverrides: { ...flip } });
        await next.run({ resumeWith: { type: "completed", content: "grounded." } });
        expect(next.state.runTurnCall, "the grounding turn dispatched").toBeTruthy();
    });

    it("llm mode (default): spawn → poll → collect → flip, distiller provenance on the boundary", async () => {
        const h = createHarness({
            distillerPlan: ["running", "completed"],
            inputOverrides: { iteration: 8 },
            messages: [{ atMs: 0, payload: regenCmd() }],
        });
        const result = await h.run();

        expect(h.state.archiveCalls).toHaveLength(1);
        expect(h.state.spawnCalls).toHaveLength(1);
        expect(h.state.checkCalls.length).toBeGreaterThanOrEqual(2); // running, then completed
        expect(h.state.collectCalls).toHaveLength(1);
        expect(h.state.collectCalls[0].distillerSessionId).toBe("distiller-svc-1");
        expect(h.state.distillCalls, "deterministic path must not run").toHaveLength(0);
        expect(h.state.cancelCalls).toHaveLength(0);

        const input = h.state.continueAsNew?.input;
        expect(input?.transcriptEpoch).toBe(1);
        expect(String(input?.prompt)).toContain("llm mission");
        expect(input?.pendingEpochCommit).toMatchObject({
            distillMode: "llm",
            distillerModel: "cluster-default",
            distillerSessionId: "distiller-svc-1",
        });
        expect(result.done).toBe(true);
    });

    it("llm mode: a failed distiller session cancels and falls back deterministically", async () => {
        const h = createHarness({
            distillerPlan: ["failed"],
            inputOverrides: { iteration: 8 },
            messages: [{ atMs: 0, payload: regenCmd() }],
        });
        await h.run();
        expect(h.state.spawnCalls).toHaveLength(1);
        expect(h.state.cancelCalls).toHaveLength(1);
        expect(h.state.distillCalls, "deterministic fallback runs").toHaveLength(1);
        const input = h.state.continueAsNew?.input;
        expect(input?.transcriptEpoch).toBe(1);
        expect(input?.pendingEpochCommit?.distillMode).toBe("deterministic");
        // The flip still happened — a broken distiller never blocks the regen.
        expect(eventsOfType(h.state, "session.regenerate_failed")).toHaveLength(0);
    });

    it("llm mode: the 5-minute deadline cancels a hung distiller and falls back", async () => {
        // A hung distillation legitimately spans continue-as-news (the poll
        // loop hits the per-execution iteration cap; state.regen rides the CAN
        // input). Drive the CAN chain like the runtime does, carrying virtual
        // time forward, until the flip lands.
        const totals = { checks: 0, cancels: 0, distills: 0 };
        let overrides = { iteration: 8 };
        let messages = [{ atMs: 0, payload: regenCmd() }];
        let nowMs = 0;
        let flipInput = null;
        for (let hop = 0; hop < 16 && !flipInput; hop++) {
            const h = createHarness({ distillerPlan: ["running"], inputOverrides: overrides, messages, startNowMs: nowMs });
            await h.run();
            totals.checks += h.state.checkCalls.length;
            totals.cancels += h.state.cancelCalls.length;
            totals.distills += h.state.distillCalls.length;
            nowMs = h.state.nowMs;
            const can = h.state.continueAsNew;
            expect(can, "each execution must end in a CAN while the pipeline is pending").toBeTruthy();
            if (can.input.transcriptEpoch === 1) { flipInput = can.input; break; }
            overrides = { ...can.input };
            messages = [];
        }
        expect(flipInput, "the deadline must eventually flip via the fallback").toBeTruthy();
        expect(totals.checks).toBeGreaterThanOrEqual(2);
        expect(totals.cancels).toBe(1);
        expect(totals.distills).toBe(1);
        expect(flipInput.pendingEpochCommit?.distillMode).toBe("deterministic");
    });

    it("cancel_regen mid-distilling cancels the distiller service session (no orphan leak)", async () => {
        const h = createHarness({
            distillerPlan: ["running"], // parked in distilling when the cancel lands
            inputOverrides: { iteration: 8 },
            messages: [
                { atMs: 0, payload: regenCmd() },
                // atMs 5000: past the ~30ms of pre-distilling drain sweeps
                // (NON_BLOCKING_TIMER_MS=10), so it only lands once the pipeline
                // is parked in the distilling 10s poll.
                { atMs: 5000, payload: { type: "cmd", cmd: "cancel_regen", id: "cancel-1" } },
            ],
        });
        await h.run();
        // The distiller was spawned, then cancelled on teardown — never left live.
        expect(h.state.spawnCalls).toHaveLength(1);
        expect(h.state.cancelCalls, "teardown cancels the in-flight distiller").toHaveLength(1);
        expect(h.state.continueAsNew?.input?.transcriptEpoch ?? 0, "no flip").toBe(0);
    });

    it("regenerate is refused while a flip's rebirth is unproven (epoch_unsettled)", async () => {
        const h = createHarness({
            inputOverrides: { iteration: 8, transcriptEpoch: 1, epochStartPending: true, epochStartIteration: 8 },
            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "operator", force: true } }) }],
        });
        await h.run();
        const refused = eventsOfType(h.state, "session.regenerate_refused");
        expect(refused[0]?.data.reason, "force cannot bypass the hard gate").toBe("epoch_unsettled");
        expect(h.state.archiveCalls, "pipeline never started").toHaveLength(0);
    });

    it("owner-sender gate: a non-owner tool trigger on a shared session is refused", async () => {
        const h = createHarness({
            inputOverrides: { iteration: 8, multiWriter: true, observedSenderKeys: ["user:a", "user:b"] },
            messages: [{
                atMs: 0,
                payload: regenCmd({
                    args: { source: "tool" },
                    sender: { kind: "user", provider: "github", subject: "mallory-123", relation: "collaborator", display: "Mallory" },
                }),
            }],
        });
        const r = await h.run();
        expect(r.done || r.blocked).toBe(true);
        const refused = eventsOfType(h.state, "session.regenerate_refused");
        expect(refused).toHaveLength(1);
        expect(refused[0].data.reason).toBe("not_owner");
    });

    it("parent-of gate: a forged parent trigger is refused; the real parent is accepted", async () => {
        const forged = createHarness({
            inputOverrides: { iteration: 8, parentSessionId: "real-parent" },
            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "parent" }, requestedBy: "impostor" }) }],
        });
        const fr = await forged.run();
        expect(fr.done || fr.blocked).toBe(true);
        expect(eventsOfType(forged.state, "session.regenerate_refused")[0].data.reason).toBe("not_parent");

        const real = createHarness({
            inputOverrides: { iteration: 8, parentSessionId: "real-parent" },
            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "parent", distill_mode: "deterministic" }, requestedBy: "real-parent" }) }],
        });
        await real.run();
        expect(real.state.continueAsNew?.input?.transcriptEpoch).toBe(1);
    });

    it("the new execution emits the boundary before any turn, then proves the rebirth", async () => {
        const h = createHarness({
            inputOverrides: {
                iteration: 8,
                transcriptEpoch: 1,
                epochStartPending: true,
                epochStartIteration: 8,
                prompt: "[CONTEXT REGENERATED] mission…",
                bootstrapPrompt: true,
                pendingEpochCommit: {
                    fromEpoch: 0, toEpoch: 1, attemptId: "regen-attempt-1", trigger: "operator",
                    archiveMs: 12, distillMs: 34,
                },
            },
        });
        await h.run({ resumeWith: { type: "completed", content: "grounded." } });

        // Boundary first — before the grounding turn was dispatched.
        expect(h.state.boundaryCommits).toHaveLength(1);
        expect(h.state.boundaryCommits[0].commit.toEpoch).toBe(1);
        expect(h.state.runTurnCall, "the grounding turn dispatched").toBeTruthy();
        expect(h.state.runTurnCall.opts.transcriptEpoch).toBe(1);
        expect(h.state.runTurnCall.opts.epochStart).toBe(true);

        // Rebirth proven: session.regenerated recorded with the attempt stats.
        expect(h.state.regeneratedRecords).toHaveLength(1);
        expect(h.state.regeneratedRecords[0].payload.epoch).toBe(1);
        expect(h.state.regeneratedRecords[0].payload.attemptId).toBe("regen-attempt-1");
        expect(h.state.continueAsNew?.input?.epochStartPending ?? undefined).not.toBe(true);
    });

    // Item 17 (plan rev 5 §3b, rev 6 §3c): only the current handler's explicit "llm" mark reaches a model, for every identity.
    // The orchestration generator is the real one; its runRegenDistill effect runs the real activity function
    // (regen-worker runRegenDistill) with the LLM distiller on, the deployment-wide restriction off and an eligible
    // provider. Only the Copilot client the in-process distiller opens is a stand-in (it records each send).
    describe("item 17: a deterministic request never reaches a model in process, for every identity", () => {
        const ALICE = { provider: "test", subject: "alice" };
        const IDS = { "ida-child": { identity: "user", mode: "user", provider: "test", subject: "alice", rootSessionId: "ida-root" },
            "m-alice": { identity: "default", mode: "default", provider: null, subject: null, rootSessionId: "m-alice" },
            "rd-root": { identity: "reader", mode: "default", provider: null, subject: null, rootSessionId: "rd-root" } };
        const catalog = {
            getSessionIdentity: async (id) => IDS[id] ?? null,
            getSession: async (id) => (IDS[id] ? { sessionId: id, owner: ALICE, isSystem: false } : null),
            getSessionEvents: async () => [], getSessionEventsBefore: async () => [], getDescendantSessionIds: async () => [],
            providers: { lookupUserId: async () => 4101, listProviders: async () => [{ name: "azure-openai", usableByMe: true }], allCredentials: async () => [] },
        };
        async function realDistill(sends, outputs, opened) {
            const { runRegenDistill } = await import("../../src/regen-worker.ts");
            const files = new Map();
            return async (effect) => outputs[outputs.push(await runRegenDistill({
                catalog,
                artifactStore: { listArtifacts: async () => [], uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
                    downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }) },
                resolveModelOptions: (ref) => (ref ? { model: ref.slice(ref.indexOf(":") + 1), providerId: ref.slice(0, ref.indexOf(":")), provider: { type: "openai", baseUrl: "https://x.invalid" } } : null),
                resolveSdkVersion: () => "v1",
                createCopilotClient: () => ({ start: async () => {}, stop: async () => {}, deleteSession: async () => {},
                    createSession: async (opts) => { opened.push(opts.model); const h = {};
                        return { id: "eph", on: (n, f) => { h[n] = f; }, send: async () => { sends.push(opts.model); h["assistant.message"]?.({ data: { content: JSON.stringify({ mission: "m" }) } }); h["session.idle"]?.(); } }; } }),
                trace() {},
            }, { sessionId: effect.sessionId, epoch: effect.epoch, attemptId: effect.attemptId, ...(effect.opts ?? {}) })) - 1];
        }
        const withLlm = () => {
            const saved = { l: process.env.PILOTSWARM_REGEN_LLM_DISTILLER, d: process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY };
            process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
            delete process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY;
            return () => {
                if (saved.l === undefined) delete process.env.PILOTSWARM_REGEN_LLM_DISTILLER; else process.env.PILOTSWARM_REGEN_LLM_DISTILLER = saved.l;
                if (saved.d !== undefined) process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY = saved.d;
            };
        };
        const cases = [
            // [label, request args, harness extras, expected spawns, expected in-process sends, expected distill mark]
            ["deterministic request", { distill_mode: "deterministic" }, {}, 0, 0, "deterministic"],
            ["llm request, spawn found no model (fallback)", {}, { spawnResult: { fallback: "no-model" } }, 1, 1, "llm"],
            ["llm request, spawned distiller failed (fallback)", {}, { distillerPlan: ["failed"] }, 1, 1, "llm"],
            // A 1.0.88 execution (frozen, unchanged) sends no mark. Its deterministic request, and its llm request's fallback
            // after the spawn activity refused the unmarked input (what runRegenSpawnDistiller answers, REGEN-ID-11), are
            // deterministic: no send.
            ["frozen 1.0.88 handler, deterministic request", { distill_mode: "deterministic" }, { frozenHandler: "1.0.88" }, 0, 0, undefined],
            ["frozen 1.0.88 handler, llm request, unmarked spawn refused (fallback)", {}, { frozenHandler: "1.0.88", spawnResult: { fallback: "unmarked" } }, 1, 0, undefined],
        ];
        for (const sessionId of Object.keys(IDS)) {
            for (const [label, args, extras, spawns, sends, mark] of cases) {
                it(`${sessionId}: ${label}`, async () => {
                    const restore = withLlm();
                    try {
                        const sent = [];
                        const opened = [];
                        const outputs = [];
                        const h = createHarness({ inputOverrides: { sessionId, iteration: 8 }, onDistill: await realDistill(sent, outputs, opened), ...extras,
                            messages: [{ atMs: 0, payload: regenCmd({ args: { source: "operator", distillerModel: "azure-openai:distill-1", ...args } }) }] });
                        await h.run();
                        expect(h.state.spawnCalls, "spawned distillers").toHaveLength(spawns);
                        expect(h.state.distillCalls, "in-process distill runs").toHaveLength(1);
                        expect(h.state.distillCalls[0].opts?.requestedMode, "the mark the handler schedules").toBe(mark);
                        if (spawns) expect(h.state.spawnCalls[0].opts?.requestedMode, "the spawn's mark").toBe(mark);
                        expect(opened, "provider sessions opened").toEqual(sends ? ["distill-1"] : []);
                        expect(sent, "provider sends, counted at send()").toEqual(sends ? ["distill-1"] : []);
                        expect(outputs.map((o) => o.distillerModel), "the in-process outcome").toEqual([sends ? "azure-openai:distill-1" : "(deterministic)"]);
                        expect(h.state.continueAsNew, "the regeneration still flips").toBeTruthy();
                    } finally { restore(); }
                });
            }
        }
    });

    // ── Recorded 1.0.89 regeneration histories (item 17, row17-replay) ────────────────────────────────────────────
    // test/fixtures/session-1-0-89-regen-history.json was recorded by this harness from the 1.0.89 generator as
    // deployed (packages/sdk/src/orchestration at 9ea21a35b1a94d2e7a71ec9eaa3c1a981cb8de36): each durable call and its
    // completion, up to a regeneration activity that was scheduled and not yet completed — the state of an in-flight
    // 1.0.89 session when a new worker takes it over. Record again with:
    //   RECORD_SESSION_REGEN_HISTORY=<file> RECORD_COMMIT=<sha> npx vitest run test/local/session-regen-orchestration.test.js -t "records"
    const RECORDED = new URL("../fixtures/session-1-0-89-regen-history.json", import.meta.url);
    const SCENARIOS = [
        { name: "deterministic-request", args: { source: "operator", distill_mode: "deterministic" }, stopAt: "runRegenDistill" },
        { name: "llm-request", args: { source: "operator" }, stopAt: "runRegenSpawnDistiller" },
    ];

    it.skipIf(!process.env.RECORD_SESSION_REGEN_HISTORY)("records the live generator's regeneration histories", async () => {
        const { readFileSync, writeFileSync } = await import("node:fs");
        const { createHash } = await import("node:crypto");
        const { CURRENT_ORCHESTRATION_VERSION } = await import("../../src/orchestration.ts");
        const histories = [];
        for (const scenario of SCENARIOS) {
            const events = [];
            const h = createHarness({ inputOverrides: { iteration: 8 }, record: events, stopAt: (call) => call?.effect === scenario.stopAt,
                messages: [{ atMs: 0, payload: regenCmd({ args: scenario.args }) }] });
            const out = await h.run();
            expect(out.stoppedAt?.effect, scenario.name).toBe(scenario.stopAt);
            histories.push({ scenario: scenario.name, version: CURRENT_ORCHESTRATION_VERSION, events });
        }
        const lifecycle = readFileSync(new URL("../../src/orchestration/lifecycle.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
        writeFileSync(process.env.RECORD_SESSION_REGEN_HISTORY, JSON.stringify({
            sources: [{ commit: process.env.RECORD_COMMIT ?? "unknown", version: CURRENT_ORCHESTRATION_VERSION,
                lifecycleSha256: createHash("sha256").update(lifecycle).digest("hex") }],
            histories,
        }, null, 2) + "\n");
    });

    describe("item 17: a recorded 1.0.89 regeneration replays on the new worker and completes without a model", () => {
        const ALICE = { provider: "test", subject: "alice" };
        const IDS = { "ida-child": { identity: "user", mode: "user", provider: "test", subject: "alice", rootSessionId: "ida-root" },
            "m-alice": { identity: "default", mode: "default", provider: null, subject: null, rootSessionId: "m-alice" },
            "rd-root": { identity: "reader", mode: "default", provider: null, subject: null, rootSessionId: "rd-root" } };
        /** The recorded session ("regen-session") as each identity, with an eligible provider; every provider read is counted. */
        const catalogAs = (who, reads) => ({
            getSessionIdentity: async () => IDS[who],
            getSession: async () => { reads.getSession += 1; return { sessionId: "regen-session", owner: ALICE, isSystem: false }; },
            getSessionEvents: async () => [], getSessionEventsBefore: async () => [], getDescendantSessionIds: async () => [],
            createSession: async () => { reads.createSession += 1; throw new Error("no distiller may be created"); },
            providers: { lookupUserId: async () => { reads.providers += 1; return 4101; },
                listProviders: async () => { reads.providers += 1; return [{ name: "azure-openai", usableByMe: true }]; }, allCredentials: async () => [] },
        });

        it("the recording is the deployed 1.0.89 generator's", async () => {
            const { readFileSync } = await import("node:fs");
            const data = JSON.parse(readFileSync(RECORDED, "utf8"));
            expect(data.sources).toEqual([{ commit: "9ea21a35b1a94d2e7a71ec9eaa3c1a981cb8de36", version: "1.0.89",
                lifecycleSha256: "6555a168ee8e3bd6ff0d93d7f40da50e761eb6ac2cbe82b34672109e71956751" }]);
            expect(data.histories.map((h) => [h.scenario, h.version, h.events.at(-1).call.effect, "reply" in h.events.at(-1)]))
                .toEqual([["deterministic-request", "1.0.89", "runRegenDistill", false], ["llm-request", "1.0.89", "runRegenSpawnDistiller", false]]);
            for (const h of data.histories) expect(JSON.stringify(h.events.at(-1).call), h.scenario).not.toContain("requestedMode");
        });

        for (const scenario of SCENARIOS) {
            for (const who of Object.keys(IDS)) {
                it(`${who}: the recorded ${scenario.name} replays on 1.0.89 with an identical schedule, then distills deterministically with zero model sends`, async () => {
                    const { readFileSync } = await import("node:fs");
                    const history = JSON.parse(readFileSync(RECORDED, "utf8")).histories.find((h) => h.scenario === scenario.name);
                    const { DURABLE_SESSION_ORCHESTRATION_REGISTRY, DURABLE_SESSION_LATEST_VERSION } = await import("../../src/orchestration-registry.ts");
                    const { handler } = DURABLE_SESSION_ORCHESTRATION_REGISTRY.find((entry) => entry.version === history.version);
                    const { runRegenDistill } = await import("../../src/regen-worker.ts");
                    const { registerActivities } = await import("../../src/session-proxy.ts");
                    const saved = { l: process.env.PILOTSWARM_REGEN_LLM_DISTILLER, d: process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY };
                    process.env.PILOTSWARM_REGEN_LLM_DISTILLER = "1";
                    delete process.env.PILOTSWARM_REGEN_DETERMINISTIC_ONLY;
                    try {
                        const reads = { getSession: 0, providers: 0, createSession: 0 };
                        const opened = [];
                        const sends = [];
                        const outputs = [];
                        const files = new Map();
                        const artifactStore = { listArtifacts: async () => [], uploadArtifact: async (sid, name, body) => { files.set(`${sid}/${name}`, body); },
                            downloadArtifact: async (sid, name) => ({ body: files.get(`${sid}/${name}`) }) };
                        const catalog = catalogAs(who, reads);
                        const options = (ref) => ({ model: (ref ?? "azure-openai:distill-1").split(":")[1], providerId: "azure-openai", provider: { type: "openai", baseUrl: "https://x.invalid" } });
                        // The new worker's activities: the in-process distill and the spawn, each the real function.
                        const onDistill = async (effect) => {
                            const out = await runRegenDistill({ catalog, artifactStore, resolveModelOptions: options, resolveSdkVersion: () => "v1",
                                createCopilotClient: () => ({ start: async () => {}, stop: async () => {}, deleteSession: async () => {},
                                    createSession: async (o) => { opened.push(o.model); const hs = {};
                                        return { id: "eph", on: (n, f) => { hs[n] = f; }, send: async () => { sends.push(o.model); hs["assistant.message"]?.({ data: { content: JSON.stringify({ mission: "m" }) } }); hs["session.idle"]?.(); } }; } }),
                                trace() {} }, { sessionId: effect.sessionId, epoch: effect.epoch, attemptId: effect.attemptId, ...(effect.opts ?? {}) });
                            outputs.push(out);
                            return out;
                        };
                        const handlers = new Map();
                        const args = [{ registerActivity: (name, f) => handlers.set(name, f) }, { resolveModelSessionOptions: options }, null, undefined, catalog, undefined, "postgres://unused"];
                        args[15] = artifactStore;
                        registerActivities(...args);
                        const spawned = [];
                        const onSpawn = async (effect) => {
                            const out = await handlers.get("runRegenSpawnDistiller")({ traceInfo() {}, traceWarn() {} },
                                { sessionId: effect.sessionId, epoch: effect.epoch, attemptId: effect.attemptId, ...(effect.opts ?? {}) });
                            spawned.push(out);
                            return out;
                        };
                        const h = createHarness({ handlerFn: handler, replay: history.events, onDistill, onSpawn, inputOverrides: { iteration: 8 } });
                        await h.run();
                        expect(h.state.replayed, "every recorded event replayed").toBe(history.events.length);
                        if (scenario.stopAt === "runRegenSpawnDistiller") {
                            expect(spawned, "the unmarked spawn is refused before any read").toEqual([{ fallback: "unmarked" }]);
                        }
                        expect(outputs.map((o) => o.distillerModel), "the deterministic package").toEqual(["(deterministic)"]);
                        expect(opened, "no model session").toEqual([]);
                        expect(sends, "zero model sends").toEqual([]);
                        expect(reads.providers + reads.createSession, "no eligibility read, no distiller created").toBe(0);
                        expect(h.state.continueAsNew?.version, "the flip moves the session to the latest handler").toBe(DURABLE_SESSION_LATEST_VERSION);
                    } finally {
                        for (const [k, v] of [["PILOTSWARM_REGEN_LLM_DISTILLER", saved.l], ["PILOTSWARM_REGEN_DETERMINISTIC_ONLY", saved.d]]) {
                            if (v === undefined) delete process.env[k]; else process.env[k] = v;
                        }
                    }
                });
            }
        }
    });
});

