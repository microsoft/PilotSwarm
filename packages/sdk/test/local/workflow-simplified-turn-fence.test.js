/**
 * The turn-to-visit fence of a session that continues (review RT-2 and RT-3; design wfs-rt1-3-fence-design.md, accepted with
 * the parent's decisions; formal t1 requirements (a) to (c)). The runTurn activity (runTurnV5, a workflow worker's turn)
 * runs with a fake session manager, model session, catalog and workflow store (no database):
 * - the turn visit is read right after turn start; a turn whose visit is decided does not run, whether its prompt names
 *   that visit (a late prompt) or it inherits it (a timer or a sub-agent's update between visits);
 * - a Stop naming another visit of the session is not applied to the turn, at turn start or live, in both directions (an
 *   older visit's Stop on a newer visit's turn, a newer visit's Stop on an older visit's late turn); a Stop naming the
 *   turn's own visit, and a person's Stop, are applied;
 * - the reminder and the completion are given the turn's own visit.
 * The store's half (readTurnVisit, the reminder and the completion bound to it) is in workflow-simplified-session-continue.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { savedTurnVisitFence } from "../../src/session-lifecycle.ts";
import { parseWorkflowStepKindPolicy, workflowStepKindPolicyFromEnv } from "../../src/workflow/step-kind-policy.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { registerRunAsMeIdentities } from "../helpers/run-as-me-src.js";

const AGENT_SESSION = "agent-continued";
const NX1 = "nx-1111111111111111111111111111111111111111";
const NX2 = "nx-2222222222222222222222222222222222222222";
const promptId = nx => `workflow:workflow-1:run-1:agent:${nx}`;
const control = (seq, kind, text = `${kind}-${seq}`) => ({ seq, kind, text, createdAt: new Date().toISOString() });

/**
 * A workflow store whose session continues; `visit` is the turn visit readTurnVisit answers; `requestIds` the Stops' ids;
 * `failIds` makes readControlRequestIds fail; `dropped` records the Stops given their outcome as not this turn's (D3).
 */
function fenceStore({ visit, requestIds = new Map(), failIds = false }) {
    const reads = [];
    const dropped = [];
    const lost = [];
    const fence = {
        reads,
        dropped,
        // The visits' conversations recorded as lost (review D-2).
        lost,
        // The turn visit readTurnVisit answers now (a test may change it between attempts).
        visit,
        // The state of a session: new step's own visit (NX2).
        nodeState: "pending",
        store: {
            readWorkflowLineage: async sessionId => ({ sessionId, level: 2,
                agentRoot: { childSessionId: AGENT_SESSION, nodeExecutionId: NX2, workflowSessionId: "workflow-1", controllingSessionId: "parent", distance: 0 } }),
            readNodeExecution: async () => ({ nodeType: "agent", runId: "run-1", nodeId: "talk", nodeExecutionId: NX2 }),
            readRun: async () => ({ runId: "run-1", mode: "live", workflowSessionId: "workflow-1" }),
            // FU-17 (stage 2.1c): an agent state's session reads its tool limit before the turn; this state limits nothing.
            readAgentToolLimit: async () => null,
            // An agent state's session also reads its required tools before the turn (FB-020); this state requires none.
            readAgentRequiredTools: async () => [],
            readAgentMissingTools: async () => [],
            readTurnVisit: async (sessionId, ids) => { reads.push(["readTurnVisit", sessionId, ids]); return fence.visit; },
            // Issue I1 (review R3-2): a session: new step's turn reads its own visit's state at admission.
            readNodeStateAfterWriters: async nx => { reads.push(["readNodeStateAfterWriters", nx]); return fence.nodeState; },
            readControlRequestIds: async (sessionId, seqs) => {
                reads.push(["readControlRequestIds", sessionId, seqs]);
                if (failIds) throw new Error("the stops' ids could not be read");
                return new Map(seqs.map(seq => [seq, requestIds.get(seq) ?? null]));
            },
            recordStopNotForTurn: async (sessionId, seq, turn) => { dropped.push([sessionId, seq, turn]); return { recorded: true }; },
            recordAgentCycleMemoryLost: async record => { lost.push(record); return { recorded: true }; },
        },
    };
    return fence;
}

const lifecycleRoots = [];
afterEach(() => { for (const root of lifecycleRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function lifecycleDirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-wfs-fence-"));
    lifecycleRoots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    return { sessionStateDir, store: new FilesystemSessionStore(path.join(root, "session-store"), sessionStateDir) };
}

function harness({ visit, start = { stopped: false, controls: [] }, requestIds, turn, failIds = false, writeback = false, turnEnd = null,
    lifecycle = null, cancelled } = {}) {
    const fence = fenceStore({ visit, requestIds, failIds });
    const calls = [];
    const aborts = [];
    const h = makeRunTurnHarness({
        catalogExtras: {
            workflowStore: () => fence.store,
            turnStart: vi.fn(async (...args) => { calls.push(["turnStart", ...args]); return start; }),
            completeTurnWriteback: vi.fn(async () => writeback),
            turnEnd: vi.fn(async (...args) => { calls.push(["turnEnd", ...args]); return turnEnd ? turnEnd(...args) : { stopped: false, late: [] }; }),
        },
        ...(lifecycle ? { sessionStore: lifecycle.store, sessionStateDir: lifecycle.sessionStateDir } : {}),
        ...(cancelled ? { cancelled } : {}),
        managerExtras: {
            abortWarmSessionTurn: vi.fn(async (sessionId, options) => { aborts.push([sessionId, options.reason]); return { outcome: "aborted" }; }),
        },
        turn,
    });
    return { h, fence, calls, aborts };
}

/** A model session with an open send gate: the turn takes `controls` live, then ends; `failed` records a failed turn. */
const liveTurn = (controls, failed = []) => async opts => {
    let gate = "pending";
    opts.turnControl.attach({ gate: () => gate, close: () => { gate = "closed"; }, sendSteer: async () => {}, failTurn: error => { failed.push(error); } });
    gate = "open";
    opts.turnControl.gateOpened();
    await opts.turnControl.enqueue(controls);
    await new Promise(resolve => setTimeout(resolve, 20));
    opts.turnControl.detach();
    return { type: "completed", content: "ok" };
};

describe("the turn-to-visit fence of a session that continues", () => {
    it("a late prompt whose visit is decided does not run: no model call, one line naming the visit", async () => {
        const { h, fence } = harness({ visit: { nodeExecutionId: NX1, open: false, inherited: false } });
        const result = await h.runTurn(AGENT_SESSION, { turnIndex: 4, clientMessageIds: [promptId(NX1)] }, "runTurnV5");
        expect(result).toMatchObject({ type: "stopped", reason: `The workflow already ended cycle ${NX1}; this turn was not run.` });
        expect(h.session.runTurn).not.toHaveBeenCalled();
        expect(fence.reads[0]).toEqual(["readTurnVisit", AGENT_SESSION, [promptId(NX1)]]);
        expect(h.traces.info.filter(line => line.includes(`not run: its workflow visit ${NX1} is decided`))).toHaveLength(1);
    });

    it("an inherited turn (a timer, a sub-agent's update) whose visit is decided does not run either", async () => {
        const { h } = harness({ visit: { nodeExecutionId: NX1, open: false, inherited: true } });
        const result = await h.runTurn(AGENT_SESSION, { turnIndex: 5, prompt: "[SYSTEM: a timer fired]" }, "runTurnV5");
        expect(result.type).toBe("stopped");
        expect(h.session.runTurn).not.toHaveBeenCalled();
    });

    it("an open visit's turn runs; a Stop recorded for another visit before it started is not applied, its own visit's is", async () => {
        // Wrong-turn case at turn start: visit 1's late :sent Stop was recorded while visit 2's turn starts.
        const other = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false },
            start: { stopped: false, controls: [control(41, "stop", "The workflow ended this cycle of step talk (timed_out).")] },
            requestIds: new Map([[41, `workflow-cycle-stop:${NX1}:sent`]]) });
        const ran = await other.h.runTurn(AGENT_SESSION, { turnIndex: 6, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
        expect(ran.type).toBe("completed");
        expect(other.h.session.runTurn).toHaveBeenCalledTimes(1);
        // D3: the Stop that is not this turn's gets its outcome now, so a later failure of the turn is not ended as stopped.
        expect(other.fence.dropped).toEqual([[AGENT_SESSION, 41, 6]]);
        // The turn's own visit's Stop ends it at turn start (a turn that starts after its Stop: t1's third path).
        const own = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false },
            start: { stopped: false, controls: [control(42, "stop", "cycle ended")] }, requestIds: new Map([[42, `workflow-cycle-stop:${NX2}`]]) });
        expect(await own.h.runTurn(AGENT_SESSION, { turnIndex: 6, clientMessageIds: [promptId(NX2)] }, "runTurnV5")).toMatchObject({ type: "stopped", reason: "cycle ended" });
        expect(own.h.session.runTurn).not.toHaveBeenCalled();
    });

    it("live: an older visit's Stop does not abort a newer visit's turn, and a newer visit's Stop does not abort an older visit's late turn", async () => {
        const ids = new Map([[51, `workflow-cycle-stop:${NX1}`], [52, `workflow-cycle-stop:${NX2}:sent`]]);
        // Visit 2's turn: visit 1's Stop lands on it (the wrong-turn case).
        const newer = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, requestIds: ids, turn: liveTurn([control(51, "stop")]) });
        expect((await newer.h.runTurn(AGENT_SESSION, { turnIndex: 7, clientMessageIds: [promptId(NX2)] }, "runTurnV5")).type).toBe("completed");
        expect(newer.aborts).toEqual([]);
        expect(newer.fence.dropped).toEqual([[AGENT_SESSION, 51, 7]]);
        // Visit 1's late turn (its visit open when it started): visit 2's Stop lands on it (the other direction).
        const older = harness({ visit: { nodeExecutionId: NX1, open: true, inherited: false }, requestIds: ids, turn: liveTurn([control(52, "stop")]) });
        expect((await older.h.runTurn(AGENT_SESSION, { turnIndex: 8, clientMessageIds: [promptId(NX1)] }, "runTurnV5")).type).toBe("completed");
        expect(older.aborts).toEqual([]);
        // Its own visit's Stop aborts it (the skipped-stop case: a late old turn is still stopped).
        const own = harness({ visit: { nodeExecutionId: NX1, open: true, inherited: false }, requestIds: ids, turn: liveTurn([control(51, "stop", "cycle 1 ended")]) });
        await own.h.runTurn(AGENT_SESSION, { turnIndex: 8, clientMessageIds: [promptId(NX1)] }, "runTurnV5");
        expect(own.aborts).toEqual([[AGENT_SESSION, "cycle 1 ended"]]);
    });

    it("D2: a Stop whose visit cannot be read fails the turn (it is retried); it is never applied as every Stop", async () => {
        // At turn start: the activity fails, so the turn is retried; no model run, no Stop applied.
        const atStart = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, failIds: true,
            start: { stopped: false, controls: [control(81, "stop", "cycle ended")] } });
        await expect(atStart.h.runTurn(AGENT_SESSION, { turnIndex: 10, clientMessageIds: [promptId(NX2)] }, "runTurnV5"))
            .rejects.toThrow("the stops' ids could not be read");
        expect(atStart.h.session.runTurn).not.toHaveBeenCalled();
        // Live: the turn is failed (not aborted as a Stop).
        const failed = [];
        const live = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, failIds: true,
            turn: liveTurn([control(82, "stop", "cycle ended")], failed) });
        await live.h.runTurn(AGENT_SESSION, { turnIndex: 11, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
        expect(live.aborts).toEqual([]);
        expect(failed.map(error => error.message)).toEqual(["the stops' ids could not be read"]);
        expect(live.fence.dropped).toEqual([]);
    });

    it("a person's Stop still applies to a continued session's turn", async () => {
        const person = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, requestIds: new Map([[61, "portal-stop-123"]]),
            turn: liveTurn([control(61, "stop", "Stopped by user")]) });
        await person.h.runTurn(AGENT_SESSION, { turnIndex: 9, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
        expect(person.aborts).toEqual([[AGENT_SESSION, "Stopped by user"]]);
        const atStart = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false },
            start: { stopped: false, controls: [control(62, "stop", "Stopped by user")] }, requestIds: new Map([[62, null]]) });
        expect((await atStart.h.runTurn(AGENT_SESSION, { turnIndex: 9, clientMessageIds: [promptId(NX2)] }, "runTurnV5")).type).toBe("stopped");
    });

    it("a session that does not continue a session (readTurnVisit: null) runs and takes every Stop as before", async () => {
        const plain = harness({ visit: null, requestIds: new Map([[71, `workflow-cycle-stop:${NX1}`]]), turn: liveTurn([control(71, "stop", "stop")]) });
        await plain.h.runTurn("agent-new", { turnIndex: 1, clientMessageIds: [promptId(NX1)] }, "runTurnV5");
        expect(plain.h.session.runTurn).toHaveBeenCalledTimes(1);
        expect(plain.aborts).toEqual([["agent-new", "stop"]]);
        expect(plain.fence.reads.filter(([name]) => name === "readControlRequestIds")).toEqual([]);
    });

    // Issue I1, review R4-1: readTurnVisit's plain read can see an open visit while a decision of it commits (a retry whose
    // earlier attempt's completion was still committing when its worker was lost). Admission reads the fixed visit again,
    // ordered after that decision: nothing reaches the model before it lands, and a decided visit's turn does not run.
    it("a continued turn whose open visit is being decided waits for the decision: decided, it does not run; rolled back, it runs", async () => {
        for (const [landed, runs] of [["completed", 0], ["pending", 1]]) {
            const { h, fence } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, writeback: true });
            let commit = null;
            fence.store.readNodeStateAfterWriters = nx => {
                fence.reads.push(["readNodeStateAfterWriters", nx]);
                return new Promise(resolve => { commit = () => resolve(landed); });
            };
            const turn = h.runTurn(AGENT_SESSION, { turnIndex: 21, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            await vi.waitFor(() => expect(commit).toBeTypeOf("function"));
            expect(fence.reads).toContainEqual(["readNodeStateAfterWriters", NX2]);
            expect(h.session.runTurn).not.toHaveBeenCalled();
            commit();
            const result = await turn;
            expect(h.session.runTurn).toHaveBeenCalledTimes(runs);
            if (runs === 0) expect(result.type).toBe("stopped");
        }
    });

    // Issue I1, review R3-2: a session: new step's turn (a retry after its result was recorded, or a prompt after it) whose
    // own visit is decided does not run; one whose visit cannot be read fails (it is retried).
    it("a session that does not continue: a turn whose own visit is decided does not run; an unreadable visit fails the turn", async () => {
        const decided = harness({ visit: null });
        decided.fence.nodeState = "completed";
        const result = await decided.h.runTurn("agent-new", { turnIndex: 1, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
        expect(result).toMatchObject({ type: "stopped" });
        expect(decided.h.session.runTurn).not.toHaveBeenCalled();
        expect(decided.fence.reads).toContainEqual(["readNodeStateAfterWriters", NX2]);
        const unreadable = harness({ visit: null });
        unreadable.fence.store.readNodeStateAfterWriters = async () => { throw new Error("the visit could not be read"); };
        await expect(unreadable.h.runTurn("agent-new", { turnIndex: 1, clientMessageIds: [promptId(NX2)] }, "runTurnV5")).rejects.toThrow(/could not be read/);
        expect(unreadable.h.session.runTurn).not.toHaveBeenCalled();
    });

    // Review SF-3 (#382): a cancelled activity (its lock lost) recovers nothing, even when its visit was decided while it
    // ran. It does not drop the warm session through the decided-visit path, and it returns cancelled, not stopped.
    it("a cancelled turn whose visit was decided while it ran does not drop the warm session and returns cancelled", async () => {
        let lockLost = false;
        const { h, fence } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, cancelled: () => lockLost,
            turn: async () => {
                fence.nodeState = "completed";
                lockLost = true;
                return { type: "error", message: `Session not found: ${AGENT_SESSION}` };
            } });
        const result = await h.runTurn(AGENT_SESSION, { turnIndex: 30, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
        expect(result.type).toBe("cancelled");
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
        expect(h.sessionManager.invalidateWarmSession).not.toHaveBeenCalled();
        expect(h.traces.warn.filter(line => line.includes("it is not run again"))).toEqual([]);
    });

    // Review TH-3 (#382): the lock is lost while the decided visit is read, after the run reported a lost session.
    it("TH-3: a lock lost while the decided visit is read drops no warm session and returns cancelled", async () => {
        for (const cut of [true, false]) {
            let lockLost = false;
            let commit = null;
            const { h, fence } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, cancelled: () => lockLost,
                turn: async () => {
                    fence.store.readNodeStateAfterWriters = () => new Promise(resolve => { commit = resolve; });
                    return { type: "error", message: `Session not found: ${AGENT_SESSION}` };
                } });
            const turn = h.runTurn(AGENT_SESSION, { turnIndex: 31, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            await vi.waitFor(() => expect(commit).toBeTypeOf("function"));
            lockLost = cut;
            commit("completed");
            const result = await turn;
            expect(result.type).toBe(cut ? "cancelled" : "stopped");
            expect(h.sessionManager.invalidateWarmSession).toHaveBeenCalledTimes(cut ? 0 : 1);
            expect(h.traces.warn.filter(line => line.includes("it is not run again"))).toHaveLength(cut ? 0 : 1);
        }
    });

    // Review TH-4 (#382): a turn whose lock is lost while admission decides it is not ended as stopped at admission.
    it("TH-4: a lock lost while admission reads the visit returns cancelled: no turn end, no 'not run' record", async () => {
        for (const cut of [true, false]) {
            let lockLost = false;
            let commit = null;
            const { h, fence, calls } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, cancelled: () => lockLost });
            fence.store.readNodeStateAfterWriters = () => new Promise(resolve => { commit = resolve; });
            const turn = h.runTurn(AGENT_SESSION, { turnIndex: 32, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            await vi.waitFor(() => expect(commit).toBeTypeOf("function"));
            lockLost = cut;
            commit("completed");
            const result = await turn;
            expect(result.type).toBe(cut ? "cancelled" : "stopped");
            expect(h.session.runTurn).not.toHaveBeenCalled();
            expect(h.traces.info.filter(line => line.includes(`not run: its workflow visit ${NX2} is decided`))).toHaveLength(cut ? 0 : 1);
            expect(calls.filter(([name]) => name === "turnEnd")).toHaveLength(cut ? 0 : 1);
        }
    });

    it("TH-4: without turn control, a lock lost while the prompt's record drains returns cancelled", async () => {
        for (const cut of [true, false]) {
            let lockLost = false;
            let releaseWrite = null;
            const { h, fence } = harness({ visit: { nodeExecutionId: NX1, open: false, inherited: false }, cancelled: () => lockLost });
            h.catalog.setActiveTurnIndex = vi.fn(async () => {});
            h.catalog.recordEvents.mockImplementation(async (_sessionId, events) => {
                h.recordedEvents.push(...events);
                if (events.some(event => event.eventType === "user.message")) await new Promise(resolve => { releaseWrite = resolve; });
            });
            const readTurnVisit = fence.store.readTurnVisit;
            fence.store.readTurnVisit = async (...args) => {
                // The lock is lost while the admission drains the prompt's record.
                setTimeout(() => { lockLost = cut; releaseWrite?.(); }, 0);
                return readTurnVisit(...args);
            };
            const result = await h.runTurn(AGENT_SESSION, { turnIndex: 0, clientMessageIds: [promptId(NX1)] }, "runTurn");
            expect(result.type).toBe(cut ? "cancelled" : "stopped");
            expect(h.session.runTurn).not.toHaveBeenCalled();
            expect(h.traces.info.filter(line => line.includes(`not run: its workflow visit ${NX1} is decided`))).toHaveLength(cut ? 0 : 1);
        }
    });

    // Review TH-5/TH-6 (#382): the lock is lost after the visit was decided (its result reported), in the reply.
    describe("TH-5/TH-6: a lost lock after the visit is decided", () => {
        /** A lifecycle turn whose run reports a lost session after its visit is decided; dropping the session loses the lock. */
        const decidedThenCut = ({ visit, input }) => {
            const dirs = lifecycleDirs();
            const sessionId = `${AGENT_SESSION}-${randomUUID()}`;
            const state = { lockLost: false, armed: true };
            const { h, fence } = harness({ visit, lifecycle: dirs, cancelled: () => state.lockLost,
                turn: async () => {
                    fence.nodeState = "completed";
                    return { type: "error", message: `Session not found: ${sessionId}` };
                } });
            h.sessionManager.getOrCreate.mockImplementation(async () => { makeSessionLayout(dirs.sessionStateDir, sessionId); return h.session; });
            h.sessionManager.invalidateWarmSession.mockImplementation(async () => { if (state.armed) state.lockLost = true; });
            const unpublished = () => h.recordedEvents.filter(e => e.eventType === "session.snapshot_unpublished").map(e => e.data.reason);
            return { h, fence, state, sessionId, unpublished, run: () => h.runTurn(sessionId, input, "runTurnV5") };
        };

        it("a direct prompt's cut attempt records no lost conversation; its retry, not run at admission, records it once", async () => {
            const t = decidedThenCut({ visit: { nodeExecutionId: NX2, open: true, inherited: false },
                input: { turnIndex: 40, clientMessageIds: [promptId(NX2)], snapshot: { turnKey: "k40" } } });
            expect((await t.run()).type).toBe("cancelled");
            expect(t.unpublished()).toEqual(["cancelled"]);
            expect(t.fence.lost).toEqual([]);
            t.state.armed = false;
            t.state.lockLost = false;
            expect((await t.run()).type).toBe("stopped");
            expect(t.h.session.runTurn).toHaveBeenCalledTimes(1);
            expect(t.fence.lost).toEqual([{ nodeExecutionId: NX2, childSessionId: t.sessionId, reason: "session_lost" }]);
        });

        it("an inherited prompt's cut attempt records the lost conversation itself, once (its retry cannot)", async () => {
            const t = decidedThenCut({ visit: { nodeExecutionId: NX1, open: true, inherited: true },
                input: { turnIndex: 41, prompt: "[SYSTEM: a timer fired]", snapshot: { turnKey: "k41" } } });
            expect((await t.run()).type).toBe("cancelled");
            expect(t.fence.lost).toEqual([{ nodeExecutionId: NX1, childSessionId: t.sessionId, reason: "session_lost" }]);
            t.state.armed = false;
            t.state.lockLost = false;
            expect((await t.run()).type).toBe("stopped");
            expect(t.h.session.runTurn).toHaveBeenCalledTimes(1);
            expect(t.fence.lost).toHaveLength(1);
        });
    });

    // Review RT-D2 (C1): turn end gets the visit fence, exactly the turn visit live admission used (inherited included;
    // a null visit when the session names none), and only for a continued session's turn.
    describe("RT-D2 (C1): turn end carries the turn's visit fence", () => {
        const endArgs = calls => calls.filter(([name]) => name === "turnEnd").map(call => call.slice(1));
        it("a direct visit's turn and an inherited one end with their own visit; a session that does not continue ends without a fence", async () => {
            const direct = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, writeback: true });
            await direct.h.runTurn(AGENT_SESSION, { turnIndex: 12, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            expect(endArgs(direct.calls)).toEqual([[AGENT_SESSION, 12, 0, "other", [], { visitFence: { visit: NX2 } }]]);
            const inherited = harness({ visit: { nodeExecutionId: NX1, open: true, inherited: true }, writeback: true });
            await inherited.h.runTurn(AGENT_SESSION, { turnIndex: 13, prompt: "[SYSTEM: a timer fired]" }, "runTurnV5");
            expect(endArgs(inherited.calls)).toEqual([[AGENT_SESSION, 13, 0, "other", [], { visitFence: { visit: NX1 } }]]);
            const plain = harness({ visit: null, writeback: true });
            await plain.h.runTurn("agent-new", { turnIndex: 2 }, "runTurnV5");
            expect(endArgs(plain.calls)).toEqual([["agent-new", 2, 0, "other", []]]);
        });

        it("a continued session that names no visit: a workflow Stop is too_late live, and its end fences with a null visit", async () => {
            const none = harness({ visit: { nodeExecutionId: null, open: false, inherited: true }, writeback: true,
                requestIds: new Map([[91, `workflow-cycle-stop:${NX1}`]]), turn: liveTurn([control(91, "stop", "cycle ended")]) });
            const result = await none.h.runTurn(AGENT_SESSION, { turnIndex: 14, prompt: "a sub-agent's update" }, "runTurnV5");
            expect(result.type).toBe("completed");
            expect(none.aborts).toEqual([]);
            expect(none.fence.dropped).toEqual([[AGENT_SESSION, 91, 14]]);
            expect(endArgs(none.calls)).toEqual([[AGENT_SESSION, 14, 0, "other", [], { visitFence: { visit: null } }]]);
        });
    });

    // Review O-L1 (formal t4b, C1): a turn end from a saved result fences with the visit the live turn read, saved with
    // that result; it is not read again, so a newer named prompt recorded between the attempts cannot change it.
    describe("O-L1: the pre-saved retry fences with the visit saved with the result", () => {
        it("an inherited-visit turn's saved result keeps its visit: that visit's own Stop still stops the retried end", async () => {
            const dirs = lifecycleDirs();
            const sessionId = `${AGENT_SESSION}-${randomUUID()}`;
            let failures = 3;
            // Turn end as the catalog decides it: visit 1's own Stop is open; another visit's fence makes it too_late.
            const turnEnd = (_s, _turn, _cursor, _kind, _carried, options) => {
                if (failures > 0) { failures -= 1; throw new Error("database unavailable"); }
                return { stopped: !options?.visitFence || options.visitFence.visit === NX1, late: [] };
            };
            const { h, fence, calls } = harness({ visit: { nodeExecutionId: NX1, open: true, inherited: true }, writeback: true, turnEnd,
                lifecycle: dirs, turn: async () => { makeSessionLayout(dirs.sessionStateDir, sessionId); return { type: "error", message: "the model failed" }; } });
            const input = { turnIndex: 15, prompt: "a sub-agent's update", snapshot: { turnKey: "k15" } };
            await expect(h.runTurn(sessionId, input, "runTurnV5")).rejects.toThrow(/database unavailable/);
            // Between the attempts a newer visit's prompt is recorded: the session's inherited visit is now visit 2.
            fence.visit = { nodeExecutionId: NX2, open: true, inherited: true };
            const retried = await h.runTurn(sessionId, input, "runTurnV5");
            expect(h.session.runTurn).toHaveBeenCalledTimes(1);
            const ends = calls.filter(([name]) => name === "turnEnd").map(call => call[6]);
            expect(ends.at(-1)).toEqual({ visitFence: { visit: NX1 } });
            expect(retried.type).toBe("stopped");
            expect(fence.reads.filter(([name]) => name === "readTurnVisit")).toHaveLength(1);
        });

        it("a result saved without the fence (an older build) falls back to reading the turn visit again", () => {
            expect(savedTurnVisitFence({ type: "completed", turnVisitFence: { turn: 3, visit: NX1 } }, 3)).toEqual({ visit: NX1 });
            expect(savedTurnVisitFence({ type: "completed", turnVisitFence: { turn: 3, visit: null } }, 3)).toEqual({ visit: null });
            expect(savedTurnVisitFence({ type: "completed", turnVisitFence: { turn: 2, visit: NX1 } }, 3)).toBeUndefined();
            expect(savedTurnVisitFence({ type: "completed" }, 3)).toBeUndefined();
            expect(savedTurnVisitFence({ type: "completed", turnVisitFence: { turn: 3, visit: 7 } }, 3)).toBeUndefined();
            expect(savedTurnVisitFence(null, 3)).toBeUndefined();
        });
    });

    // Review RT-F1: when the model session reports a run aborted after a turn-control failure as unsettled, the activity
    // drops its warm session (destroyed, so the CLI stops and flushes) before turn end; a settled run keeps it.
    it("RT-F1: an unsettled run after a control failure drops the warm session before turn end; a settled one keeps it", async () => {
        for (const [unsettled, dropped] of [[true, 1], [false, 0]]) {
            const order = [];
            const { h, calls } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, writeback: true,
                turn: async () => ({ type: "error", message: "canceling statement due to statement timeout" }) });
            h.session.takeUnsettledRun = vi.fn(() => unsettled);
            h.sessionManager.invalidateWarmSession = vi.fn(async (...args) => { order.push(["invalidateWarmSession", ...args]); });
            h.catalog.turnEnd.mockImplementation(async (...args) => { order.push(["turnEnd"]); calls.push(["turnEnd", ...args]); return { stopped: false, late: [] }; });
            const result = await h.runTurn(AGENT_SESSION, { turnIndex: 16, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            expect(result.type).toBe("error");
            expect(h.session.takeUnsettledRun).toHaveBeenCalledTimes(1);
            expect(h.sessionManager.invalidateWarmSession).toHaveBeenCalledTimes(dropped);
            if (dropped) expect(order.map(([name]) => name)).toEqual(["invalidateWarmSession", "turnEnd"]);
            // Issue I1, review R3-3: bounded, so a disconnect the CLI never answers does not hold the session lock.
            if (dropped) expect(order[0].slice(1)).toEqual([AGENT_SESSION, { lockHeld: true, destroyDeadlineMs: 5_000 }]);
        }
    });

    // Review RT-F1-L1: when dropping the unsettled warm session fails, the attempt fails (retryable) before any turn end or
    // save, so nothing of the unsettled run is committed; the manager forgets the handle whatever fails (session-manager).
    it("RT-F1-L1: a failed drop of the unsettled warm session fails the attempt before turn end; nothing is committed", async () => {
        const { h, calls } = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false }, writeback: true,
            turn: async () => ({ type: "error", message: "canceling statement due to statement timeout" }) });
        h.session.takeUnsettledRun = vi.fn(() => true);
        h.sessionManager.invalidateWarmSession = vi.fn(async () => { throw new Error("the CLI did not answer the disconnect"); });
        await expect(h.runTurn(AGENT_SESSION, { turnIndex: 17, clientMessageIds: [promptId(NX2)] }, "runTurnV5"))
            .rejects.toThrow(/could not be dropped cleanly: the CLI did not answer the disconnect\. The turn is retried\./);
        expect(h.sessionManager.invalidateWarmSession).toHaveBeenCalledTimes(1);
        expect(calls.filter(([name]) => name === "turnEnd")).toEqual([]);
        expect(h.catalog.completeTurnWriteback).not.toHaveBeenCalled();
    });

    // A turn already queued for an agent step's session (or a session it started) when the deployment tightens
    // its step-kind policy is checked against the policy of the worker that runs it (after a restart, the new one), before
    // the model starts. It is refused with no model run and no retry; the orchestration then fails the step's visit.
    describe("a queued agent-step turn rechecks the step-kind policy before the model starts", () => {
        // One list for every identity (owner decision STEP-KINDS-IDENTITY), run for a default and an As Me (owner-bound) tree.
        beforeAll(() => { resetIdentityRegistryForTests(); registerRunAsMeIdentities(); });
        afterAll(() => resetIdentityRegistryForTests());
        const tightened = parseWorkflowStepKindPolicy("default=script");
        const regular = () => ({ identity: "default", binding: "ambient", mode: "default", provider: null, subject: null, rootSessionId: "root" });
        // An As Me tree with its owner: the identity the registry lists, bound to the signed-in owner of the root.
        const asMe = () => ({ identity: "user", binding: "owner-token-broker", mode: "user", provider: "test", subject: "alice-owner", rootSessionId: "root" });
        function restarted({ policy = tightened, identity = regular, distance = 0 } = {}) {
            const built = harness({ visit: { nodeExecutionId: NX2, open: true, inherited: false } });
            built.h.sessionManager.workflowStepKinds = policy;
            built.h.catalog.getSessionIdentity = vi.fn(async (sessionId) => identity(sessionId));
            built.fence.store.readWorkflowLineage = async (sessionId) => ({ sessionId, level: 2 + distance,
                agentRoot: { childSessionId: AGENT_SESSION, nodeExecutionId: NX2, workflowSessionId: "workflow-1", controllingSessionId: "parent", distance } });
            return built;
        }

        for (const [label, identity] of [["a default", regular], ["an As Me", asMe]]) {
            it(`${label} tree's agent step: its queued turn is refused under default=script: no model run, not retried`, async () => {
                const { h } = restarted({ identity });
                const result = await h.runTurn(AGENT_SESSION, { turnIndex: 3, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
                expect(result).toMatchObject({ type: "error", retryable: false });
                expect(result.message).toMatch(/WORKFLOW_STEP_KIND_NOT_ALLOWED/);
                expect(result.message).toMatch(/agent steps are not allowed: the deployment's PILOTSWARM_WORKFLOW_STEP_KINDS does not allow them/);
                expect(h.session.runTurn).not.toHaveBeenCalled();
            });
        }

        it("an As Me tree's agent step under Workflows off as you is refused, with no model run; a default tree's runs", async () => {
            // The As Me ("user") identity declares no Workflows (policy.features.workflows false).
            resetIdentityRegistryForTests(); registerRunAsMeIdentities({ userFeatures: { workflows: false } });
            const off = workflowStepKindPolicyFromEnv({});
            const asMeTree = restarted({ policy: off, identity: asMe });
            const refused = await asMeTree.h.runTurn(AGENT_SESSION, { turnIndex: 3, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
            expect(refused).toMatchObject({ type: "error", retryable: false });
            expect(refused.message).toMatch(/WORKFLOW_STEP_KIND_NOT_ALLOWED/);
            expect(refused.message).toMatch(/policy\.features\.workflows/);
            expect(asMeTree.h.session.runTurn).not.toHaveBeenCalled();
            const defaultTree = restarted({ policy: off, identity: regular });
            expect((await defaultTree.h.runTurn(AGENT_SESSION, { turnIndex: 3, clientMessageIds: [promptId(NX2)] }, "runTurnV5")).type).toBe("completed");
            expect(defaultTree.h.session.runTurn).toHaveBeenCalledTimes(1);
            resetIdentityRegistryForTests(); registerRunAsMeIdentities();
        });

        it("a sub-agent the agent step started is refused the same way", async () => {
            const { h } = restarted({ distance: 1 });
            const result = await h.runTurn("agent-sub", { turnIndex: 2, prompt: "[CHILD work]" }, "runTurnV5");
            expect(result).toMatchObject({ type: "error", retryable: false });
            expect(h.session.runTurn).not.toHaveBeenCalled();
        });

        for (const [label, identity] of [["a default", regular], ["an As Me", asMe]]) {
            it(`${label} tree's agent step runs with the step kinds unset: the worker's own policy from an empty environment, and no policy`, async () => {
                // PILOTSWARM_WORKFLOW_STEP_KINDS unset: the policy a worker reads (no list, Workflows on as you), checked with the identity.
                const fromEnv = workflowStepKindPolicyFromEnv({});
                expect(fromEnv).toEqual({ kinds: null });
                for (const policy of [fromEnv, null]) {
                    const allowed = restarted({ policy, identity });
                    const result = await allowed.h.runTurn(AGENT_SESSION, { turnIndex: 3, clientMessageIds: [promptId(NX2)] }, "runTurnV5");
                    expect(result.type, JSON.stringify(result)).toBe("completed");
                    expect(allowed.h.session.runTurn).toHaveBeenCalledTimes(1);
                }
            });
        }
    });
});
