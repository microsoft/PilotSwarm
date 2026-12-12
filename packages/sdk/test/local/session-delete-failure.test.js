/**
 * Regression suite for issue #193:
 * "Session delete reports 'Session deleted' even when the delete step fails"
 *
 * Verifies:
 *   1. In durableSessionOrchestration_1_0_88 (cancelSession with deleteAfterCancel=true):
 *      - When the session's own deleteSession activity fails, the command response carries
 *        an error (never ok: true / "Session deleted"), customStatus is "failed",
 *        updateCmsState is called with "failed", and orchestrationResult is "failed".
 *      - When both deleteSession(self) and the fallback updateCmsState("failed") throw,
 *        the orchestration still completes cleanly as "failed" with the KV error response
 *        and customStatus.status = "failed" intact.
 *      - When delete command omits commandId and deleteSession(self) fails, no command
 *        response is written, customStatus is "failed", and orchestrationResult is "failed".
 *      - On successful delete, commandResponseKey is written only AFTER deleteSession(self)
 *        succeeds (never prematurely before delete runs).
 *      - Descendant delete failures remain non-fatal when the session's own delete succeeds.
 *      - Non-delete cancel ("cmd: cancel") behavior is unchanged.
 *   2. In the worker "deleteSession" activity (session-proxy.ts):
 *      - Transient PostgreSQL errors are retried via cmsRetryCritical (up to 4 retries at
 *        1 s, 5 s, 15 s, 90 s = 5 attempts total) and succeed if a retry succeeds.
 *      - Persistent transient PostgreSQL errors exhaust all 5 attempts and throw the
 *        original error.
 *      - Non-transient errors fail immediately on attempt 1 without retrying.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { commandResponseKey } from "../../src/types.ts";
import { PilotSwarmClient } from "../../src/client.ts";

let mockSession;
let mockManager;

vi.mock("../../src/session-proxy.js", async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        createSessionProxy: () => mockSession,
        createSessionManagerProxy: () => mockManager,
    };
});

import { registerActivities } from "../../src/session-proxy.ts";
import { durableSessionOrchestration_1_0_88 } from "../../src/orchestration/index.ts";

function createDeleteHarness({
    messages = [],
    descendants = [],
    failSelfDelete = null,
    failDescendantIds = new Set(),
    failCmsUpdate = null,
} = {}) {
    const values = new Map();
    const customStatuses = [];
    const cmsUpdates = [];
    const deletedSessions = [];
    const recordedEvents = [];
    const effectTrace = [];
    const queue = messages.map((msg) => (typeof msg === "string" ? msg : JSON.stringify(msg)));

    mockSession = new Proxy({}, {
        get: (_t, prop) => (...args) => ({ effect: `session.${String(prop)}`, args }),
    });

    mockManager = new Proxy({}, {
        get: (_t, prop) => (...args) => ({ effect: `manager.${String(prop)}`, args }),
    });

    const ctx = {
        traceInfo: () => {},
        traceWarn: () => {},
        setCustomStatus: (raw) => {
            customStatuses.push(typeof raw === "string" ? JSON.parse(raw) : raw);
        },
        getValue: (key) => (values.has(key) ? values.get(key) : null),
        setValue: (key, value) => {
            effectTrace.push({ kind: "setValue", key });
            values.set(key, value);
        },
        clearValue: (key) => values.delete(key),
        utcNow: () => ({ effect: "utcNow" }),
        newGuid: () => ({ effect: "newGuid" }),
        scheduleTimer: (ms) => ({ effect: "scheduleTimer", ms }),
        dequeueEvent: (name) => ({ effect: "dequeueEvent", name }),
        race: (left, right) => ({ effect: "race", left, right }),
        continueAsNewVersioned: (input, version) => ({ effect: "continueAsNew", input, version }),
        hasQueuedEvents: () => queue.length > 0,
    };

    let now = 1_750_000_000_000;
    function resolve(effect) {
        if (!effect || typeof effect !== "object") return undefined;
        switch (effect.effect) {
            case "utcNow":
                effectTrace.push({ kind: "utcNow" });
                return (now += 1_000);
            case "newGuid":
                return "00000000-0000-0000-0000-000000000193";
            case "dequeueEvent":
                if (queue.length > 0) return queue.shift();
                throw new Error("dequeueEvent underflow");
            case "race": {
                const sides = [effect.left, effect.right];
                const deqIdx = sides.findIndex((s) => s?.effect === "dequeueEvent");
                if (deqIdx >= 0 && queue.length > 0) {
                    return { index: deqIdx, value: queue.shift() };
                }
                const timerIdx = sides.findIndex((s) => s?.effect === "scheduleTimer");
                if (timerIdx >= 0) return { index: timerIdx, value: undefined };
                throw new Error("race unresolved");
            }
            case "manager.listChildSessions":
                return JSON.stringify([]);
            case "manager.getDescendantSessionIds":
                effectTrace.push({ kind: "getDescendantSessionIds", sessionId: effect.args[0] });
                return [...descendants];
            case "manager.deleteSession": {
                const [sessionId, reason] = effect.args;
                effectTrace.push({ kind: "deleteSession", sessionId, reason });
                deletedSessions.push({ sessionId, reason });
                if (sessionId === "session-193" && failSelfDelete) {
                    return { throwError: failSelfDelete };
                }
                if (failDescendantIds.has(sessionId)) {
                    return { throwError: new Error(`protected descendant ${sessionId}`) };
                }
                return undefined;
            }
            case "manager.updateCmsState": {
                const [sessionId, state, lastError, waitReason] = effect.args;
                effectTrace.push({ kind: "updateCmsState", sessionId, state, lastError, waitReason });
                cmsUpdates.push({ sessionId, state, lastError, waitReason });
                if (failCmsUpdate) {
                    return { throwError: failCmsUpdate };
                }
                return undefined;
            }
            case "manager.recordSessionEvent": {
                const [sessionId, events] = effect.args;
                effectTrace.push({ kind: "recordSessionEvent", sessionId, events });
                recordedEvents.push({ sessionId, events });
                return undefined;
            }
            case "session.destroy":
                effectTrace.push({ kind: "session.destroy" });
                return undefined;
            default:
                return undefined;
        }
    }

    function run() {
        const gen = durableSessionOrchestration_1_0_88(ctx, {
            sessionId: "session-193",
            config: { model: "gpt-4.1" },
            iteration: 1,
            affinityKey: "affinity-193",
            isSystem: false,
            subAgents: [],
        });

        let step = gen.next();
        for (let guard = 0; !step.done && guard < 100; guard++) {
            const resolved = resolve(step.value);
            if (resolved && typeof resolved === "object" && "throwError" in resolved) {
                step = gen.throw(resolved.throwError);
            } else {
                step = gen.next(resolved);
            }
        }
        if (!step.done) throw new Error("orchestration did not finish within 100 yields");
        return {
            value: step.value,
            values,
            customStatuses,
            cmsUpdates,
            deletedSessions,
            recordedEvents,
            effectTrace,
        };
    }

    return { run };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("issue #193: orchestration cancelSession delete failure reporting", () => {
    it("reports an error command response and ends as failed when self deleteSession fails", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "delete", id: "del-fail-1", args: { reason: "Clean up" } },
            ],
            failSelfDelete: Object.assign(new Error("PG connection refused"), { code: "08006" }),
        });

        const result = harness.run();

        expect(result.value).toBe("failed");
        expect(result.value).not.toBe("deleted");

        const rawResp = result.values.get(commandResponseKey("del-fail-1"));
        expect(rawResp).toBeTruthy();
        const resp = JSON.parse(rawResp);
        expect(resp.id).toBe("del-fail-1");
        expect(resp.cmd).toBe("delete");
        expect(resp.result).toBeUndefined();
        expect(resp.error).toContain("PG connection refused");
        expect(rawResp).not.toContain("Session deleted");

        const finalStatus = result.customStatuses.at(-1);
        expect(finalStatus?.status).toBe("failed");
        expect(finalStatus?.error).toContain("PG connection refused");
        expect(finalStatus?.commandId).toBe("del-fail-1");

        expect(result.cmsUpdates).toContainEqual({
            sessionId: "session-193",
            state: "failed",
            lastError: expect.stringContaining("PG connection refused"),
            waitReason: null,
        });
    });

    it("still ends cleanly as failed with the KV error response when fallback updateCmsState also fails", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "delete", id: "del-fail-2", args: { reason: "Clean up" } },
            ],
            failSelfDelete: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
            failCmsUpdate: Object.assign(new Error("still unreachable"), { code: "ECONNRESET" }),
        });

        const result = harness.run();

        expect(result.value).toBe("failed");
        const resp = JSON.parse(result.values.get(commandResponseKey("del-fail-2")));
        expect(resp.cmd).toBe("delete");
        expect(resp.error).toContain("connection reset");
        expect(resp.result).toBeUndefined();
        expect(result.customStatuses.at(-1)?.status).toBe("failed");
    });

    it("ends as failed and skips command response when delete fails and commandId is omitted", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "delete", args: { reason: "Internal cleanup" } },
            ],
            failSelfDelete: new Error("delete exploded"),
        });

        const result = harness.run();

        expect(result.value).toBe("failed");
        expect(result.customStatuses.at(-1)?.status).toBe("failed");
        expect(result.cmsUpdates).toContainEqual({
            sessionId: "session-193",
            state: "failed",
            lastError: expect.stringContaining("delete exploded"),
            waitReason: null,
        });
        expect(result.recordedEvents.some((e) => e.events.some((ev) => ev.eventType === "session.command_completed"))).toBe(false);
    });

    it("writes the Session deleted command response only after self deleteSession succeeds", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "delete", id: "del-ok-order", args: { reason: "Done" } },
            ],
        });

        const result = harness.run();

        expect(result.value).toBe("deleted");
        const respKey = commandResponseKey("del-ok-order");
        const resp = JSON.parse(result.values.get(respKey));
        expect(resp.cmd).toBe("delete");
        expect(resp.result).toEqual({ ok: true, message: "Session deleted" });
        expect(resp.error).toBeUndefined();

        const selfDeleteIdx = result.effectTrace.findIndex(
            (e) => e.kind === "deleteSession" && e.sessionId === "session-193",
        );
        const setRespIdx = result.effectTrace.findIndex(
            (e) => e.kind === "setValue" && e.key === respKey,
        );
        expect(selfDeleteIdx).toBeGreaterThanOrEqual(0);
        expect(setRespIdx).toBeGreaterThan(selfDeleteIdx);
    });

    it("keeps descendant delete failures non-fatal when self deleteSession succeeds", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "delete", id: "del-desc-1", args: { reason: "Remove tree" } },
            ],
            descendants: ["child-a", "child-b"],
            failDescendantIds: new Set(["child-a"]),
        });

        const result = harness.run();

        expect(result.value).toBe("deleted");
        expect(result.deletedSessions.map((d) => d.sessionId)).toEqual(["child-a", "child-b", "session-193"]);
        const resp = JSON.parse(result.values.get(commandResponseKey("del-desc-1")));
        expect(resp.result).toEqual({ ok: true, message: "Session deleted" });
    });

    it("preserves non-delete cancel behavior unchanged", () => {
        const harness = createDeleteHarness({
            messages: [
                { type: "cmd", cmd: "cancel", id: "cancel-ok-1", args: { reason: "Stop now" } },
            ],
        });

        const result = harness.run();

        expect(result.value).toBe("cancelled");
        expect(result.deletedSessions).toEqual([]);
        const resp = JSON.parse(result.values.get(commandResponseKey("cancel-ok-1")));
        expect(resp.cmd).toBe("cancel");
        expect(resp.result).toEqual({ ok: true, message: "Session cancelled" });
        expect(result.cmsUpdates).toContainEqual({
            sessionId: "session-193",
            state: "cancelled",
            lastError: null,
            waitReason: null,
        });
    });
});

describe("issue #193: deleteSession activity retries transient CMS errors via cmsRetryCritical", () => {
    function captureDeleteSessionActivity() {
        const handlers = new Map();
        const fakeCatalog = {};
        const fakeProvider = {};
        const fakeFactStore = {};
        registerActivities(
            { registerActivity: (name, fn) => handlers.set(name, fn) },
            {},
            null,
            undefined,
            fakeCatalog,
            fakeProvider,
            "postgres://unit-test/db",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            fakeFactStore,
        );
        const handler = handlers.get("deleteSession");
        if (!handler) throw new Error("deleteSession activity was not registered");
        return handler;
    }

    it("retries transient PostgreSQL errors and succeeds when a later attempt succeeds", async () => {
        vi.useFakeTimers();
        const handler = captureDeleteSessionActivity();
        const traces = [];
        vi.spyOn(PilotSwarmClient.prototype, "_startOnShared").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);

        let attempts = 0;
        const deleteSpy = vi.spyOn(PilotSwarmClient.prototype, "deleteSession").mockImplementation(async () => {
            attempts++;
            if (attempts <= 2) {
                throw Object.assign(new Error("connection failure"), { code: "08006" });
            }
        });

        const promise = handler(
            { traceInfo: (msg) => traces.push(msg) },
            { sessionId: "session-transient-ok", reason: "Clean up" },
        );

        const settled = expect(promise).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000 + 5_000);
        await settled;
        expect(deleteSpy).toHaveBeenCalledTimes(3);
        expect(stopSpy).toHaveBeenCalledTimes(3);
        expect(traces.some((line) => line.includes("[cms-retry] deleteSession"))).toBe(true);
    });

    it("exhausts all 5 cmsRetryCritical attempts on persistent transient error and throws the original error", async () => {
        vi.useFakeTimers();
        const handler = captureDeleteSessionActivity();
        vi.spyOn(PilotSwarmClient.prototype, "_startOnShared").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);

        const persistentErr = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        const deleteSpy = vi.spyOn(PilotSwarmClient.prototype, "deleteSession").mockRejectedValue(persistentErr);

        const promise = handler(
            { traceInfo: () => {} },
            { sessionId: "session-transient-exhaust", reason: "Clean up" },
        );
        const settled = expect(promise).rejects.toThrow("read ECONNRESET");

        await vi.advanceTimersByTimeAsync(1_000 + 5_000 + 15_000 + 90_000);
        await settled;
        expect(deleteSpy).toHaveBeenCalledTimes(5);
        expect(stopSpy).toHaveBeenCalledTimes(5);
    });

    it("fails immediately on attempt 1 for non-transient errors without retrying", async () => {
        vi.useFakeTimers();
        const handler = captureDeleteSessionActivity();
        vi.spyOn(PilotSwarmClient.prototype, "_startOnShared").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);

        const protectedErr = Object.assign(new Error("Cannot delete system session"), { code: "SYSTEM_SESSION_PROTECTED" });
        const deleteSpy = vi.spyOn(PilotSwarmClient.prototype, "deleteSession").mockRejectedValue(protectedErr);

        await expect(
            handler({ traceInfo: () => {} }, { sessionId: "session-system", reason: "Clean up" }),
        ).rejects.toThrow("Cannot delete system session");
        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    it("retries transient connection error during client startup and succeeds on retry", async () => {
        vi.useFakeTimers();
        const handler = captureDeleteSessionActivity();
        let startAttempts = 0;
        const startSpy = vi.spyOn(PilotSwarmClient.prototype, "_startOnShared").mockImplementation(async () => {
            startAttempts++;
            if (startAttempts === 1) {
                throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
            }
        });
        const deleteSpy = vi.spyOn(PilotSwarmClient.prototype, "deleteSession").mockResolvedValue(undefined);
        const stopSpy = vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);

        const promise = handler(
            { traceInfo: () => {} },
            { sessionId: "session-start-retry", reason: "Clean up" },
        );
        const settled = expect(promise).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
        await settled;

        expect(startSpy).toHaveBeenCalledTimes(2);
        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(stopSpy).toHaveBeenCalledTimes(2);
    });
});
