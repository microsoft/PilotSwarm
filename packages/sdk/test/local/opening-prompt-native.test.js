/**
 * Issue 513: a session's opening prompt is recorded once, on the real session orchestration.
 *
 * opening-prompt-record.test.js drives the runTurn activity with inputs it builds by hand. This file proves those
 * inputs and the result end to end: the session orchestration (the frozen 1.0.83 and the live version, run
 * separately), the native duroxide runtime, the real worker activities and the real CMS, whose turn start writes the
 * prompt records (workflow-intake-native-fixture.js). The doubles are the fixture's: the scripted model session, the
 * fake session manager and the hidden provider budget store.
 *
 * A kickoff is queued as its senders queue it: { prompt, bootstrap: true, sender }. The cases are the attempts a
 * kickoff can take:
 *   - it runs at once;
 *   - its first attempt fails before turn start (the activity throws), and its retry runs;
 *   - its first attempt records the prompt, then the model run returns an error, and its retry runs;
 *   - four attempts end in a lost connection, and the fresh attempt after the lossy handoff runs.
 * Each case reads the inputs the orchestration gave the attempts (the first carries the bootstrap flag; no later one
 * does) and the session's user messages: exactly one, with the sender and the marker `bootstrap: true`.
 *
 * Limits: the model is scripted, so no answer is recorded; the snapshot store of the lossy case is the filesystem one.
 */
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { admitAndSend, INTAKE_NATIVE_VARIANTS, INTAKE_NATIVE_TIMEOUT } from "../helpers/workflow-intake-native-fixture.js";

const getEnv = useSuiteEnv(import.meta.url);

const TASK = "Review the schema for races.\nReport each one with its table.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };
const MARKED = { content: TASK, sender: SPAWN_SENDER, bootstrap: true };

const turnsOf = h => h.calls.filter(call => call.name === h.turnName);
const waiting = ({ history }) => history.some(event => event.kind === "QueueSubscribed");
/** Queue the kickoff as createAgentSession, create_agent_session, spawn_agent and a Workflow's session do. */
const kickoff = h => h.client.enqueueEvent(h.instanceId, "messages", JSON.stringify({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER }));
const userMessages = async h => (await h.catalog.getSessionEvents(h.sessionId, 0, 1000, ["user.message"])).map(event => event.data);
/** What matters of an attempt's input: the flag, the retry count, the turn index, the sender and whether it has ids. */
const shapeOf = turn => ({
    bootstrap: turn.input.bootstrap === true, retryCount: turn.input.retryCount ?? 0, turnIndex: turn.input.turnIndex ?? 0,
    sender: turn.input.sender ?? null, ids: (turn.input.clientMessageIds ?? []).length,
});
const answers = async (_call, _prompt, opts) => {
    await admitAndSend(opts);
    return { type: "completed", content: "I will review the schema.", events: [] };
};
const completed = (h, count) => () => turnsOf(h).length >= count && turnsOf(h)[count - 1].result?.type === "completed";

describe.each(INTAKE_NATIVE_VARIANTS)("issue 513: a kickoff's opening prompt on the session orchestration $version ($turnName)", ({ intakeNativeCase, turnName }) => {
    it("a kickoff that runs at once is recorded once, with its sender and the marker", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        await intakeNativeCase(getEnv(), "issue 513: kickoff runs at once", answers, {}, async h => {
            await h.start();
            await h.until(waiting, "the session waits for its messages");
            await kickoff(h);
            await h.until(completed(h, 1), "the kickoff's turn completes");
            expect(turnsOf(h).map(shapeOf)).toEqual([{ bootstrap: true, retryCount: 0, turnIndex: 0, sender: SPAWN_SENDER, ids: 0 }]);
            expect(h.prompts[0]).toContain(TASK);
            expect(await userMessages(h)).toEqual([MARKED]);
        });
    });

    it("a first attempt that fails before turn start: the retry has no bootstrap flag, and records the prompt once", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        let failed = false;
        // The activity throws before its handler runs: nothing of the attempt reaches the CMS.
        const beforeActivity = name => {
            if (name !== turnName || failed) return undefined;
            failed = true;
            return Promise.reject(new Error("the worker could not open the model session"));
        };
        await intakeNativeCase(getEnv(), "issue 513: first attempt fails before turn start", answers, { beforeActivity }, async h => {
            await h.start();
            await h.until(waiting, "the session waits for its messages");
            await kickoff(h);
            // The retry runs 15 s after the failure.
            await h.until(completed(h, 2), "the kickoff's retry completes");
            const turns = turnsOf(h);
            expect(turns).toHaveLength(2);
            expect(turns[0].error?.message).toContain("could not open the model session");
            // The shape the worker must recognise: the retry keeps the sender and loses the flag; a thrown attempt keeps its turn index.
            expect(turns.map(shapeOf)).toEqual([
                { bootstrap: true, retryCount: 0, turnIndex: 0, sender: SPAWN_SENDER, ids: 0 },
                { bootstrap: false, retryCount: 1, turnIndex: 0, sender: SPAWN_SENDER, ids: 0 },
            ]);
            expect(h.prompts).toHaveLength(1);
            expect(await userMessages(h)).toEqual([MARKED]);
        });
    });

    it("a first attempt that records the prompt and then returns an error: the retry records nothing more", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        const script = async (call, prompt, opts) => (call === 1
            ? { type: "error", message: "The model run failed.", events: [] }
            : answers(call, prompt, opts));
        await intakeNativeCase(getEnv(), "issue 513: first attempt returns an error", script, {}, async h => {
            await h.start();
            await h.until(waiting, "the session waits for its messages");
            await kickoff(h);
            await h.until(completed(h, 2), "the kickoff's retry completes");
            const turns = turnsOf(h);
            expect(turns).toHaveLength(2);
            // A returned error raises the turn index, so turn start would write a record the retry gave it.
            expect(turns.map(shapeOf)).toEqual([
                { bootstrap: true, retryCount: 0, turnIndex: 0, sender: SPAWN_SENDER, ids: 0 },
                { bootstrap: false, retryCount: 1, turnIndex: 1, sender: SPAWN_SENDER, ids: 0 },
            ]);
            expect(await userMessages(h)).toEqual([MARKED]);
        });
    });
});

const LIVE = INTAKE_NATIVE_VARIANTS[INTAKE_NATIVE_VARIANTS.length - 1];

describe(`issue 513: a kickoff's lossy handoff on the live session orchestration ${LIVE.version} (${LIVE.turnName})`, () => {
    it("four attempts end in a lost connection: the fresh attempt has retry count 0 and no flag, and the prompt stays recorded once", { timeout: 240_000 }, async () => {
        // The first attempt records the prompt at turn start; it and the three retries return a connection loss.
        const script = async (call, prompt, opts) => (call <= 4
            ? { type: "error", message: "Connection is closed", events: [] }
            : answers(call, prompt, opts));
        await LIVE.intakeNativeCase(getEnv(), "issue 513: lossy handoff of the kickoff", script, { snapshots: true }, async h => {
            await h.start({ blobEnabled: true });
            await h.until(waiting, "the session waits for its messages");
            await kickoff(h);
            // Four attempts, 15 s apart; then the lossy handoff's fresh attempt completes.
            await h.until(completed(h, 5), "the lossy handoff's fresh attempt completes", 200_000);
            const turns = turnsOf(h);
            expect(turns).toHaveLength(5);
            expect(turns.map(turn => shapeOf(turn).bootstrap)).toEqual([true, false, false, false, false]);
            expect(turns.map(turn => shapeOf(turn).retryCount)).toEqual([0, 1, 2, 3, 0]);
            // The fresh attempt is no retry for the worker, and its turn index is above every started turn.
            const fresh = shapeOf(turns[4]);
            expect(fresh).toMatchObject({ bootstrap: false, retryCount: 0, sender: SPAWN_SENDER, ids: 0 });
            expect(fresh.turnIndex).toBeGreaterThan(shapeOf(turns[3]).turnIndex);
            const events = await h.catalog.getSessionEvents(h.sessionId, 0, 1000);
            expect(events.filter(event => event.eventType === "session.lossy_handoff")).toHaveLength(1);
            expect(await userMessages(h)).toEqual([MARKED]);
        });
    });
});
