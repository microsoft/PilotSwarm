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

/**
 * A fake CMS that keeps a session's events as the real one does for these cases: turn start writes a record that has
 * no client message id only for a turn above the highest one started (cms_turn_start), and the read returns the
 * newest events of the asked types, oldest first (cms_get_session_events_before).
 */
function transcriptCatalog(seed = []) {
    const events = seed.map((event, index) => ({ sessionId: "child-1", seq: index + 1, ...event }));
    let turnHigh = -1;
    const reads = [];
    const extras = {
        setActiveTurnIndex: vi.fn(async () => {}),
        turnStart: vi.fn(async (sessionId, turn, records) => {
            if (turn > turnHigh) for (const record of records) events.push({ sessionId, seq: events.length + 1, ...record });
            turnHigh = Math.max(turnHigh, turn);
            return { stopped: false, controls: [] };
        }),
        completeTurnWriteback: vi.fn(async () => false),
        turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        getSessionEventsBefore: vi.fn(async (_sessionId, _before, limit, types) => {
            reads.push(types);
            return events.filter((event) => !types || types.includes(event.eventType)).slice(-(limit ?? 1000));
        }),
    };
    const userMessages = () => events.filter((event) => event.eventType === "user.message").map((event) => event.data);
    /** The reads this change makes: of user messages, then (an empty result only) of answers. */
    const transcriptReads = () => reads.filter((types) => types?.length === 1 && (types[0] === "user.message" || types[0] === "assistant.message"));
    return { extras, events, userMessages, transcriptReads };
}

/** One runTurnV4 attempt against a transcript catalog. */
async function attempt(cms, input) {
    const h = makeRunTurnHarness({ catalogExtras: cms.extras });
    return h.runTurn("child-1", input, "runTurnV4");
}

/**
 * The inputs the orchestration gives the attempts of one kickoff (opening-prompt-native.test.js reads them from the
 * real orchestration): the first carries the bootstrap flag; a retry and the fresh attempt after a lossy handoff carry
 * the sender and no flag. A returned error raises the turn index; a thrown one keeps it.
 */
const FIRST = { prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, turnIndex: 0, retryCount: 0 };
const retryOf = (turnIndex, retryCount = 1) => ({ prompt: TASK, sender: SPAWN_SENDER, turnIndex, retryCount });
const freshOf = (turnIndex) => ({ prompt: TASK, sender: SPAWN_SENDER, turnIndex, retryCount: 0 });
const MARKED = { content: TASK, sender: SPAWN_SENDER, bootstrap: true };

describe("issue 513: every later attempt of the opening prompt leaves it recorded once", () => {
    it("a retry records it when the first attempt failed before its turn start", async () => {
        const cms = transcriptCatalog();
        // The first attempt threw before turn start: nothing is recorded and the turn index stays.
        const result = await attempt(cms, retryOf(0));
        expect(result.type).toBe("completed");
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("a retry records nothing when the first attempt recorded it", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        // The first attempt returned an error after its turn start: its retry has the next turn index.
        await attempt(cms, retryOf(1));
        await attempt(cms, retryOf(2, 2));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("the fresh attempt after a lossy handoff records nothing when an earlier attempt recorded it", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        for (const [turn, count] of [[1, 1], [2, 2], [3, 3]]) await attempt(cms, retryOf(turn, count));
        // Retry count 0, no flag, a turn index above every started turn: turn start would write its record.
        await attempt(cms, freshOf(4));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("the fresh attempt after a lossy handoff records it, marked, when no attempt reached its turn start", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, freshOf(0));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("a retry records nothing in a transcript that has answers and no opening prompt (a session from before this change)", async () => {
        const cms = transcriptCatalog([{ eventType: "assistant.message", data: { content: "an earlier answer" } }]);
        await attempt(cms, retryOf(3));
        expect(cms.userMessages()).toEqual([]);
    });

    it("a read that fails keeps the earlier rule: a retry records nothing, a first attempt records the prompt", async () => {
        const failing = () => {
            const cms = transcriptCatalog();
            cms.extras.getSessionEventsBefore = vi.fn(async (_sessionId, _before, _limit, types) => {
                if (types?.includes("user.message")) throw new Error("database unavailable");
                return [];
            });
            return cms;
        };
        const retried = failing();
        expect((await attempt(retried, retryOf(0))).type).toBe("completed");
        expect(retried.userMessages()).toEqual([]);
        const fresh = failing();
        expect((await attempt(fresh, freshOf(0))).type).toBe("completed");
        expect(fresh.userMessages()).toEqual([{ content: TASK, sender: SPAWN_SENDER }]);
    });

    it("a first attempt with the flag reads nothing to decide", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        expect(cms.userMessages()).toEqual([MARKED]);
        expect(cms.transcriptReads()).toEqual([]);
    });
});

describe("issue 513: an ordinary message from an agent is not taken for the opening prompt", () => {
    const PARENT = { kind: "agent", sessionId: "mgr-1", display: "parent agent" };

    it("a later message is recorded as before, with no marker", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        await attempt(cms, { prompt: "Also check the indexes.", sender: PARENT, turnIndex: 1 });
        expect(cms.userMessages()).toEqual([MARKED, { content: "Also check the indexes.", sender: PARENT }]);
    });

    it("a message that repeats the opening prompt's text, from another sender stamp, is recorded", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        // message_agent stamps "parent agent"; only the kickoff carries the kickoff's stamp.
        await attempt(cms, { prompt: TASK, sender: PARENT, turnIndex: 1 });
        expect(cms.userMessages()).toEqual([MARKED, { content: TASK, sender: PARENT }]);
    });

    it("its retry records nothing, as before", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        await attempt(cms, { prompt: "Also check the indexes.", sender: PARENT, turnIndex: 1, retryCount: 1 });
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("the first message of an empty transcript is the session's first prompt and gets the marker", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, { prompt: "Start polling train M66.", sender: PARENT, turnIndex: 0 });
        expect(cms.userMessages()).toEqual([{ content: "Start polling train M66.", sender: PARENT, bootstrap: true }]);
    });

    it("a runtime notice, a message with a client message id and a person's prompt are recorded as before, with no read", async () => {
        const person = { kind: "user", provider: "entra", subject: "abc", display: "Affan Dar" };
        const cases = [
            { prompt: "[SESSION_MESSAGE request_id=r1 from=mgr-1 subject=Review expects_response=false]\nRequest body:\nLook at this.", sender: PARENT },
            { prompt: "[CHILD_UPDATE from=c2 type=completed iter=1 verdict=success]\nDone.", sender: PARENT },
            { prompt: "A workflow step's task.", sender: PARENT, clientMessageIds: ["workflow:w1:agent:nx-1"] },
            { prompt: "hello", sender: person },
            { prompt: "a prompt with no sender" },
        ];
        for (const input of cases) {
            const cms = transcriptCatalog();
            await attempt(cms, { turnIndex: 0, ...input });
            const recorded = cms.events.filter(promptRecord);
            expect(recorded, input.prompt).toHaveLength(1);
            expect("bootstrap" in recorded[0].data, input.prompt).toBe(false);
            expect(cms.transcriptReads(), input.prompt).toEqual([]);
        }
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

describe("issue 513: mayRerunOpeningPrompt and openingPromptRerunState", () => {
    it("a prompt may be a later attempt of the opening prompt only with its shape: an agent or system sender, no flag, no id, its own words", () => {
        const { mayRerunOpeningPrompt } = sessionProxy;
        expect(typeof mayRerunOpeningPrompt).toBe("function");
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, TASK)).toBe(true);
        expect(mayRerunOpeningPrompt({ sender: { kind: "system", display: "dobby kickoff" }, clientMessageIds: [] }, TASK)).toBe(true);
        // The first attempt has the flag and is decided without the transcript.
        expect(mayRerunOpeningPrompt({ bootstrap: true, sender: SPAWN_SENDER }, TASK)).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: { kind: "user", provider: "entra", subject: "abc" } }, TASK)).toBe(false);
        expect(mayRerunOpeningPrompt({}, TASK)).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER, clientMessageIds: ["x1"] }, TASK)).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, SYSTEM_ONLY_TURN_PROMPT)).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, CARRIED_STEERS_WAKE_PROMPT)).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, "The 30 second wait is now complete.")).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, "[CHILD_UPDATE from=c2 type=completed]\nDone.")).toBe(false);
        expect(mayRerunOpeningPrompt({ sender: SPAWN_SENDER }, "  ")).toBe(false);
    });

    it("the transcript says recorded, empty or other, and reads answers only when it holds no user message", async () => {
        const { openingPromptRerunState } = sessionProxy;
        expect(typeof openingPromptRerunState).toBe("function");
        const stateOf = async (seed, sender = SPAWN_SENDER) => {
            const cms = transcriptCatalog(seed);
            return [await openingPromptRerunState(cms.extras, "child-1", TASK, sender), cms.transcriptReads().map((types) => types[0])];
        };
        const user = (data) => ({ eventType: "user.message", data });
        expect(await stateOf([])).toEqual(["empty", ["user.message", "assistant.message"]]);
        expect(await stateOf([user(MARKED)])).toEqual(["recorded", ["user.message"]]);
        // The marker with another text, another sender stamp, or no marker: not this prompt's record.
        expect(await stateOf([user({ ...MARKED, content: "another task" })])).toEqual(["other", ["user.message"]]);
        expect(await stateOf([user(MARKED)], { ...SPAWN_SENDER, display: "parent agent" })).toEqual(["other", ["user.message"]]);
        expect(await stateOf([user({ content: TASK, sender: SPAWN_SENDER })])).toEqual(["other", ["user.message"]]);
        expect(await stateOf([{ eventType: "assistant.message", data: { content: "an answer" } }]))
            .toEqual(["other", ["user.message", "assistant.message"]]);
        // The record is found among the newest user messages, behind a held copy.
        expect(await stateOf([user(MARKED), user({ content: TASK, budgetQueued: true, sender: SPAWN_SENDER })])).toEqual(["recorded", ["user.message"]]);
    });
});
