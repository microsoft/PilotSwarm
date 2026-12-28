import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActivities } from "../../src/session-proxy.ts";
import { PilotSwarmClient } from "../../src/client.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const PARENT = "parent";
const CHILDREN = 300;
const OTHERS = 1000;
const CALLS = 30;

function makeCounters() {
    return {
        listSessionsCalls: 0,
        listChildSessionsCalls: 0,
        sessionRowsLoaded: 0,
        getSession: 0,
        getStatus: 0,
        getValue: 0,
        getInstanceInfo: 0,
        getChildOutcome: 0,
        listChildOutcomesCalls: 0,
        inFlightStatus: 0,
        peakConcurrentStatus: 0,
    };
}

function wireFakeStorage({
    rows,
    outcomes = new Map(),
    reads = makeCounters(),
    withListChildSessions = false,
    withListChildOutcomes = false,
    statusDelayMs = 0,
    statusById = null,
    latestResponseById = null,
    onGetStatus = null,
}) {
    const byId = new Map(rows.map((row) => [row.sessionId, row]));

    vi.spyOn(PilotSwarmClient.prototype, "start").mockImplementation(async function () {
        this._catalog = {
            listSessions: async () => {
                reads.listSessionsCalls++;
                reads.sessionRowsLoaded += rows.length;
                return rows.filter((r) => !r.deletedAt);
            },
            ...(withListChildSessions ? {
                listChildSessions: async (parentId) => {
                    reads.listChildSessionsCalls++;
                    const matched = rows.filter((r) => !r.deletedAt && r.parentSessionId === parentId);
                    reads.sessionRowsLoaded += matched.length;
                    return matched;
                },
            } : {}),
            getSession: async (id) => {
                reads.getSession++;
                const row = byId.get(id) ?? null;
                return row && !row.deletedAt ? row : null;
            },
            updateSession: async () => {},
        };
        this.duroxideClient = {
            getStatus: async (orchId) => {
                reads.getStatus++;
                reads.inFlightStatus++;
                if (reads.inFlightStatus > reads.peakConcurrentStatus) {
                    reads.peakConcurrentStatus = reads.inFlightStatus;
                }
                try {
                    if (statusDelayMs > 0) {
                        await new Promise((resolve) => setTimeout(resolve, statusDelayMs));
                    }
                    const id = orchId.replace(/^session-/, "");
                    if (onGetStatus) await onGetStatus(id);
                    if (statusById?.has(id)) return statusById.get(id);
                    return {
                        status: "Running",
                        customStatus: JSON.stringify({ status: "idle", responseVersion: 1 }),
                    };
                } finally {
                    reads.inFlightStatus--;
                }
            },
            getValue: async (orchId) => {
                reads.getValue++;
                const id = orchId.replace(/^session-/, "");
                return latestResponseById?.get(id) ?? null;
            },
            getInstanceInfo: async () => {
                reads.getInstanceInfo++;
                return null;
            },
            enqueueEvent: async () => {},
        };
    });
    vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmManagementClient.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmManagementClient.prototype, "stop").mockResolvedValue(undefined);

    const catalogExtras = {
        getSession: vi.fn(async (id) => ({ sessionId: id, owner: null, state: "running" })),
        getChildOutcome: vi.fn(async (id) => {
            reads.getChildOutcome++;
            return outcomes.get(id) ?? null;
        }),
        ...(withListChildOutcomes ? {
            listChildOutcomes: vi.fn(async (parentId) => {
                reads.listChildOutcomesCalls++;
                return [...outcomes.values()].filter((o) => o.parentSessionId === parentId);
            }),
        } : {}),
    };

    return { reads, byId, catalogExtras };
}

describe("child lookup cost of the in-turn child tools (issue #533)", () => {
    afterEach(() => vi.restoreAllMocks());

    it("delete_agent reads only the child it deletes and bounds concurrent reads", async () => {
        const rows = [
            ...Array.from({ length: CHILDREN }, (_, i) => ({
                sessionId: `child-${i}`,
                parentSessionId: PARENT,
                state: "idle",
            })),
            ...Array.from({ length: OTHERS }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const { reads, catalogExtras } = wireFakeStorage({ rows, statusDelayMs: 5 });

        let results = [];
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const bridge = opts.controlToolBridge;
                results = await Promise.all(
                    Array.from({ length: CALLS }, (_, i) => bridge.deleteAgent({ agent_id: `child-${i}` })),
                );
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://child-lookup-cost",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(results).toHaveLength(CALLS);
        for (const result of results) expect(String(result)).toContain("deletion requested");
        expect(reads.listSessionsCalls).toBe(0);
        expect(reads.sessionRowsLoaded).toBe(0);
        // 1 parent-check getSession + 1 getSession inside _getSessionInfo per delete_agent call.
        expect(reads.getSession).toBeLessThanOrEqual(CALLS * 2);
        expect(reads.getStatus).toBeLessThanOrEqual(CALLS);
        expect(reads.getValue).toBeLessThanOrEqual(CALLS);
        expect(reads.getChildOutcome).toBe(0);
        expect(reads.peakConcurrentStatus).toBeLessThanOrEqual(8);
    });

    it("single-child tools (message, complete, cancel, regenerate) resolve one child without scanning siblings", async () => {
        const rows = [
            ...Array.from({ length: 100 }, (_, i) => ({
                sessionId: `child-${i}`,
                parentSessionId: PARENT,
                state: "idle",
            })),
            ...Array.from({ length: 200 }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const { reads, catalogExtras } = wireFakeStorage({ rows, withListChildSessions: true });

        let results = [];
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const b = opts.controlToolBridge;
                results = await Promise.all([
                    b.messageAgent({ agent_id: "child-0", message: "hi" }),
                    b.completeAgent({ agent_id: "child-1" }),
                    b.cancelAgent({ agent_id: "child-2", reason: "done" }),
                    b.regenerateAgent({ agent_id: "child-3" }),
                ]);
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://single-child-tools",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(results[0]).toContain("Message sent to sub-agent session-child-0");
        expect(results[1]).toContain("Graceful completion requested for sub-agent session-child-1");
        expect(results[2]).toContain("Graceful cancellation requested for sub-agent session-child-2");
        expect(results[3]).toContain("Regeneration requested for sub-agent session-child-3");
        expect(reads.listSessionsCalls).toBe(0);
        expect(reads.listChildSessionsCalls).toBe(0);
        expect(reads.getStatus).toBe(0);
        expect(reads.getValue).toBe(0);
        expect(reads.getSession).toBeLessThanOrEqual(4);
    });

    it("not-found, foreign-child, system-child, and workflow-test-bench paths preserve errors without per-child getStatus", async () => {
        const rows = [
            { sessionId: "child-ok", parentSessionId: PARENT, state: "idle", isSystem: false },
            { sessionId: "child-sys", parentSessionId: PARENT, state: "running", isSystem: true },
            { sessionId: "child-bench", parentSessionId: PARENT, state: "running", isSystem: false, serviceKind: "workflow-test" },
            { sessionId: "foreign-child", parentSessionId: "other-parent", state: "idle", isSystem: false },
            ...Array.from({ length: 40 }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const { reads, catalogExtras } = wireFakeStorage({ rows, withListChildSessions: true });

        let results = {};
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const b = opts.controlToolBridge;
                results = {
                    missing: await b.deleteAgent({ agent_id: "does-not-exist" }),
                    foreign: await b.deleteAgent({ agent_id: "foreign-child" }),
                    bench: await b.deleteAgent({ agent_id: "child-bench" }),
                    system: await b.deleteAgent({ agent_id: "child-sys" }),
                };
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://child-errors",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(results.missing).toContain('agent "session-does-not-exist" not found. Known agents: session-child-ok');
        expect(results.missing).not.toContain("child-sys");
        expect(results.missing).not.toContain("child-bench");
        expect(results.foreign).toContain('agent "session-foreign-child" not found. Known agents: session-child-ok');
        expect(results.bench).toContain('agent "session-child-bench" not found. Known agents: session-child-ok');
        expect(results.system).toContain("worker-managed system agent");
        expect(reads.listSessionsCalls).toBe(0);
        expect(reads.getStatus).toBe(0);
        expect(reads.getValue).toBe(0);
        expect(reads.getChildOutcome).toBe(0);
    });

    it("parallel check_agents shares one in-flight parent-scoped load with bounded concurrency and per-live-child outcomes", async () => {
        const CHILD_COUNT = 60;
        const rows = [
            ...Array.from({ length: CHILD_COUNT }, (_, i) => ({
                sessionId: `child-${i}`,
                parentSessionId: PARENT,
                state: "idle",
                title: `Worker ${i}`,
            })),
            ...Array.from({ length: 200 }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const outcomes = new Map([
            ["child-0", { childSessionId: "child-0", parentSessionId: PARENT, summary: "live outcome 0", verdict: "success" }],
            ["deleted-child-999", { childSessionId: "deleted-child-999", parentSessionId: PARENT, summary: "deleted outcome", verdict: "success" }],
        ]);
        const { reads, catalogExtras } = wireFakeStorage({
            rows,
            outcomes,
            withListChildSessions: true,
            withListChildOutcomes: true,
            statusDelayMs: 3,
        });

        let results = [];
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const b = opts.controlToolBridge;
                results = await Promise.all(
                    Array.from({ length: 5 }, () => b.checkAgents({ full: true })),
                );
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://check-agents-cost",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(results).toHaveLength(5);
        for (const text of results) {
            expect(text).toContain(`Sub-agent status report (${CHILD_COUNT} agents)`);
            expect(text).toContain("live outcome 0");
        }
        expect(reads.listSessionsCalls).toBe(0);
        expect(reads.listChildSessionsCalls).toBe(1);
        expect(reads.sessionRowsLoaded).toBe(CHILD_COUNT);
        // Never reads retained outcomes of deleted children via unbounded listChildOutcomes.
        expect(reads.listChildOutcomesCalls).toBe(0);
        expect(reads.getChildOutcome).toBe(CHILD_COUNT);
        expect(reads.getSession).toBe(CHILD_COUNT);
        expect(reads.getStatus).toBe(CHILD_COUNT);
        expect(reads.peakConcurrentStatus).toBeLessThanOrEqual(8);
    });

    it("preserves row -> status -> outcome order when a Workflow child outcome appears after the row list read", async () => {
        const rows = [
            { sessionId: "wf-child", parentSessionId: PARENT, state: "running", sessionKind: "workflow", title: "Release flow" },
        ];
        const outcomes = new Map();
        const statusById = new Map([
            ["wf-child", { status: "Completed", customStatus: JSON.stringify({ status: "completed" }) }],
        ]);
        const { reads, catalogExtras } = wireFakeStorage({
            rows,
            outcomes,
            withListChildSessions: true,
            withListChildOutcomes: true,
            statusById,
            onGetStatus: (id) => {
                // Simulates a Workflow finishing between listChildSessions and this child's getStatus read:
                // recordLiveTerminalOutcomeIn commits the outcome before the orchestration finishes.
                if (id === "wf-child") {
                    rows[0].state = "completed";
                    outcomes.set("wf-child", {
                        childSessionId: "wf-child",
                        parentSessionId: PARENT,
                        summary: "workflow-final-summary",
                        verdict: "succeeded",
                    });
                }
            },
        });

        let report = "";
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                report = await opts.controlToolBridge.checkAgents({ full: true });
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://outcome-order",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(report).toContain("Status: completed");
        expect(report).toContain("Verdict: succeeded");
        expect(report).toContain("Output: workflow-final-summary");
        expect(reads.listChildOutcomesCalls).toBe(0);

        // Also verify the listChildSessionsV2 activity path with the same race.
        outcomes.clear();
        rows[0].state = "running";
        const raw = await h.handlers.listChildSessionsV2({ traceInfo() {} }, { parentSessionId: PARENT });
        const parsed = JSON.parse(raw);
        expect(parsed).toHaveLength(1);
        expect(parsed[0]).toMatchObject({
            sessionId: "wf-child",
            status: "completed",
            verdict: "succeeded",
            result: "workflow-final-summary",
            resultSource: "child_outcome",
        });
    });

    it("sequential check_agents calls do not reuse a settled in-flight load", async () => {
        const rows = [
            { sessionId: "child-0", parentSessionId: PARENT, state: "idle", title: "First" },
        ];
        const { reads, catalogExtras } = wireFakeStorage({
            rows,
            withListChildSessions: true,
        });

        let first = "";
        let second = "";
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const b = opts.controlToolBridge;
                first = await b.checkAgents({ full: true });
                rows.push({ sessionId: "child-1", parentSessionId: PARENT, state: "running", title: "Second" });
                second = await b.checkAgents({ full: true });
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://sequential-check",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(first).toContain("Sub-agent status report (1 agents)");
        expect(second).toContain("Sub-agent status report (2 agents)");
        expect(second).toContain("session-child-1");
        expect(reads.listChildSessionsCalls).toBe(2);
    });

    it("wait_for_agents with explicit ids resolves every id from one load without per-child status reads", async () => {
        const rows = [
            ...Array.from({ length: 100 }, (_, i) => ({
                sessionId: `child-${i}`,
                parentSessionId: PARENT,
                state: "running",
            })),
            { sessionId: "child-sys", parentSessionId: PARENT, state: "running", isSystem: true },
            ...Array.from({ length: 200 }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const { reads, catalogExtras } = wireFakeStorage({
            rows,
            withListChildSessions: true,
        });

        let resolved = [];
        let missingErr = null;
        let sysErr = null;
        const h = makeRunTurnHarness({
            turn: async (opts) => {
                const b = opts.controlToolBridge;
                const ids = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? `child-${i}` : `session-child-${i}`));
                resolved = await b.resolveWaitForAgents(ids);
                try {
                    await b.resolveWaitForAgents(["child-0", "missing-id"]);
                } catch (err) {
                    missingErr = String(err?.message ?? err);
                }
                try {
                    await b.resolveWaitForAgents(["child-sys"]);
                } catch (err) {
                    sysErr = String(err?.message ?? err);
                }
                return { type: "completed", content: "ok", events: [] };
            },
            catalogExtras,
        });
        registerActivities(
            { registerActivity: (name, fn) => { h.handlers[name] = fn; } },
            h.sessionManager, null, undefined, h.catalog, undefined, "fixture://wait-for-agents-ids",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        await h.runTurn(PARENT);

        expect(resolved).toEqual(Array.from({ length: 10 }, (_, i) => `session-child-${i}`));
        expect(missingErr).toContain('agent "session-missing-id" not found. Known agents:');
        expect(sysErr).toContain("worker-managed system agent");
        expect(reads.listSessionsCalls).toBe(0);
        // 3 sequential resolveWaitForAgents calls -> 3 single-query loads, never 11+ per call.
        expect(reads.listChildSessionsCalls).toBe(3);
        expect(reads.getStatus).toBe(0);
        expect(reads.getValue).toBe(0);
        expect(reads.getChildOutcome).toBe(0);
    });

    it("listChildSessionsV2 activity uses parent-scoped query and bounded concurrency", async () => {
        const CHILD_COUNT = 40;
        const rows = [
            ...Array.from({ length: CHILD_COUNT }, (_, i) => ({
                sessionId: `child-${i}`,
                parentSessionId: PARENT,
                state: "completed",
                title: `Child ${i}`,
            })),
            ...Array.from({ length: 100 }, (_, i) => ({
                sessionId: `other-${i}`,
                parentSessionId: null,
                state: "idle",
            })),
        ];
        const outcomes = new Map([
            ["child-0", { childSessionId: "child-0", parentSessionId: PARENT, summary: "done-via-outcome", verdict: "success" }],
        ]);
        const latestResponseById = new Map([
            ["child-1", JSON.stringify({ type: "completed", content: "done-via-response" })],
        ]);
        const { reads, catalogExtras } = wireFakeStorage({
            rows,
            outcomes,
            withListChildSessions: true,
            withListChildOutcomes: true,
            statusDelayMs: 3,
            latestResponseById,
        });

        const handlers = {};
        registerActivities(
            { registerActivity: (name, fn) => { handlers[name] = fn; } },
            {}, null, undefined, catalogExtras, undefined, "fixture://list-child-activity",
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1",
        );
        const raw = await handlers.listChildSessionsV2({ traceInfo() {} }, { parentSessionId: PARENT });
        const parsed = JSON.parse(raw);

        expect(parsed).toHaveLength(CHILD_COUNT);
        expect(parsed[0]).toMatchObject({ sessionId: "child-0", result: "done-via-outcome", resultSource: "child_outcome" });
        expect(parsed[1]).toMatchObject({ sessionId: "child-1", result: "done-via-response", resultSource: "response" });
        expect(reads.listSessionsCalls).toBe(0);
        expect(reads.listChildSessionsCalls).toBe(1);
        expect(reads.listChildOutcomesCalls).toBe(0);
        expect(reads.getChildOutcome).toBe(CHILD_COUNT);
        expect(reads.getSession).toBe(CHILD_COUNT);
        expect(reads.getStatus).toBe(CHILD_COUNT);
        expect(reads.peakConcurrentStatus).toBeLessThanOrEqual(8);
    });
});
