import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActivities } from "../../src/session-proxy.ts";
import { PilotSwarmClient } from "../../src/client.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";

const PARENT = "parent";
const child = (sessionId, extra = {}) => ({ sessionId, parentSessionId: PARENT, state: "idle", ...extra });

// Use the real inline client and status merge. Only the storage calls are fakes.
function fixture(rows, run) {
    const byId = new Map(rows.map(row => [row.sessionId, row]));
    let active = 0;
    let peak = 0;
    const read = (fn) => vi.fn(async (...args) => {
        peak = Math.max(peak, ++active);
        try {
            // Let concurrent callers enter before this read returns.
            await new Promise(resolve => setImmediate(resolve));
            return fn(...args);
        } finally {
            active--;
        }
    });
    const store = {
        listSessions: read(() => rows),
        listSessionsByParent: read(parent => rows.filter(row => row.parentSessionId === parent)),
        getSession: read(id => byId.get(id) ?? null),
        updateSession: async () => {},
    };
    const runtime = {
        getStatus: read(id => ({
            status: "Running",
            customStatus: JSON.stringify({ status: byId.get(id.slice("session-".length))?.live ?? "idle", iteration: 7, responseVersion: 1 }),
        })),
        getValue: read(() => ({ type: "completed", content: "last response" })),
        getInstanceInfo: read(() => null),
        enqueueEvent: vi.fn(async () => {}),
    };
    const getChildOutcome = read(id => byId.get(id)?.outcome ?? null);
    vi.spyOn(PilotSwarmClient.prototype, "start").mockImplementation(async function () {
        this._catalog = store;
        this.duroxideClient = runtime;
    });
    vi.spyOn(PilotSwarmClient.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmManagementClient.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(PilotSwarmManagementClient.prototype, "stop").mockResolvedValue(undefined);

    let result;
    const h = makeRunTurnHarness({
        turn: async ({ controlToolBridge }) => {
            result = await run(controlToolBridge);
            return { type: "completed", content: "ok", events: [] };
        },
        catalogExtras: {
            getSession: async id => ({ sessionId: id, owner: null, state: "running" }),
            getChildOutcome,
        },
    });
    registerActivities({ registerActivity: (name, fn) => { h.handlers[name] = fn; } },
        h.sessionManager, null, undefined, h.catalog, undefined, "fixture://child-lookup-cost",
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-1");
    return {
        store, runtime, getChildOutcome, handlers: h.handlers, peak: () => peak,
        async turn() {
            await h.runTurn(PARENT);
            return result;
        },
    };
}

describe("child lookup cost of the in-turn child tools", () => {
    afterEach(() => vi.restoreAllMocks());

    it("delete_agent reads only the child it deletes", async () => {
        const targets = Array.from({ length: 30 }, (_, i) => `child-${i}`);
        const rows = [
            ...Array.from({ length: 300 }, (_, i) => child(`child-${i}`)),
            ...Array.from({ length: 1000 }, (_, i) => child(`other-${i}`, { parentSessionId: null })),
        ];
        const f = fixture(rows, bridge => Promise.all(targets.map(agent_id => bridge.deleteAgent({ agent_id }))));
        const results = await f.turn();
        expect(results).toHaveLength(30);
        for (const result of results) expect(String(result)).toContain("deletion requested");
        expect(f.runtime.getStatus).toHaveBeenCalledTimes(30);
        expect(f.runtime.getStatus.mock.calls.map(([id]) => id).sort()).toEqual(targets.map(id => `session-${id}`).sort());
        expect(f.runtime.getValue).toHaveBeenCalledTimes(30);
        expect(f.store.listSessions).not.toHaveBeenCalled();
        expect(f.store.listSessionsByParent).not.toHaveBeenCalled();
        expect(new Set(f.store.getSession.mock.calls.map(([id]) => id))).toEqual(new Set(targets));
        expect(f.getChildOutcome).not.toHaveBeenCalled();
        expect(f.peak()).toBeLessThanOrEqual(8);
    });

    it("shares a bounded listing for concurrent reports and waits, but not for the next request", async () => {
        const rows = Array.from({ length: 60 }, (_, i) => child(`child-${i}`));
        rows[0].live = "running";
        rows[1].outcome = {
            summary: "recorded result", contractJson: { current: {} }, verdict: "success",
            resultJson: { current: { contractViolations: [{ code: "missing" }] } },
        };
        const f = fixture(rows, async bridge => {
            const reports = await Promise.all([bridge.checkAgents({ full: true }), bridge.checkAgents({ full: true }),
                bridge.resolveWaitForAgents()]);
            rows[0].live = "idle";
            return [...reports, await bridge.resolveWaitForAgents()];
        });
        const [report, same, running, all] = await f.turn();
        expect(same).toBe(report);
        expect(report).toContain("Status: running");
        expect(report).toContain("Contract: contracted\n    Verdict: success\n    Iterations: 7\n    Violations: missing\n    Output: recorded result");
        expect(report).toContain("Output: last response");
        expect(running).toEqual(["session-child-0"]);
        expect(all).toEqual(rows.map(row => `session-${row.sessionId}`));
        expect(f.store.listSessions).not.toHaveBeenCalled();
        expect(f.store.listSessionsByParent).toHaveBeenCalledTimes(2);
        expect(f.runtime.getStatus).toHaveBeenCalledTimes(120);
        expect(f.peak()).toBeLessThanOrEqual(8);
    });

    it("resolves explicit waits once, in caller order, including duplicate and prefixed IDs", async () => {
        const rows = Array.from({ length: 50 }, (_, i) => child(`child-${i}`));
        rows.push(child("session-a"));
        const ids = ["child-2", "session-child-0", "session-child-2", "session-session-a", ...rows.slice(3, 30).map(row => row.sessionId)];
        const f = fixture(rows, bridge => bridge.resolveWaitForAgents(ids));
        expect(await f.turn()).toEqual(ids.map(id => id.startsWith("session-") ? id : `session-${id}`));
        expect(f.store.listSessions).not.toHaveBeenCalled();
        expect(f.store.listSessionsByParent).not.toHaveBeenCalled();
        expect(f.store.getSession).toHaveBeenCalledTimes(30);
        expect(f.runtime.getStatus).not.toHaveBeenCalled();
        expect(f.peak()).toBeLessThanOrEqual(8);
    });

    it("does not read live state or send commands for non-children, hidden test benches or system agents", async () => {
        const rows = [child("b"), child("system", { isSystem: true }), child("a"),
            child("other", { parentSessionId: "elsewhere" }), child("bench", { serviceKind: "workflow-test" })];
        const f = fixture(rows, bridge => Promise.all(["other", "bench", "missing", "system"]
            .map(agent_id => bridge.messageAgent({ agent_id, message: "hello" }))));
        const results = await f.turn();
        for (const [i, id] of ["other", "bench", "missing"].entries()) {
            expect(results[i]).toContain(`agent "session-${id}" not found. Known agents: session-b, session-a]`);
        }
        expect(results[3]).toContain('agent "session-system" is a worker-managed system agent and is not a controllable spawned sub-agent');
        expect(f.runtime.enqueueEvent).not.toHaveBeenCalled();
        expect(f.runtime.getStatus).not.toHaveBeenCalled();
        expect(f.store.listSessionsByParent).toHaveBeenCalledTimes(1);
    });

    it("shares an in-flight target read, not the messages, and forgets a failed read", async () => {
        const f = fixture([child("a")], async bridge => {
            const send = (agent_id, message) => bridge.messageAgent({ agent_id, message });
            const failed = await Promise.all([send("a", "one"), send("session-a", "two")]);
            return [...failed, ...await Promise.all([send("a", "three"), send("session-a", "four")])];
        });
        f.store.getSession.mockRejectedValueOnce(new Error("catalog read failed"));
        const [one, two, three, four] = await f.turn();
        expect(one).toContain("catalog read failed");
        expect(two).toContain("catalog read failed");
        expect(three).toContain("Message sent");
        expect(four).toContain("Message sent");
        expect(f.store.getSession).toHaveBeenCalledTimes(2);
        expect(f.runtime.getInstanceInfo).toHaveBeenCalledTimes(1);
        expect(f.runtime.enqueueEvent.mock.calls.map(([, , payload]) => JSON.parse(payload).prompt).sort()).toEqual(["four", "three"]);
    });

    it("shares the read limit between a report and different single-child tools", async () => {
        const rows = Array.from({ length: 40 }, (_, i) => child(`child-${i}`));
        const f = fixture(rows, bridge => Promise.all([bridge.checkAgents({ full: true }),
            ...rows.map(({ sessionId: agent_id }, i) => i % 2
                ? bridge.messageAgent({ agent_id, message: "hello" })
                : bridge.regenerateAgent({ agent_id }))]));
        const [report] = await f.turn();
        expect(report).toContain("Sub-agent status report (40 agents)");
        expect(f.runtime.enqueueEvent).toHaveBeenCalledTimes(40);
        expect(f.store.listSessionsByParent).toHaveBeenCalledTimes(1);
        expect(f.peak()).toBeLessThanOrEqual(8);
    });

    it("bounds post-turn reads and keeps the V2 result source", async () => {
        const rows = Array.from({ length: 40 }, (_, i) => child(`child-${i}`));
        rows[0].outcome = { summary: "recorded result" };
        const f = fixture([...rows, child("other", { parentSessionId: null })]);
        const children = JSON.parse(await f.handlers.listChildSessionsV2({ traceInfo() {} }, { parentSessionId: PARENT }));
        expect(children.map(row => row.sessionId)).toEqual(rows.map(row => row.sessionId));
        expect(children[0]).toMatchObject({ result: "recorded result", resultSource: "child_outcome" });
        expect(children[1]).toMatchObject({ result: "last response", resultSource: "response" });
        expect(f.store.listSessions).not.toHaveBeenCalled();
        expect(f.runtime.getStatus).toHaveBeenCalledTimes(40);
        expect(f.peak()).toBeLessThanOrEqual(8);
    });
});
