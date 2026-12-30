/**
 * The first message of a system agent is tried again until it works: it sets the agent's timer, and nobody else does. The real
 * session program on a virtual clock (helpers/orchestration-clock.mjs).
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla TurnFails
import test from "node:test";
import assert from "node:assert/strict";
import { driveSession, elapse } from "../helpers/orchestration-clock.mjs";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const START = { prompt: "Start up.", bootstrapPrompt: true, isSystem: true, agentId: "sweeper", requiredTool: "cron", parentSessionId: "parent-agent" };
const FAILURES = {
    "an attempt that throws": () => { throw new Error("the model is away"); },
    "an error that comes back": () => ({ type: "error", message: "503 the model is away" }),
    "an error that is not retryable": () => ({ type: "error", message: "this model is not allowed", retryable: false }),
    "a sign-in error": () => ({ type: "error", message: "401 Unauthorized: authentication failed" }),
    "a sign-in error that throws": () => { throw new Error("401 Unauthorized: authentication failed"); },
    "a lost connection": () => ({ type: "error", message: "Connection is closed." }),
};
const seconds = (log) => log.turns.map(({ atMs }) => Math.round(atMs / 1000));
const errors = (log) => log.events.filter(({ eventType }) => eventType === "session.error");

for (const [name, fail] of Object.entries(FAILURES)) {
    test(`${name}: attempts after 15 s, 30 s, 1, 2 and 4 minutes, then every 5 minutes, until one works`, async () => {
        const rows = [];
        const log = await driveSession([elapse(HOUR)], { start: START, maxExecutions: 200,
            activity: (activity, payload) => { if (activity === "updateCmsState") rows.push([payload.state, payload.lastError]); },
            turn: (_input, { turns }) => (turns.length < 9 ? fail() : undefined) });
        assert.deepEqual(seconds(log), [0, 15, 45, 105, 225, 465, 765, 1065, 1365], String(log.error));
        // One message, in one turn: each attempt is the same prompt.
        assert.deepEqual(new Set(log.turns.map(({ prompt, bootstrap }) => JSON.stringify([prompt, bootstrap]))).size, 1);
        assert.deepEqual(errors(log).map(({ data }) => [data.attempts, data.retriesExhausted]), [[3, false]]);
        assert.deepEqual(log.notices.filter(({ prompt }) => /type=failed/.test(prompt)).length, 1);
        // The row says when the next attempt starts.
        assert.equal(rows.at(-1)[0], "error");
        assert.match(rows.at(-1)[1], /\(attempt 8 failed, the next one starts at \d{4}-\d\d-\d\dT[\d:.]+Z\)$/);
        assert.equal(log.input.firstMessageOwed, true);
    });
}

const STOP = { type: "stopped", reason: "Stopped by user" };
const FIRST = ({ prompt }) => prompt.startsWith("Start up.");
const armsTimer = () => ({ type: "completed", content: "ok", snapshotVersion: 1, queuedActions: [{ type: "cron", action: "set", intervalSeconds: 900, reason: "look" }] });

test("a Stop of the first turn: the first message comes again after 5 minutes, also after a second Stop, and then the timer runs", async () => {
    const rows = [];
    const log = await driveSession([elapse(41 * MINUTE)], { start: START, maxExecutions: 200,
        activity: (activity, payload) => { if (activity === "updateCmsState") rows.push([payload.state, payload.lastError]); },
        turn: (input, { turns }) => (turns.length < 3 ? STOP : FIRST(input) ? armsTimer() : undefined) });
    // 0 and 300 s are stopped, 600 s works. The timer wakes the agent every 15 minutes after that.
    assert.deepEqual([seconds(log), log.turns.map(FIRST)], [[0, 300, 600, 1500, 2400], [true, true, true, false, false]], String(log.error));
    assert.equal(log.events.filter(({ eventType }) => eventType === "session.turn_stopped").length, 2);
    // Nothing failed, so nobody hears of an error.
    assert.deepEqual([errors(log), log.notices.filter(({ prompt }) => /type=failed/.test(prompt))], [[], []]);
    assert.equal(rows[0][0], "error");
    assert.match(rows[0][1], /^Stopped by user \(the first message has not worked yet, and comes again at \d{4}-\d\d-\d\dT[\d:.]+Z\)$/);
});

test("a Stop between failed attempts: the pauses begin anew, and the parent does not hear of the same failure twice", async () => {
    const log = await driveSession([elapse(20 * MINUTE)], { start: START, maxExecutions: 200,
        turn: (_input, { turns }) => (turns.length === 4 ? STOP : turns.length < 7 ? FAILURES["an error that comes back"]() : undefined) });
    assert.deepEqual(seconds(log), [0, 15, 45, 105, 405, 435, 495], String(log.error));
    assert.equal(log.notices.filter(({ prompt }) => /type=failed/.test(prompt)).length, 1);
});

test("after a Stop of the first turn, a message of a person starts the first message at once, and gets its own turn after it", async () => {
    const log = await driveSession([elapse(MINUTE), { prompt: "How are you?" }, elapse(HOUR)], { start: START, maxExecutions: 200, turn: (_input, { turns }) => (turns.length === 1 ? STOP : undefined) });
    assert.deepEqual(log.turns.map(({ prompt, atMs }) => [prompt.slice(0, 12), Math.round(atMs / 1000)]), [["Start up.", 0], ["Start up.", 60], ["How are you?", 60]]);
});

test("a Stop is final in every other turn: the first one of another session, and a later one of a system agent", async () => {
    const other = await driveSession([elapse(HOUR)], { start: { prompt: "Start up.", bootstrapPrompt: true, parentSessionId: "parent-agent" }, turn: () => STOP });
    const later = await driveSession([{ prompt: "Do this." }, elapse(HOUR)], { start: START, turn: (input) => (FIRST(input) ? undefined : STOP) });
    const older = await driveSession([elapse(HOUR)], { start: START, version: "1.0.89", turn: () => STOP });
    assert.deepEqual([other, later, older].map(({ turns, end, waitMs }) => [turns.length, end, waitMs]), [[1, "waiting", null], [2, "waiting", null], [1, "waiting", null]]);
});

test("a message of a person starts the next attempt at once, and its own turn comes when the first message worked", async () => {
    // The ninth attempt works. It would come at 1,365 seconds.
    const turn = (_input, { turns }) => (turns.length < 9 ? FAILURES["an error that comes back"]() : undefined);
    const log = await driveSession([elapse(20 * MINUTE), { prompt: "How are you?" }, elapse(1_000)], { start: START, maxExecutions: 200, turn });
    assert.deepEqual(log.turns.slice(-2).map(({ prompt, atMs }) => [prompt.slice(0, 12), Math.round(atMs / 1000)]), [["Start up.", 1200], ["How are you?", 1200]]);
    // While nothing works, the message waits, and it starts one attempt only.
    const early = await driveSession([elapse(6 * MINUTE), { prompt: "How are you?" }, elapse(11 * MINUTE)], { start: START, maxExecutions: 200, turn });
    assert.deepEqual([seconds(early).slice(4), early.turns.at(-1).prompt], [[225, 360, 660, 960], "Start up."]);
});

test("after the first message worked, a later message of a system agent has three attempts again", async () => {
    const log = await driveSession([{ prompt: "Do this." }, elapse(HOUR)], { start: START, maxExecutions: 200,
        turn: ({ prompt }) => (prompt.startsWith("Do this.") ? FAILURES["an error that comes back"]() : undefined) });
    assert.equal(log.turns.filter(({ prompt }) => prompt.startsWith("Do this.")).length, 3);
    assert.equal(log.end, "waiting");
    assert.equal(log.waitMs, null);
});

test("a first message that began on 1.0.89 keeps its three attempts", async () => {
    for (const fail of [FAILURES["an attempt that throws"], FAILURES["an error that comes back"]]) {
        assert.deepEqual(seconds(await driveSession([elapse(HOUR)], { start: START, version: "1.0.89", maxExecutions: 200, turn: fail })), [0, 15, 45]);
    }
});

test("a change of the model during the pause starts the next attempt at once, and no other turn", async () => {
    const log = await driveSession([elapse(6 * MINUTE), { type: "cmd", cmd: "set_model", id: "m1", args: { model: "p:other" } }, elapse(HOUR)],
        { start: START, maxExecutions: 200, turn: (_input, { turns }) => (turns.length < 6 ? FAILURES["an error that comes back"]() : undefined) });
    assert.deepEqual([seconds(log), new Set(log.turns.map(({ prompt }) => prompt.slice(0, 9)))], [[0, 15, 45, 105, 225, 360], new Set(["Start up."])]);
});

test("every other session keeps its three attempts for its first message", async () => {
    const log = await driveSession([elapse(HOUR)], { start: { prompt: "Start up.", bootstrapPrompt: true, parentSessionId: "parent-agent" }, maxExecutions: 200, turn: FAILURES["an error that comes back"] });
    assert.deepEqual(seconds(log), [0, 15, 45]);
    assert.deepEqual(errors(log).map(({ data }) => data.retriesExhausted), [true]);
});

test("a gate holds the first message, and a Stop comes after that: the next attempt brings the message again", async () => {
    const held = [];
    const log = await driveSession([elapse(20 * MINUTE)], { start: START, maxExecutions: 200, turn: (input, { turns }) => {
        held.push([input.stashedPrompts ?? null, input.requiredTool]);
        return turns.length === 1 ? { type: "wait", reason: "budget", gate: "budget", seconds: 600, budget: true } : turns.length === 2 ? STOP : undefined;
    } });
    assert.deepEqual([held, seconds(log)], [[[null, "cron"], [["Start up."], "cron"], [["Start up."], "cron"]], [0, 600, 900]]);
});

for (const [gate, wait] of Object.entries({ budget: { seconds: 600, budget: true }, workspace: { seconds: 30, code: "WORKSPACE_UNAVAILABLE" } })) {
    for (const notRun of [true, undefined]) {
        test(`${gate}: the gate holds the first message, and each attempt after that brings it again, ${notRun ? "before" : "after"} the model got it`, async () => {
            const held = [];
            const log = await driveSession([elapse(20 * MINUTE)], { start: START, maxExecutions: 200, turn: (input, { turns }) => {
                held.push([input.stashedPrompts ?? null, input.requiredTool]);
                if (turns.length === 1) return { type: "wait", reason: gate, gate, ...wait };
                return turns.length < 6 ? { ...FAILURES["an error that is not retryable"](), notRun } : undefined;
            } });
            assert.equal(log.turns.length, 6);
            // Each attempt must set the timer, too.
            assert.deepEqual(held, [[null, "cron"], ...Array.from({ length: 5 }, () => [["Start up."], "cron"])]);
        });
    }
}
