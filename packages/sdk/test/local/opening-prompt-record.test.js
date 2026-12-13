/**
 * Issue 513: a session's opening prompt is recorded as a message.
 *
 * A session that an agent, an agent definition or a Workflow starts gets its first prompt as a bootstrap prompt with a
 * sender. The runTurn activity recorded no bootstrap prompt, so the session's transcript started at the agent's first
 * answer. It now records the bootstrap prompt that somebody sent (it carries a sender), once, with the marker
 * `bootstrap: true`. The bootstrap prompts the runtime makes for itself stay unrecorded.
 *
 * The activity runs with a fake session manager, model session and catalog (run-turn-activity-harness): no database
 * and no model.
 */
import { describe, expect, it, vi } from "vitest";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import * as sessionProxy from "../../src/session-proxy.ts";
import { CARRIED_STEERS_WAKE_PROMPT } from "../../src/turn-control-contract.ts";
import { appendSystemContextBlock } from "../../src/prompt-system-context.ts";

const { SYSTEM_ONLY_TURN_PROMPT } = sessionProxy;

const TASK = "Review the schema for races.\nReport each one with its table.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };

/** A fake turn-control catalog: it keeps the calls, so a test reads the records the activity gave turn start. */
function turnControlCatalog(extra = {}) {
    const calls = [];
    const extras = {
        setActiveTurnIndex: vi.fn(async (...args) => { calls.push(["setActiveTurnIndex", ...args]); }),
        turnStart: vi.fn(async (...args) => { calls.push(["turnStart", ...args]); return { stopped: false, controls: [] }; }),
        completeTurnWriteback: vi.fn(async () => false),
        turnEnd: vi.fn(async (...args) => { calls.push(["turnEnd", ...args]); return { stopped: false, late: [] }; }),
        ...extra,
    };
    return { calls, extras };
}

/** The prompt records one runTurnV4 attempt gives turn start. */
async function recordsOf(input, catalogExtra = {}) {
    const v4 = turnControlCatalog(catalogExtra);
    const h = makeRunTurnHarness({ catalogExtras: v4.extras });
    const result = await h.runTurn("child-1", input, "runTurnV4");
    const start = v4.calls.find((call) => call[0] === "turnStart");
    return { records: start ? start[3] : null, result, h, v4 };
}

const promptRecord = (event) => event.eventType === "user.message" || event.eventType === "system.message";

describe("issue 513: the first attempt records a session's opening prompt", () => {
    it("a spawn's task goes to turn start as one user.message with its sender and the bootstrap marker", async () => {
        const { records, h } = await recordsOf({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER });
        expect(records).toEqual([
            { eventType: "user.message", data: { content: TASK, sender: SPAWN_SENDER, bootstrap: true } },
        ]);
        // Turn start writes it; the activity does not write it a second time itself.
        expect(h.recordedEvents.filter(promptRecord)).toEqual([]);
    });

    it("every start path's sender is recorded as it was stamped", async () => {
        const senders = [
            { kind: "system", display: "dobby kickoff", origin: "api" },               // createAgentSession, the definition's initialPrompt
            { kind: "agent", sessionId: "mgr-1", display: "agent-manager · opening message" }, // create_agent_session with a prompt
            { kind: "system", display: "dobby kickoff" },                              // create_agent_session without one
            { kind: "agent", sessionId: "mgr-1", display: "parent agent · task" },     // the spawnChildSession activity
            { kind: "system", display: "release-train@1.2.0 kickoff", origin: "api" }, // a session for a Workflow
            { kind: "system", display: "regen distiller seed" },                       // a regeneration distiller's seed
        ];
        for (const sender of senders) {
            const { records } = await recordsOf({ prompt: TASK, bootstrap: true, sender });
            expect(records, sender.display).toEqual([
                { eventType: "user.message", data: { content: TASK, sender, bootstrap: true } },
            ]);
        }
    });

    it("the turn's system note stays first, and the note is not part of the recorded prompt", async () => {
        const { records } = await recordsOf({
            prompt: appendSystemContextBlock(TASK, "turn note"), bootstrap: true, sender: SPAWN_SENDER,
            config: { turnSystemPrompt: "turn note", systemContextInPrompt: true },
        });
        expect(records.map((record) => [record.eventType, record.data.bootstrap])).toEqual([
            ["system.message", undefined],
            ["user.message", true],
        ]);
        expect(records[1].data.content).toBe(TASK);
    });

    it("the activity name without turn control (runTurnV3) writes the record itself", async () => {
        const v3 = turnControlCatalog();
        const h = makeRunTurnHarness({ catalogExtras: v3.extras });
        await h.runTurn("child-1", { prompt: TASK, bootstrap: true, sender: SPAWN_SENDER }, "runTurnV3");
        expect(h.recordedEvents.filter(promptRecord)).toEqual([
            { eventType: "user.message", data: { content: TASK, sender: SPAWN_SENDER, bootstrap: true } },
        ]);
        expect(v3.calls.some((call) => call[0] === "turnStart")).toBe(false);
    });
});

describe("issue 513: a retried first turn records the opening prompt once", () => {
    const retry = { prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, retryCount: 1, turnIndex: 1 };
    const recorded = (data) => ({ sessionId: "child-1", seq: 3, eventType: "user.message", data });

    it("a retry adds the record when no earlier attempt recorded the prompt", async () => {
        const getSessionEvents = vi.fn(async () => []);
        const { records } = await recordsOf(retry, { getSessionEvents });
        expect(records).toEqual([
            { eventType: "user.message", data: { content: TASK, sender: SPAWN_SENDER, bootstrap: true } },
        ]);
        // It reads the session's first prompt records, of the two prompt event types only.
        expect(getSessionEvents).toHaveBeenCalledTimes(1);
        expect(getSessionEvents.mock.calls[0][0]).toBe("child-1");
        expect(getSessionEvents.mock.calls[0][3]).toEqual(["user.message", "system.message"]);
    });

    it("a retry adds nothing when an earlier attempt recorded it (the marker is there)", async () => {
        const getSessionEvents = vi.fn(async () => [recorded({ content: TASK, sender: SPAWN_SENDER, bootstrap: true })]);
        const { records, result } = await recordsOf(retry, { getSessionEvents });
        expect(records).toEqual([]);
        expect(result.type).toBe("completed");
    });

    it("a retry adds nothing when the hold path already recorded the same text", async () => {
        const held = recorded({ content: TASK, budgetQueued: true, sender: { kind: "system", display: "agent kickoff" } });
        const { records } = await recordsOf(retry, { getSessionEvents: vi.fn(async () => [held]) });
        expect(records).toEqual([]);
    });

    it("a retry adds nothing when the read fails, and the turn still runs", async () => {
        const getSessionEvents = vi.fn(async () => { throw new Error("database unavailable"); });
        const { records, result, h } = await recordsOf(retry, { getSessionEvents });
        expect(records).toEqual([]);
        expect(result.type).toBe("completed");
        expect(h.session.runTurn).toHaveBeenCalledTimes(1);
    });

    it("a first attempt does not read the session's events to decide", async () => {
        const getSessionEvents = vi.fn(async () => []);
        const { records } = await recordsOf({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER }, { getSessionEvents });
        expect(records).toHaveLength(1);
        expect(getSessionEvents).not.toHaveBeenCalled();
    });
});

describe("issue 513: the runtime's own bootstrap prompts stay out of the transcript", () => {
    it("a bootstrap prompt with no sender is not recorded (a model switch's continue prompt, a regeneration's grounding prompt)", async () => {
        for (const prompt of ["Continue on gpt-5.", "You are resuming a regenerated session. Read the package below."]) {
            const { records } = await recordsOf({ prompt, bootstrap: true });
            expect(records, prompt).toEqual([]);
        }
    });

    it("a system-only turn is not recorded, whoever queued its wake-up", async () => {
        const wake = { kind: "system", display: "provider budget" };
        const bare = await recordsOf({ prompt: SYSTEM_ONLY_TURN_PROMPT, bootstrap: true, sender: wake });
        expect(bare.records).toEqual([]);
        const withNote = await recordsOf({
            prompt: appendSystemContextBlock(SYSTEM_ONLY_TURN_PROMPT, "The budget changed."), bootstrap: true, sender: wake,
            config: { turnSystemPrompt: "The budget changed.", systemContextInPrompt: true },
        });
        expect(withNote.records.map((record) => record.eventType)).toEqual(["system.message"]);
    });

    it("the wake-up of a held session records nothing: the hold path recorded the kickoff when it held it", async () => {
        const { records, h } = await recordsOf({
            prompt: SYSTEM_ONLY_TURN_PROMPT, bootstrap: true, sender: { kind: "system", display: "provider budget" },
            stashedPrompts: [TASK],
        });
        expect(records).toEqual([]);
        // The held kickoff still reaches the model.
        expect(h.session.runTurn.mock.calls[0][0]).toContain(TASK);
    });

    it("a turn that only runs carried steers records nothing", async () => {
        const { records } = await recordsOf({
            turnIndex: 6, prompt: CARRIED_STEERS_WAKE_PROMPT, bootstrap: true, sender: SPAWN_SENDER,
            carriedSteers: [{ seq: 5, text: "carried guidance" }],
        });
        expect(records).toEqual([]);
    });

    it("a person's prompt is recorded as before, with no bootstrap marker", async () => {
        const person = { kind: "user", provider: "entra", subject: "abc", display: "Affan Dar" };
        const { records } = await recordsOf({ prompt: "hello", sender: person, clientMessageIds: ["x1"] });
        expect(records).toEqual([
            { eventType: "user.message", data: { content: "hello", clientMessageIds: ["x1"], sender: person } },
        ]);
        expect("bootstrap" in records[0].data).toBe(false);
    });
});

describe("issue 513: isSessionOpeningPrompt", () => {
    it("is true only for a bootstrap prompt that somebody sent", () => {
        const { isSessionOpeningPrompt } = sessionProxy;
        expect(typeof isSessionOpeningPrompt).toBe("function");
        expect(isSessionOpeningPrompt({ bootstrap: true, sender: SPAWN_SENDER }, TASK)).toBe(true);
        expect(isSessionOpeningPrompt({ bootstrap: true, sender: { kind: "system", display: "dobby kickoff" } }, TASK)).toBe(true);
        expect(isSessionOpeningPrompt({ bootstrap: true }, "Continue on gpt-5.")).toBe(false);
        expect(isSessionOpeningPrompt({ bootstrap: true, sender: { kind: "system", display: "provider budget" } }, SYSTEM_ONLY_TURN_PROMPT)).toBe(false);
        expect(isSessionOpeningPrompt({ sender: { kind: "user", provider: "entra", subject: "abc" } }, "hello")).toBe(false);
        // A sender nobody could have stamped is no sender.
        expect(isSessionOpeningPrompt({ bootstrap: true, sender: { kind: "robot" } }, TASK)).toBe(false);
        expect(isSessionOpeningPrompt({ bootstrap: true, sender: SPAWN_SENDER }, "   ")).toBe(false);
    });
});
