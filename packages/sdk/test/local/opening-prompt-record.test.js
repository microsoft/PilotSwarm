/**
 * Issue 513: a session's opening prompt is recorded as a message.
 *
 * A session that an agent, an agent definition or a Workflow starts gets its first prompt as a bootstrap prompt with a
 * sender. The runTurn activity recorded no bootstrap prompt, so the session's transcript started at the agent's first
 * answer. It now records the bootstrap prompt that somebody sent (it carries a sender), once, with the marker
 * `bootstrap: true`. The bootstrap prompts the runtime makes for itself stay unrecorded.
 *
 * Orchestration 1.0.88 keeps the bootstrap flag on every attempt of a prompt, and tells a later attempt when an
 * earlier one already ran its record step (`promptRecorded`). The activity decides from that input alone: it reads
 * no transcript.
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
 * no client message id only for a turn above the highest one started (cms_turn_start); the activity's own event
 * writes land (session.turn_started); the end-of-turn write adds session.turn_completed
 * (cms_complete_turn_writeback); and the read returns the newest events of the asked types, oldest first
 * (cms_get_session_events_before). `push` adds an event as another writer does (the orchestration's lossy handoff).
 */
function transcriptCatalog(seed = []) {
    const events = [];
    const push = (event, sessionId = "child-1") => { events.push({ sessionId, seq: events.length + 1, ...event }); };
    seed.forEach((event) => push(event));
    let turnHigh = -1;
    const reads = [];
    const extras = {
        setActiveTurnIndex: vi.fn(async () => {}),
        recordEvents: vi.fn(async (sessionId, recorded) => { for (const event of recorded) push(event, sessionId); }),
        turnStart: vi.fn(async (sessionId, turn, records) => {
            if (turn > turnHigh) for (const record of records) push(record, sessionId);
            turnHigh = Math.max(turnHigh, turn);
            return { stopped: false, controls: [] };
        }),
        completeTurnWriteback: vi.fn(async (input) => {
            push({ eventType: "session.turn_completed", data: { iteration: input.turnIndex, resultType: input.resultType } }, input.sessionId);
            return false;
        }),
        turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
        getSessionEventsBefore: vi.fn(async (_sessionId, _before, limit, types) => {
            reads.push(types);
            return events.filter((event) => !types || types.includes(event.eventType)).slice(-(limit ?? 1000));
        }),
    };
    const userMessages = () => events.filter((event) => event.eventType === "user.message").map((event) => event.data);
    /** The reads this change makes, by their first type: of user messages, then of what the answer to that needs. */
    const transcriptReads = () => reads
        .filter((types) => ["user.message", "assistant.message", "session.lossy_handoff", "session.turn_started"].includes(types?.[0]))
        .map((types) => types[0]);
    return { extras, events, push, userMessages, transcriptReads };
}

/** The session orchestration's lossy handoff event, as orchestration/turn.ts writes it before the fresh attempt. */
const LOSSY_HANDOFF = {
    eventType: "session.lossy_handoff",
    data: {
        message: "Live Copilot connection stayed unavailable after 3 retries.", error: "Connection is closed", phase: "turn.result.error",
        retries: 3, retryDelaySeconds: 15, nextStep: "release_affinity_and_resume_on_any_worker",
    },
};
/** The worker's own lossy replay event (a session whose resumable state is missing): no handoff of a prompt. */
const WORKER_LOSSY_REPLAY = {
    eventType: "session.lossy_handoff",
    data: {
        cause: "missing_resumable_state_before_run_turn", message: "replaying", recoveryMode: "fresh_session_replay",
        nextStep: "replay_pending_turn_with_recreated_copilot_session", iteration: 1,
    },
};

/** One runTurnV4 attempt against a transcript catalog. */
async function attempt(cms, input) {
    const h = makeRunTurnHarness({ catalogExtras: cms.extras });
    return h.runTurn("child-1", input, "runTurnV4");
}

/**
 * The inputs that orchestration 1.0.88 gives the attempts of one kickoff (opening-prompt-native.test.js reads them
 * from the real orchestration). Every attempt carries the bootstrap flag and the sender. A thrown attempt keeps the
 * turn index, so turn start itself writes the record once. A returned error raises the turn index, and every attempt
 * after it carries `promptRecorded: true`: the attempt that returned ran its turn start, which wrote the record.
 */
const FIRST = { prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, turnIndex: 0, retryCount: 0 };
const recorded = (flag) => (flag ? { promptRecorded: true } : {});
const retryOf = (turnIndex, retryCount = 1, promptRecorded = false) =>
    ({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, turnIndex, retryCount, ...recorded(promptRecorded) });
const freshOf = (turnIndex, promptRecorded = false) =>
    ({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, turnIndex, retryCount: 0, ...recorded(promptRecorded) });
/** The same text from the same sender as a new message (message_agent, message_agent_session): no flag. */
const repeatOf = (turnIndex) => ({ prompt: TASK, sender: SPAWN_SENDER, turnIndex, retryCount: 0 });
const MARKED = { content: TASK, sender: SPAWN_SENDER, bootstrap: true };
const PLAIN = { content: TASK, sender: SPAWN_SENDER };

describe("issue 513: every later attempt of the opening prompt leaves it recorded once", () => {
    it("a retry records it when the first attempt threw before its turn start", async () => {
        const cms = transcriptCatalog();
        // The first attempt threw before turn start: nothing is recorded and the turn index stays.
        const result = await attempt(cms, retryOf(0));
        expect(result.type).toBe("completed");
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("a retry records nothing more when the first attempt threw after its turn start", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        // The same turn index: turn start writes a record without ids on the turn's first start only.
        await attempt(cms, retryOf(0));
        await attempt(cms, retryOf(0, 2));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("a retry records nothing more when the first attempt returned an error", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        // A returned error raises the turn index. The orchestration says that the record step ran.
        await attempt(cms, retryOf(1, 1, true));
        await attempt(cms, retryOf(2, 2, true));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("the fresh attempt after a lossy handoff records nothing more when an attempt returned", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        for (const [turn, count] of [[1, 1], [2, 2], [3, 3]]) await attempt(cms, retryOf(turn, count, true));
        cms.push(LOSSY_HANDOFF);
        // Retry count 0 and a turn index above every started turn: turn start would write a record it got.
        await attempt(cms, freshOf(4, true));
        expect(cms.userMessages()).toEqual([MARKED]);
        // The same sender sends the same text again after that attempt ran: a new message, recorded.
        await attempt(cms, repeatOf(5));
        expect(cms.userMessages()).toEqual([MARKED, PLAIN]);
    });

    it("the fresh attempt after a lossy handoff of thrown attempts leaves the decision to turn start", async () => {
        // No attempt reached its turn start: the fresh attempt records the prompt, marked.
        const none = transcriptCatalog([LOSSY_HANDOFF]);
        await attempt(none, freshOf(0));
        expect(none.userMessages()).toEqual([MARKED]);
        // One attempt started the turn and then threw: the fresh attempt has the same turn index and records nothing.
        const one = transcriptCatalog();
        await attempt(one, FIRST);
        one.push(LOSSY_HANDOFF);
        await attempt(one, freshOf(0));
        expect(one.userMessages()).toEqual([MARKED]);
    });

    it("audit finding 1a: after a lossy handoff of another prompt, a real repeat of the opening prompt is recorded", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        // Another prompt's attempts lose the connection, and no turn has started since the handoff. The transcript
        // then looks as it does before the fresh attempt of the opening prompt.
        cms.push(LOSSY_HANDOFF);
        await attempt(cms, repeatOf(1));
        expect(cms.userMessages()).toEqual([MARKED, PLAIN]);
    });

    it("audit finding 1b: no attempt records the opening prompt twice, and none reads the transcript", async () => {
        const cms = transcriptCatalog();
        // A transcript read would fail. No attempt makes one.
        cms.extras.getSessionEventsBefore = vi.fn(async () => { throw new Error("database unavailable"); });
        await attempt(cms, FIRST);
        await attempt(cms, retryOf(0));
        await attempt(cms, retryOf(1, 2, true));
        cms.push(LOSSY_HANDOFF);
        await attempt(cms, freshOf(2, true));
        expect(cms.userMessages()).toEqual([MARKED]);
        expect(cms.extras.getSessionEventsBefore).not.toHaveBeenCalled();
    });

    it("without a lossy handoff, the same text from the same sender is a new message and is recorded", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        await attempt(cms, repeatOf(1));
        await attempt(cms, repeatOf(2));
        expect(cms.userMessages()).toEqual([MARKED, PLAIN, PLAIN]);
    });

    it("the worker's own lossy replay event changes nothing", async () => {
        const replay = transcriptCatalog();
        await attempt(replay, FIRST);
        replay.push(WORKER_LOSSY_REPLAY);
        await attempt(replay, repeatOf(1));
        expect(replay.userMessages()).toEqual([MARKED, PLAIN]);
    });

    it("the activity name without turn control records the opening prompt on a first attempt only", async () => {
        const run = async (input) => {
            const v3 = turnControlCatalog();
            const h = makeRunTurnHarness({ catalogExtras: v3.extras });
            await h.runTurn("child-1", input, "runTurnV3");
            return h.recordedEvents.filter(promptRecord);
        };
        expect(await run(FIRST)).toEqual([{ eventType: "user.message", data: MARKED }]);
        expect(await run(retryOf(0))).toEqual([]);
        expect(await run(freshOf(4, true))).toEqual([]);
    });
});

describe("issue 513: a later attempt that orchestration 1.0.87 or older built carries no flag (the known limit)", () => {
    // Such an input has the sender and no bootstrap flag, as an ordinary message from an agent has. The plain rule
    // holds for it: a first attempt records the prompt, a retry records nothing. No transcript is read.
    const oldRetryOf = (turnIndex, retryCount = 1) => ({ prompt: TASK, sender: SPAWN_SENDER, turnIndex, retryCount });

    it("its retry records nothing more when the first attempt recorded the prompt", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        await attempt(cms, oldRetryOf(1));
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("its retry records nothing when the first attempt failed before the record: the row is missing", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, oldRetryOf(0));
        expect(cms.userMessages()).toEqual([]);
        expect(cms.transcriptReads()).toEqual([]);
    });

    it("its fresh attempt after a lossy handoff is recorded as an ordinary message: a second copy, with no marker", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        for (const [turn, count] of [[1, 1], [2, 2], [3, 3]]) await attempt(cms, oldRetryOf(turn, count));
        cms.push(LOSSY_HANDOFF);
        await attempt(cms, repeatOf(4));
        expect(cms.userMessages()).toEqual([MARKED, PLAIN]);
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
        // message_agent stamps "parent agent", a spawn's task "<agent> · task".
        await attempt(cms, { prompt: TASK, sender: PARENT, turnIndex: 1 });
        expect(cms.userMessages()).toEqual([MARKED, { content: TASK, sender: PARENT }]);
    });

    it("its retry records nothing, as before", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, FIRST);
        await attempt(cms, { prompt: "Also check the indexes.", sender: PARENT, turnIndex: 1, retryCount: 1 });
        expect(cms.userMessages()).toEqual([MARKED]);
    });

    it("a plain message that is the first message of a session is recorded with no marker: only a kickoff has it", async () => {
        const cms = transcriptCatalog();
        await attempt(cms, { prompt: "Start polling train M66.", sender: PARENT, turnIndex: 0 });
        expect(cms.userMessages()).toEqual([{ content: "Start polling train M66.", sender: PARENT }]);
    });

    it("an agent that repeats its first message has every one recorded, each with no marker", async () => {
        // An agent or a scheduler that sends one fixed instruction each cycle, into a session with no message yet.
        const AGENT = { kind: "agent", sessionId: "mgr-1", display: "agent mgr-1" };
        const cms = transcriptCatalog();
        for (const turnIndex of [0, 1, 2]) await attempt(cms, { prompt: "Run the next cycle.", sender: AGENT, turnIndex });
        expect(cms.userMessages()).toEqual([0, 1, 2].map(() => ({ content: "Run the next cycle.", sender: AGENT })));
        expect(cms.transcriptReads()).toEqual([]);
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

describe("issue 513: the worker has no transcript-based detection", () => {
    it("the helpers that read the transcript are gone", () => {
        expect(sessionProxy.mayRerunOpeningPrompt).toBeUndefined();
        expect(sessionProxy.openingPromptRerunState).toBeUndefined();
    });
});
