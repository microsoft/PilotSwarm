/**
 * By design: an interrupted wait always resumes (owner decision 2026-12-13, issue 517).
 *
 * A session asks for a wait. A child update or a Workflow "ended" notice interrupts it, and the turn that
 * follows ends with a final answer. The rest of the wait then resumes and fires, also when every child and
 * every Workflow has settled. The session may take one more turn and answer again. That is accepted: no rule
 * may cancel a wait that the model asked for.
 *
 * Do not change these cases to expect a dropped wait. The note that the model receives says that the wait
 * resumes, so its words are part of the same promise.
 *
 * Each case drives the real latest orchestration with virtual time. No live model or database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowRuntimeSender, workflowUpdateHeader, workflowUpdateMessage } from "../../src/workflow/parent-messages.ts";

let mockSession;
let mockManager;

vi.mock("../../src/session-proxy.js", () => ({
    createSessionProxy: () => mockSession,
    createSessionManagerProxy: () => mockManager,
}));

const WORKFLOW = "aaaa0000-0000-4000-8000-000000000001";
const CHILD = "cccc0000-0000-4000-8000-000000000001";

function workflowEndedNotice(workflowSessionId, runId) {
    const header = workflowUpdateHeader({
        from: workflowSessionId,
        workflow: { name: "demo", version: "1.0.0" },
        run: runId,
        type: "ended",
        fields: [["status", "completed"], ["outcome", "done"], ["state", "finish"]],
    });
    return workflowUpdateMessage(
        header,
        `Workflow run ${runId} completed with outcome done.`,
        JSON.stringify({ sessionId: workflowSessionId, runId, status: "completed", outcome: "done" }),
    );
}

/** The orchestration's effects, answered by the test: scripted turn results, timed messages, a child listing. */
function createHarness({ turnResults, messages, childListing }) {
    const startMs = 1_750_000_000_000;
    const endMs = startMs + 300_000;
    let now = startMs;
    const turns = [];
    const recorded = [];
    const script = [...turnResults];
    const pending = messages
        .map((m, idx) => ({ idx, atMs: startMs + m.atMs, payload: JSON.stringify(m.payload) }))
        .sort((a, b) => a.atMs - b.atMs || a.idx - b.idx);
    const hasDue = () => pending.some((m) => m.atMs <= now);
    const nextDue = () => {
        const i = pending.findIndex((m) => m.atMs <= now);
        return i < 0 ? null : pending.splice(i, 1)[0].payload;
    };

    mockSession = new Proxy({}, {
        get: (_t, prop) => prop === "runTurn"
            ? (prompt) => { turns.push({ prompt, atMs: now - startMs }); return { effect: "runTurn" }; }
            : (...args) => ({ effect: `session.${String(prop)}`, args }),
    });
    mockManager = new Proxy({}, {
        get: (_t, prop) => (...args) => ({ effect: `manager.${String(prop)}`, args }),
    });

    const values = new Map();
    const ctx = {
        traceInfo: () => {},
        traceWarn: () => {},
        setCustomStatus: () => {},
        getValue: (k) => (values.has(k) ? values.get(k) : null),
        setValue: (k, v) => values.set(k, v),
        clearValue: (k) => values.delete(k),
        utcNow: () => ({ effect: "utcNow" }),
        newGuid: () => ({ effect: "newGuid" }),
        scheduleTimer: (ms) => ({ effect: "scheduleTimer", ms }),
        dequeueEvent: (name) => ({ effect: "dequeueEvent", name }),
        race: (left, right) => ({ effect: "race", left, right }),
        continueAsNewVersioned: (input, version) => ({ effect: "continueAsNew", input, version }),
        hasQueuedEvents: () => hasDue(),
    };

    let guidSeq = 1;
    const resolve = (effect) => {
        if (!effect || typeof effect !== "object") return undefined;
        switch (effect.effect) {
            case "utcNow":
                return now;
            case "newGuid":
                return `00000000-0000-4000-8000-${String(guidSeq++).padStart(12, "0")}`;
            case "dequeueEvent": {
                const due = nextDue();
                if (due != null) return due;
                if (pending.length > 0 && pending[0].atMs <= endMs) {
                    now = pending[0].atMs;
                    return pending.shift().payload;
                }
                return { effect: "IDLE_BLOCKED" };
            }
            case "runTurn": {
                if (script.length === 0) throw new Error(`runTurn past script (turn #${turns.length})`);
                return script.shift();
            }
            case "race": {
                const sides = [effect.left, effect.right];
                const dequeueIx = sides.findIndex((s) => s?.effect === "dequeueEvent");
                const timerIx = sides.findIndex((s) => s?.effect === "scheduleTimer");
                if (dequeueIx >= 0 && hasDue()) return { index: dequeueIx, value: nextDue() };
                const fireAt = now + (timerIx >= 0 ? sides[timerIx].ms : 0);
                if (dequeueIx >= 0 && pending.length > 0 && pending[0].atMs < fireAt && pending[0].atMs <= endMs) {
                    now = pending[0].atMs;
                    return { index: dequeueIx, value: pending.shift().payload };
                }
                if (fireAt <= endMs) {
                    now = fireAt;
                    return { index: timerIx };
                }
                return { effect: "HORIZON_REACHED" };
            }
            case "manager.recordSessionEvent":
                for (const e of effect.args[1] ?? []) recorded.push(e);
                return undefined;
            case "manager.listChildSessions":
                return JSON.stringify(childListing(turns.length));
            case "manager.getSessionStatus":
                return JSON.stringify({ status: "idle" });
            case "manager.getWorkerSessionPolicy":
                return { policy: null, allowedAgentNames: [] };
            case "manager.listModels":
                return [];
            case "manager.resolveAgentConfig":
            case "manager.loadKnowledgeIndex":
            case "manager.getOrchestrationStats":
                return null;
            default:
                return undefined;
        }
    };
    return { ctx, turns, recorded, resolve };
}

/** Runs the latest orchestration until it blocks on its queue with nothing left to deliver. */
async function runSession(harness, inputOverrides = {}) {
    const { DURABLE_SESSION_LATEST_VERSION } = await import("../../src/orchestration-version.ts");
    const mod = await import("../../src/orchestration.ts");
    const handler = mod[`durableSessionOrchestration_${DURABLE_SESSION_LATEST_VERSION.replace(/\./g, "_")}`];
    let gen = handler(harness.ctx, {
        sessionId: "parent-session",
        config: { model: "azure-openai:gpt-5.4-mini" },
        iteration: 0,
        isSystem: false,
        blobEnabled: false,
        idleTimeout: -1,
        ...inputOverrides,
    });
    let input;
    let thrown = null;
    for (let step = 0; step < 600; step += 1) {
        const next = thrown ? gen.throw(thrown) : gen.next(input);
        thrown = null;
        if (next.done) return "return";
        const effect = next.value;
        if (effect?.effect === "continueAsNew") {
            gen = handler(harness.ctx, effect.input);
            input = undefined;
            continue;
        }
        try {
            input = harness.resolve(effect);
        } catch (err) {
            thrown = err;
            input = undefined;
            continue;
        }
        if (input?.effect === "IDLE_BLOCKED") return "idle";
        if (input?.effect === "HORIZON_REACHED") return "horizon";
    }
    throw new Error("runSession exceeded its step limit");
}

const waitsCompleted = (h) => h.recorded.filter((e) => e.eventType === "session.wait_completed");

describe("by design (owner decision 2026-12-13, issue 517): an interrupted wait always resumes", () => {
    beforeEach(() => { mockSession = null; mockManager = null; });

    it("a child update interrupts a wait, the turn ends with a final answer, every child has settled: the wait resumes and fires", async () => {
        const h = createHarness({
            turnResults: [
                { type: "wait", seconds: 180, reason: "Child working", content: "Waiting on the child." },
                { type: "completed", content: "The child finished. Here is the answer." },
                { type: "completed", content: "The wait is over. Nothing more to do." },
            ],
            messages: [
                { atMs: 0, payload: { prompt: "Start the child and wait for it." } },
                { atMs: 10_000, payload: { prompt: `[CHILD_UPDATE from=${CHILD} type=completed iter=1 state=idle]\nThe child is done.` } },
            ],
            // The only child is at work until its update, and idle after it: nothing is left to wait for.
            // The update is buffered for 30 seconds, so it interrupts the wait at 40 seconds.
            childListing: (turnCount) => [
                { orchId: `session-${CHILD}`, sessionId: CHILD, sessionKind: "agent", status: turnCount < 2 ? "running" : "idle" },
            ],
        });

        expect(await runSession(h, {
            subAgents: [{ orchId: `session-${CHILD}`, sessionId: CHILD, task: "work", status: "running", expectsReport: true }],
        })).toBe("idle");

        expect(h.turns[1].prompt, "the note says that the wait resumes").toContain(
            "40s elapsed, 140s remain. Review the updates and continue your task now. "
            + "The remaining wait will be resumed automatically after this turn completes.",
        );
        expect(h.turns, "the rest of the wait fires as one more turn").toHaveLength(3);
        expect(waitsCompleted(h)).toHaveLength(1);
        expect(h.turns[2].prompt).toContain("The 140 second wait is now complete.");
    });

    it("a Workflow \"ended\" notice interrupts a wait, the turn ends with a final answer, the Workflow has ended: the wait resumes and fires", async () => {
        const h = createHarness({
            turnResults: [
                { type: "wait", seconds: 45, reason: "Workflow run in progress", content: "Started the Workflow." },
                { type: "completed", content: "The Workflow finished with outcome done." },
                { type: "completed", content: "The wait is over. Nothing more to do." },
            ],
            messages: [
                { atMs: 0, payload: { prompt: "Run the Workflow and wait for it." } },
                {
                    atMs: 10_000,
                    payload: {
                        prompt: workflowEndedNotice(WORKFLOW, "run-1"),
                        sender: workflowRuntimeSender("ended"),
                        clientMessageIds: [`workflow:${WORKFLOW}:run-1:terminal`],
                    },
                },
            ],
            // The only Workflow runs until its notice, and has ended after it: nothing is left to wait for.
            childListing: (turnCount) => [
                { orchId: `session-${WORKFLOW}`, sessionId: WORKFLOW, sessionKind: "workflow", status: turnCount < 2 ? "running" : "completed" },
            ],
        });

        expect(await runSession(h)).toBe("idle");

        expect(h.turns[1].prompt, "the note says that the wait resumes").toContain(
            "10s elapsed, 35s remain. Reply to the message. The timer will be automatically resumed after your reply.",
        );
        expect(h.turns, "the rest of the wait fires as one more turn").toHaveLength(3);
        expect(waitsCompleted(h)).toHaveLength(1);
        expect(h.turns[2].prompt).toContain("The 35 second wait is now complete.");
    });
});
