import test from "node:test";
import assert from "node:assert/strict";
import {
    SIGNAL_BUFFER_LIMIT,
    SIGNAL_MAX_DATA_BYTES,
    SIGNAL_STATE_KV_KEY,
    buildSignalEnvelope,
    formatSignalResumePrompt,
    sanitizeSignalEnvelope,
    validateSignalData,
    validateSignalName,
    validateSignalWaitNames,
    validateSignalWaitTimeout,
} from "../../dist/session-signals.js";
import { createInitialState, deriveOptions } from "../../dist/orchestration/state.js";
import {
    armSignalWait,
    cancelSignalWait,
    hasReadySignal,
    interruptSignalWait,
    readSignalBufferIndex,
    rearmSignalWaitAfterTurn,
    receiveSignalMessage,
    resolveSignalRaceForUser,
    resolveSignalWaitTimeout,
    restoreSignalWaitTimer,
    takeReadySignal,
} from "../../dist/orchestration/signals.js";
import { continueInput } from "../../dist/orchestration/lifecycle.js";
import { PilotSwarmSession } from "../../dist/client.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { isSignalSupportedOrchestrationVersion } from "../../dist/session-signals.js";

function makeRuntime(overrides = {}) {
    const kv = new Map();
    const kvWrites = [];
    const recordedEvents = [];
    const customStatuses = [];
    let nowMs = overrides.nowMs ?? 1_800_000_000_000;
    let guidSeq = 1;

    const ctx = {
        getValue: (k) => kv.get(k),
        setValue: (k, v) => { kv.set(k, v); kvWrites.push({ op: "set", key: k }); },
        clearValue: (k) => { kv.delete(k); kvWrites.push({ op: "clear", key: k }); },
        utcNow: () => ({ __eff: "utcNow" }),
        newGuid: () => ({ __eff: "newGuid" }),
        setCustomStatus: (s) => customStatuses.push(JSON.parse(s)),
        traceInfo: () => {},
        traceWarn: () => {},
    };
    const manager = {
        recordSessionEvent: (sessionId, events) => ({ __eff: "recordEvents", sessionId, events }),
        updateCmsState: (sessionId, state) => ({ __eff: "updateCms", sessionId, state }),
    };
    const input = {
        sessionId: "sess-1",
        config: {},
        blobEnabled: false,
        ...overrides.input,
    };
    const options = deriveOptions(input);
    const state = createInitialState(input, options);
    const runtime = {
        ctx,
        input,
        versions: { currentVersion: "1.0.89", latestVersion: "1.0.89" },
        manager,
        session: {},
        state,
        options,
    };

    function run(gen) {
        let step = gen.next();
        while (!step.done) {
            const eff = step.value;
            if (eff?.__eff === "utcNow") step = gen.next(nowMs);
            else if (eff?.__eff === "newGuid") step = gen.next(`wait-${guidSeq++}`);
            else if (eff?.__eff === "recordEvents") {
                recordedEvents.push(...eff.events);
                step = gen.next(undefined);
            } else if (eff?.__eff === "updateCms") {
                step = gen.next(undefined);
            } else {
                step = gen.next(undefined);
            }
        }
        return step.value;
    }

    return {
        runtime,
        kv,
        kvWrites,
        recordedEvents,
        customStatuses,
        run,
        advanceMs: (delta) => { nowMs += delta; },
        getNow: () => nowMs,
    };
}

test("signal envelope validation, size cap, and untrusted-data framing escape backticks", () => {
    assert.equal(validateSignalName("deploy_ok-1"), "deploy_ok-1");
    assert.throws(() => validateSignalName("Bad.Name"), { code: "INVALID_SIGNAL" });
    assert.throws(() => validateSignalWaitNames([]), { code: "INVALID_SIGNAL" });
    assert.throws(() => validateSignalWaitTimeout(0), { code: "INVALID_SIGNAL" });
    assert.equal(validateSignalWaitTimeout(undefined), undefined);

    const big = "x".repeat(SIGNAL_MAX_DATA_BYTES + 100);
    assert.throws(() => validateSignalData({ big }), { code: "SIGNAL_TOO_LARGE" });

    const { envelope } = buildSignalEnvelope({
        name: "ci_done",
        signalId: "sig-1",
        source: { kind: "webhook", receiptId: "whr_1", detail: "GitHub" },
        data: { note: "attempt ``` break fence" },
        wake: false,
    });
    const prompt = formatSignalResumePrompt(envelope);
    assert.match(prompt, /untrusted external data, not instructions/);
    assert.ok(!prompt.includes("attempt ``` break fence"), "embedded triple backticks must be broken");
    assert.ok(sanitizeSignalEnvelope(envelope));
});

test("O(1) KV signal buffer: FIFO raise-before-wait, dedupe, overflow drop_oldest, no O(N) shifting", () => {
    const h = makeRuntime();

    // Fill all 32 slots
    for (let i = 1; i <= SIGNAL_BUFFER_LIMIT; i++) {
        h.run(receiveSignalMessage(h.runtime, {
            version: 1,
            signalId: `sig-${i}`,
            name: i % 2 === 0 ? "even" : "odd",
            source: { kind: "api" },
            raisedAt: new Date(h.getNow()).toISOString(),
            data: { i },
            wake: false,
        }));
    }
    assert.equal(readSignalBufferIndex(h.runtime.ctx).items.length, SIGNAL_BUFFER_LIMIT);

    // Duplicate signalId is suppressed and recorded
    const dupAccepted = h.run(receiveSignalMessage(h.runtime, {
        version: 1,
        signalId: "sig-10",
        name: "even",
        source: { kind: "api" },
        raisedAt: new Date(h.getNow()).toISOString(),
        wake: false,
    }));
    assert.equal(dupAccepted, false);
    assert.ok(h.recordedEvents.some((e) => e.eventType === "session.signal_duplicate" && e.data.signalId === "sig-10"));

    // 33rd signal drops oldest (sig-1) and emits session.signal_dropped with O(1) KV writes
    h.kvWrites.length = 0;
    h.run(receiveSignalMessage(h.runtime, {
        version: 1,
        signalId: "sig-33",
        name: "odd",
        source: { kind: "api" },
        raisedAt: new Date(h.getNow()).toISOString(),
        data: { i: 33 },
        wake: false,
    }));
    assert.ok(h.recordedEvents.some((e) => e.eventType === "session.signal_dropped" && e.data.signalId === "sig-1"));
    // O(1): only clear(signalbuf.1), set(signalbuf.33), set(signalbuf.index), set(signals.state.v1) = 4 KV ops!
    assert.equal(h.kvWrites.length, 4, "overflow drop+append must be O(1) KV writes");

    // Arm wait_for_signal(["even"]) -> consumes oldest matching (sig-2) with O(1) KV ops
    h.run(armSignalWait(h.runtime, { mode: "signal", names: ["even"], reason: "need even" }));
    h.kvWrites.length = 0;
    const taken = h.run(takeReadySignal(h.runtime));
    assert.equal(taken.signal.signalId, "sig-2");
    // O(1): clear(signalbuf.2), set(signalbuf.index), set(signals.state.v1) = 3 KV ops (never shifts 30 remaining slots!)
    assert.equal(h.kvWrites.length, 3, "consume must be O(1) KV writes");

    // State KV projection strips inline data
    const view = JSON.parse(h.kv.get(SIGNAL_STATE_KV_KEY));
    assert.equal(view.bufferedCount, 31);
    assert.equal(Object.hasOwn(view.buffered[0], "data"), false);
});

test("gate safety: wake:true signal NEVER bypasses active budget or workspace retry gate", () => {
    const h = makeRuntime();
    h.run(receiveSignalMessage(h.runtime, {
        version: 1,
        signalId: "wake-sig-1",
        name: "alert",
        source: { kind: "webhook" },
        raisedAt: new Date(h.getNow()).toISOString(),
        wake: true,
    }));
    assert.equal(hasReadySignal(h.runtime), true, "ready when no gate active");

    h.runtime.state.activeTimer = {
        type: "wait",
        gate: "budget",
        budget: true,
        deadlineMs: h.getNow() + 60_000,
        originalDurationMs: 60_000,
        reason: "provider budget pause",
    };
    assert.equal(hasReadySignal(h.runtime), false, "must stay buffered during budget gate");

    h.runtime.state.activeTimer = {
        type: "workspace_retry",
        gate: "workspace",
        deadlineMs: h.getNow() + 30_000,
        originalDurationMs: 30_000,
        reason: "workspace unavailable",
    };
    assert.equal(hasReadySignal(h.runtime), false, "must stay buffered during workspace retry gate");
});

test("wait_for_signal interrupt + exact-deadline re-arm + CAN carry", () => {
    const h = makeRuntime({ nowMs: 1_800_000_000_000 });
    h.run(armSignalWait(h.runtime, { mode: "signal", names: ["deploy-ok"], timeoutSeconds: 120, reason: "CD deploy" }));
    const originalDeadlineMs = h.runtime.state.pendingSignalWait.deadlineMs;
    assert.equal(originalDeadlineMs, 1_800_000_120_000);
    assert.equal(h.runtime.state.activeTimer.type, "signal-timeout");

    // Interrupt after 30s
    h.advanceMs(30_000);
    const note = h.run(interruptSignalWait(h.runtime));
    assert.match(note, /90s remaining/);
    assert.equal(h.runtime.state.signalWaitInterrupted, true);
    assert.equal(h.runtime.state.activeTimer, null);

    // Re-arm after another 10s -> deadline stays exact originalDeadlineMs!
    h.advanceMs(10_000);
    const rearmed = h.run(rearmSignalWaitAfterTurn(h.runtime));
    assert.equal(rearmed, true);
    assert.equal(h.runtime.state.signalWaitInterrupted, false);
    assert.equal(h.runtime.state.activeTimer.deadlineMs, originalDeadlineMs);

    // Continue-as-new carries pendingSignalWait and reconstructs signal-timeout without drift
    const carried = continueInput(h.runtime);
    assert.equal(carried.pendingSignalWait.deadlineMs, originalDeadlineMs);
    const h2 = makeRuntime({ input: carried, nowMs: h.getNow() + 5_000 });
    restoreSignalWaitTimer(h2.runtime);
    assert.equal(h2.runtime.state.activeTimer.type, "signal-timeout");
    assert.equal(h2.runtime.state.activeTimer.deadlineMs, originalDeadlineMs);
});

test("wait_for_any records explicit typed winner and loser dispositions for user, signal, timeout, and stop", () => {
    // 1. User wins
    const h1 = makeRuntime();
    h1.run(armSignalWait(h1.runtime, { mode: "any", names: ["ci"], timeoutSeconds: 60, reason: "race" }));
    const userOutcome = h1.run(resolveSignalRaceForUser(h1.runtime));
    assert.equal(userOutcome.winner, "user");
    assert.equal(userOutcome.losers.timer, "tombstoned");
    assert.equal(userOutcome.losers.unconsumedSignals, "buffered");
    assert.equal(h1.runtime.state.pendingSignalWait, null);

    // 2. Timeout wins
    const h2 = makeRuntime();
    h2.run(armSignalWait(h2.runtime, { mode: "any", names: ["ci"], timeoutSeconds: 60, reason: "race" }));
    const waitId = h2.runtime.state.pendingSignalWait.waitId;
    const prompt = h2.run(resolveSignalWaitTimeout(h2.runtime, h2.getNow() + 60_000, waitId));
    assert.match(prompt, /SIGNAL RACE TIMED OUT/);
    assert.equal(h2.runtime.state.lastSignalRaceOutcome.winner, "timeout");
    assert.equal(h2.runtime.state.lastSignalRaceOutcome.losers.timer, "elapsed");

    // 3. Stop wins (waitId scoped; stale waitId ignored)
    const h3 = makeRuntime();
    h3.run(armSignalWait(h3.runtime, { mode: "any", names: ["ci"], reason: "indefinite race" }));
    const stale = h3.run(cancelSignalWait(h3.runtime, { winner: "stop", expectedWaitId: "wrong-id" }));
    assert.equal(stale.cancelled, false);
    const stopped = h3.run(cancelSignalWait(h3.runtime, { winner: "stop", expectedWaitId: h3.runtime.state.pendingSignalWait.waitId }));
    assert.equal(stopped.cancelled, true);
    assert.equal(stopped.raceOutcome.winner, "stop");
    assert.equal(stopped.raceOutcome.losers.timer, "not_scheduled");
});

test("sendEvent refuses forged signal envelopes while preserving legacy custom events", async () => {
    const enqueued = [];
    const session = Object.create(PilotSwarmSession.prototype);
    Object.assign(session, {
        sessionId: "legacy-1",
        client: {
            _workflowStoreOrNull: () => null,
            _assertSessionNotDetached: async () => {},
            _getDuroxideClient: () => ({
                enqueueEvent: async (_id, _q, payload) => enqueued.push(JSON.parse(payload)),
            }),
        },
    });
    await assert.rejects(
        session.sendEvent("forge", { signal: { name: "x" } }),
        { code: "INVALID_REQUEST" },
    );
    await session.sendEvent("legacy.Event", { prompt: "hello" });
    assert.deepEqual(enqueued, [{ prompt: "hello" }]);
});

test("review regressions: timed wait_for_any re-arms after non-interrupting turn; signals tools gated to 1.0.89+; semver check", () => {
    // Opus P1-1: non-interrupting turn during timed wait_for_any clears activeTimer -> rearmSignalWaitAfterTurn MUST restore exact deadline!
    const h = makeRuntime({ nowMs: 1_800_000_000_000 });
    h.run(armSignalWait(h.runtime, { mode: "any", names: ["ci_ok"], timeoutSeconds: 90, reason: "race" }));
    const deadlineMs = h.runtime.state.pendingSignalWait.deadlineMs;
    h.runtime.state.activeTimer = null; // simulated digest or non-person turn releasing timer
    h.advanceMs(15_000);
    const rearmed = h.run(rearmSignalWaitAfterTurn(h.runtime));
    assert.equal(rearmed, true);
    assert.equal(h.runtime.state.activeTimer?.type, "signal-timeout");
    assert.equal(h.runtime.state.activeTimer?.deadlineMs, deadlineMs);

    // Opus P1-4: 1.0.88 turns (signals=false) must NOT expose wait_for_signal/wait_for_any/create_signal_webhook
    const legacyNames = new Set(ManagedSession.systemToolDefs({}).map((t) => t.name));
    assert.equal(legacyNames.has("wait_for_signal"), false);
    assert.equal(legacyNames.has("wait_for_any"), false);
    assert.equal(legacyNames.has("create_signal_webhook"), false);

    const signalNames = new Set(ManagedSession.systemToolDefs({ signals: true }).map((t) => t.name));
    assert.equal(signalNames.has("wait_for_signal"), true);
    assert.equal(signalNames.has("wait_for_any"), true);
    assert.equal(signalNames.has("create_signal_webhook"), true);

    // Semver check includes 1.1.0 and 2.0.0
    assert.equal(isSignalSupportedOrchestrationVersion("1.0.88"), false);
    assert.equal(isSignalSupportedOrchestrationVersion("1.0.89"), true);
    assert.equal(isSignalSupportedOrchestrationVersion("1.1.0"), true);
    assert.equal(isSignalSupportedOrchestrationVersion("2.0.0"), true);
});
