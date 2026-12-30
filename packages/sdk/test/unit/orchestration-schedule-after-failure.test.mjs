/**
 * Issue 614: a schedule (cron, cron_at) goes on after a turn that failed for good. The real session program on a virtual clock
 * (helpers/orchestration-clock.mjs).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { computeCronAtNextFire } from "../../dist/cron-at.js";
import { atOnce, driveSession, elapse } from "../helpers/orchestration-clock.mjs";

const MINUTE = 60_000, HOUR = 60 * MINUTE, NOW = Date.UTC(2027, 0, 15, 8, 0, 0);
const cron = { iteration: 3, cronSchedule: { intervalSeconds: 900, reason: "check" }, activeTimerState: { type: "cron", remainingMs: MINUTE, originalDurationMs: 15 * MINUTE, reason: "check" } };
const cronAt = (more = {}) => ({ iteration: 3, activeTimerState: { type: "cron_at", remainingMs: HOUR, originalDurationMs: HOUR, reason: "hourly" },
    cronAtSchedule: { minute: 0, tz: "UTC", reason: "hourly", firesCompleted: 0, nextFireAtMs: NOW + HOUR, nextOccurrenceKey: "2027-01-15T09:00", ...more } });
const FAILURES = {
    "throws": () => { throw new Error("the model is away"); },
    "comes back as an error": () => ({ type: "error", message: "503 the model is away" }),
    "is not retryable": () => ({ type: "error", message: "this model is not allowed", retryable: false }),
    "is a sign-in error": () => ({ type: "error", message: "401 Unauthorized: authentication failed" }),
};
const fail = FAILURES["comes back as an error"];
/** Runs the session, and keeps what its status and its row said last. */
async function run(script, options) {
    const rows = [];
    const activity = (name, payload) => {
        if (name === "computeCronAtNextFire") return computeCronAtNextFire(payload.schedule, payload.afterUtcMs, payload.lastOccurrenceKey);
        if (name === "updateCmsState") rows.push(payload.state);
    };
    return Object.assign(await driveSession(script, { nowMs: NOW, maxExecutions: 300, activity, ...options }), { rows });
}
/** The minutes at which a wake-up began: the first attempt of each. */
const wakeUps = (log) => log.turns.filter(({ retryCount, cycleOrigin }) => retryCount === 0 && cycleOrigin).map(({ atMs }) => Math.round(atMs / MINUTE));

for (const [how, failing] of Object.entries(FAILURES)) {
    test(`cron: a wake-up ${how}, and the next ones come at their time, one by one`, async () => {
        const log = await run([elapse(2 * HOUR)], { start: cron, turn: (_input, { turns }) => (turns.at(-1).atMs < 40 * MINUTE ? failing() : undefined) });
        // A failed wake-up has up to three attempts in 45 seconds. The interval counts from its end, as after a turn that worked.
        assert.deepEqual(wakeUps(log).length, 8, String(log.error));
        const gaps = wakeUps(log).slice(1).map((at, i) => at - wakeUps(log)[i]);
        assert.ok(gaps.every((gap) => gap === 15 || gap === 16), String(gaps));
    });
    test(`cron_at: a wake-up ${how}, and the next ones come at the full hour`, async () => {
        const log = await run([elapse(5.5 * HOUR)], { start: cronAt(), turn: (_input, { turns }) => (turns.at(-1).atMs < 2.5 * HOUR ? failing() : undefined) });
        assert.deepEqual(wakeUps(log), [60, 120, 180, 240, 300], String(log.error));
    });
}

test("a long outage: each wake-up has its three attempts, and nothing is made up for when the model is back", async () => {
    const log = await run([elapse(49 * HOUR)], { start: cronAt(), turn: (_input, { turns }) => (turns.at(-1).atMs < 47.5 * HOUR ? fail() : undefined) });
    assert.equal(wakeUps(log).length, 49);
    assert.equal(log.turns.length, 47 * 3 + 2);
});

test("a failed wake-up counts as one fire of max_fires, and the last one ends the schedule", async () => {
    const log = await run([elapse(6 * HOUR)], { start: cronAt({ maxFires: 2 }), turn: fail });
    assert.deepEqual([wakeUps(log), log.waitMs], [[60, 120], null]);
    assert.equal(log.events.filter(({ eventType }) => eventType === "session.cron_at_completed").length, 1);
});

test("the error stays visible between two wake-ups, with the schedule, and goes when a turn works", async () => {
    const statuses = [];
    const log = await run([elapse(20 * MINUTE)], { start: cron, status: (text) => statuses.push(JSON.parse(text)), turn: (_input, { turns }) => (turns.at(-1).atMs < 10 * MINUTE ? fail() : undefined) });
    const lastBefore = statuses.findLastIndex(({ status }) => status === "error");
    assert.deepEqual([statuses[lastBefore].cronActive, statuses[lastBefore].error], [true, "Failed after 3 attempts: 503 the model is away"]);
    assert.equal(statuses[lastBefore + 1].status, "running");
    assert.equal(statuses.at(-1).status, "waiting");
    assert.deepEqual(log.rows.filter((state) => state === "error").length, 1);
});

test("a person's turn fails while a schedule waits: the rest of its time stays", async () => {
    const start = { ...cron, activeTimerState: { ...cron.activeTimerState, remainingMs: 15 * MINUTE } };
    const log = await run([elapse(5 * MINUTE), { prompt: "hello" }, elapse(HOUR)], { start, turn: ({ prompt }) => (prompt.startsWith("hello") ? fail() : undefined) });
    // 5 minutes, 45 seconds of attempts, and the 10 minutes that were left.
    assert.equal(wakeUps(log)[0], 16);
});

test("a sub-agent tells its parent of an outage once, and again after a turn worked, or when a message to it fails", async () => {
    const start = { ...cron, cronSchedule: { intervalSeconds: 60, reason: "check" }, parentSessionId: "parent", subAgents: [] };
    const failures = (log) => log.notices.filter(({ sessionId, prompt }) => sessionId === "parent" && / type=failed /.test(prompt)).length;
    const outage = await run([elapse(6 * HOUR)], { start, maxExecutions: 2_000, turn: fail });
    assert.ok(wakeUps(outage).length > 200);
    assert.deepEqual([failures(outage), outage.events.filter(({ eventType }) => eventType === "session.error").length], [1, wakeUps(outage).length]);
    const twice = await run([elapse(3 * HOUR)], { start, maxExecutions: 2_000, turn: (_input, { turns }) => (Math.floor(turns.at(-1).atMs / HOUR) === 1 ? undefined : fail()) });
    assert.equal(failures(twice), 2);
    const asked = await run([elapse(HOUR), { prompt: "How far are you?" }, elapse(HOUR)], { start, maxExecutions: 2_000, turn: fail });
    assert.equal(failures(asked), 2);
    // Every kind of failure counts as the same outage. A sign-in error is not told, as before.
    const kinds = [fail, FAILURES["is not retryable"], FAILURES["is a sign-in error"], fail];
    const mixed = await run([elapse(HOUR)], { start: { ...start, reportedFirstCompletionToParent: true }, maxExecutions: 2_000, turn: ({ retryCount }, { turns }) => kinds[Math.floor(turns.at(-1).atMs / (15 * MINUTE)) % 4]() });
    assert.equal(failures(mixed), 1);
    // A closed budget is no turn that worked.
    const budget = () => ({ type: "wait", seconds: 60, reason: "budget", gate: "budget", budget: true });
    const paused = await run([elapse(HOUR)], { start, maxExecutions: 2_000, turn: (_input, { turns }) => (turns.length % 7 === 0 ? budget() : fail()) });
    assert.equal(failures(paused), 1);
});

test("what a turn did with its schedule holds, also when the turn fails after it", async () => {
    // The agent cancelled it, and no attempt after that comes to its tools.
    const queued = (queuedActions) => (_input, { turns }) => ({ ...fail(), ...(turns.length === 1 ? { queuedActions } : {}) });
    const ended = await run([elapse(6 * HOUR)], { start: cron, turn: queued([{ type: "cron", action: "cancel" }]) });
    assert.deepEqual([ended.turns.length, ended.waitMs], [3, null]);
    // The agent set it, and believes that it is set.
    const started = await run([{ prompt: "Look every hour." }, elapse(3.5 * HOUR)], { start: { iteration: 3 }, turn: queued([{ type: "cron", action: "set", intervalSeconds: 3600, reason: "look" }]) });
    assert.equal(wakeUps(started).length, 3);
});

test("a turn that changes the schedule takes the waiting fire of the old one with it", async () => {
    // A message of a session and one of a person come before the full hour, and run apart. The first turn runs over the hour, so the old fire goes behind the second.
    const messages = [elapse(59 * MINUTE), { prompt: "first", sender: { kind: "agent", sessionId: "peer" } }, atOnce({ prompt: "Do it at 18:00.", sender: { kind: "user", subject: "ada" } }), elapse(12 * HOUR)];
    const evening = { type: "cron_at", action: "set", schedule: { minute: 0, hour: 18, tz: "UTC", reason: "evening", maxFires: 1 } };
    for (const [change, wakes] of [[evening, [600]], [{ type: "cron_at", action: "cancel" }, []]]) {
        for (const result of [{ type: "completed", content: "ok", snapshotVersion: 1 }, fail()]) {
            const log = await run(messages, { start: cronAt(), activityMs: (name, payload) => (/^runTurn/.test(name) && payload.prompt.startsWith("first") ? 2 * MINUTE : 0),
                turn: ({ prompt }, { turns }) => (prompt.startsWith("Do it") ? { ...result, ...(turns.length === 2 ? { queuedActions: [change] } : {}) } : undefined) });
            assert.equal(log.turns.filter(({ prompt }) => prompt.startsWith("Do it")).length, result.type === "error" ? 3 : 1);
            assert.deepEqual(wakeUps(log), wakes);
        }
    }
});

test("a session without a schedule still waits for a message after a failed turn", async () => {
    const log = await run([{ prompt: "hello" }, elapse(HOUR)], { start: { iteration: 3 }, turn: fail });
    assert.deepEqual([log.turns.length, log.end, log.waitMs], [3, "waiting", null]);
});
