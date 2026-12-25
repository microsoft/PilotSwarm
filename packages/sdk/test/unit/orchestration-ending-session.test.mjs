/**
 * Issue 594: a session that was told to end (done, cancel or delete) and waits for its children.
 *
 * The rule: it ends. No turn starts, and a prompt or an answer that arrives is dropped and reported as not delivered. It ends as
 * asked when its children have ended, or at the 60 s deadline.
 *
 * The real orchestration runs across continue-as-new on a virtual clock (test/helpers/orchestration-clock.mjs).
 *
 * Run: node --test test/unit/orchestration-ending-session.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MAX_PREDISPATCH_SWEEP } from "../../dist/orchestration/state.js";
import { WORKFLOW_INTAKE_ACTIVITIES } from "../../dist/workflow/intake.js";
import { FIRE, LATEST, atOnce, driveSession, elapse } from "../helpers/orchestration-clock.mjs";

const CHILD = { orchId: "session-child-a", sessionId: "child-a", task: "helper", status: "running" };
const USER = { kind: "user", provider: "test", subject: "user-1", relation: "owner", origin: "api", display: "Test User" };
const AGENT = { kind: "agent", sessionId: "peer-session", display: "peer agent" };
const ENDS = {
    done: { end: "done", child: "done", message: "Session completed", deleted: [] },
    cancel: { end: "cancelled", child: "cancel", message: "Session cancelled", deleted: [] },
    delete: { end: "deleted", child: "cancel", message: "Session deleted", deleted: ["child-a", "session-under-test"] },
};

const prompt = (text, extra = {}) => ({ prompt: text, clientMessageIds: [`id-${text.replaceAll(" ", "-")}`], sender: USER, ...extra });
const answer = { answer: "blue", wasFreeform: true, sender: USER };
const command = (cmd, id = "stop") => ({ type: "cmd", cmd, id, args: { reason: "test" } });
const setModel = { type: "cmd", cmd: "set_model", id: "model", args: { model: "test:model" } };
const childEnded = { prompt: "[CHILD_UPDATE from=child-a type=completed iter=1 state=completed]\nfinished", sender: { kind: "agent", sessionId: "child-a" } };
const enoent = () => Object.assign(new Error("ENOENT: no such file or directory, open 'commit.tar'"), { code: "ENOENT" });
const failedTurn = { type: "error", message: "the model process went silent" };
const withChild = (extra = {}) => ({ subAgents: [CHILD], ...extra });
const cron = { cronSchedule: { intervalSeconds: 600, reason: "tick" } };
const endsAt = (ms) => (nowMs) => (nowMs >= ms ? "completed" : "running");
const label = (turn) => `${turn.cycleOrigin === "cron" ? "cron" : turn.prompt.split("\n")[0]}#${turn.retryCount}`;
const answersTo = (run, id) => run.answers.filter((entry) => entry.id === id);
const dropped = (run) => run.events.filter((event) => event.eventType === "session.fifo_overflow").map(({ data }) => [data.kinds, data.reasons, data.clientMessageIds]);

/** A typed Workflow message for the session with this id. `storeDown` makes its claim fail, again and again. */
const INTAKE_SESSION = "44444444-4444-4444-8444-444444444444";
const hex = (text) => createHash("sha256").update(text).digest("hex");
const intake = {
    prompt: "legacy text", clientMessageIds: ["plain"],
    workflowIntake: {
        v: 1, exchangeId: `nx-${hex("exchange").slice(0, 40)}`, workflowSessionId: "11111111-1111-4111-8111-111111111111", runId: "22222222-2222-4222-8222-222222222222",
        recipientSessionId: INTAKE_SESSION, contract: "Note@1", payloadSha256: hex("payload"), envelopeSha256: hex("envelope"),
    },
};
const storeDown = (name) => { if (name === WORKFLOW_INTAKE_ACTIVITIES.claim) throw new Error("the store is unavailable"); };

/** How long a report of a dropped message and a model switch take, for a session whose store is slow. */
const slow = (ms) => (name, input) => (name === "updateSessionModel" || ["session.fifo_overflow", "pending_messages.cancelled"].includes(input?.events?.[0]?.eventType) ? ms : 0);

/** The 60 s are over at this time, and the session takes no message after it. */
function assertTakesNothingLate(run, where) {
    if (run.childCommands.length === 0) return;
    const deadlineMs = run.childCommands[0].atMs + 60_000;
    assert.deepEqual(run.takenAtMs.filter((atMs) => atMs >= deadlineMs), [], `${where ?? ""} deadline ${deadlineMs}`);
}

/** Every prompt that holds FAIL fails its first attempt. */
const failsOnce = (returned = false) => (input) => {
    if (input.retryCount || !input.prompt.includes("FAIL")) return undefined;
    if (returned) return failedTurn;
    throw enoent();
};

/** The session ended as `cmd` asks, and the command got one answer that says so. Gives that answer. */
function assertEnded(run, cmd, id = "stop", sessionId = "session-under-test") {
    const { end, message, deleted } = ENDS[cmd];
    assert.equal(run.error, null, run.error?.stack);
    assert.equal(run.end, end);
    assert.deepEqual(answersTo(run, id).map((entry) => [entry.cmd, entry.result, entry.error]), [[cmd, { ok: true, message }, undefined]]);
    assert.deepEqual(run.deleted, deleted.map((name) => (name === "session-under-test" ? sessionId : name)));
    return answersTo(run, id)[0];
}

for (const [cmd, { child }] of Object.entries(ENDS)) {
    for (const [kind, message, ids] of [["prompt", prompt("hello"), ["id-hello"]], ["answer", answer, []]]) {
        for (const [when, childEndsMs, fromMs, toMs] of [["when its sub-agent ends", 9_000, 9_000, 15_000], ["at 60 s, with a sub-agent that never ends", Infinity, 60_000, 66_000]]) {
            test(`${cmd}, then ${kind === "answer" ? "an answer" : "a prompt"}: it is dropped and reported once, no turn runs, and the session ends ${when}`, async () => {
                const run = await driveSession([prompt("open"), command(cmd), elapse(2_000), message, elapse(300_000)], {
                    start: withChild(), childStatus: endsAt(childEndsMs),
                    turn: () => ({ type: "input_required", question: "which colour?" }),
                });
                const { atMs } = assertEnded(run, cmd);
                assert.ok(atMs >= fromMs && atMs < toMs, `ended at ${atMs} ms`);
                assert.deepEqual(dropped(run), [[[kind], ["session-ending"], ids]]);
                assert.deepEqual(run.turns.map(label), ["open#0"]);
                assert.deepEqual(run.childCommands.map((sent) => [sent.sessionId, sent.cmd]), [["child-a", child]]);
            });
        }
    }
}

for (const [cmd, { end }] of Object.entries(ENDS)) {
    test(`a prompt and an answer that were queued before ${cmd}: with a live sub-agent each is reported once and never runs`, async () => {
        // Read in one pass before a turn, or found by the sweep right before the turn. The session continues as new meanwhile.
        for (const looks of [0, 1]) for (const childEndsMs of [9_000, Infinity]) {
            const script = [prompt("held"), atOnce(answer), atOnce(command(cmd), looks), elapse(2_000), setModel, elapse(300_000)];
            const run = await driveSession(script, { start: withChild(), childStatus: endsAt(childEndsMs) });
            assertEnded(run, cmd);
            assert.ok(run.inputs.length > 0);
            assert.deepEqual(dropped(run), [[["prompt", "answer"], ["session-ending", "session-ending"], ["id-held"]]]);
            assert.deepEqual(run.turns, []);
        }
        // Without a live sub-agent the session ends at once, as before. Nothing reports the queued messages.
        const alone = await driveSession([prompt("held"), atOnce(answer), atOnce(command(cmd))]);
        assert.equal(alone.end, end);
        assert.deepEqual([alone.turns, dropped(alone)], [[], []]);
    });
}

test("a queued prompt that its sender withdrew is not reported as undelivered when the command comes", async () => {
    // The prompt is in the queue already when the sweep before its turn reads the withdrawal and the command.
    const run = await driveSession([prompt("held"), atOnce({ cancelPending: ["id-held"] }, 1), atOnce(command("done")), elapse(300_000)], { start: withChild() });
    assertEnded(run, "done");
    assert.deepEqual([run.turns, dropped(run)], [[], []]);
    assert.deepEqual(run.events.filter((event) => event.eventType === "pending_messages.cancelled").map((event) => event.data.clientMessageIds), [["id-held"]]);
});

test("many withdrawn prompts and a slow store do not hold the first poll back: one record names them all", async () => {
    // Twelve prompts wait in the queue. The sweep before their turn finds the withdrawal of all but one, and then the command.
    const texts = Array.from({ length: 12 }, (_, index) => `queued ${index}`);
    const ids = texts.map((text) => prompt(text).clientMessageIds[0]);
    const run = await driveSession(
        [...texts.map((text) => atOnce(prompt(text))), atOnce({ cancelPending: ids.slice(1) }, 1), atOnce(command("done")), ...Array.from({ length: 12 }, (_, index) => atOnce(prompt(`more ${index}`))), elapse(300_000)],
        { start: withChild(), activityMs: slow(7_000) },
    );
    assertEnded(run, "done");
    assert.deepEqual(run.turns, []);
    assertTakesNothingLate(run, "withdrawn");
    assert.ok(run.answers[0].atMs < 68_000, `answered after ${run.answers[0].atMs} ms`);
    const withdrawn = run.events.filter((event) => event.eventType === "pending_messages.cancelled").map(({ data }) => [data.reason, data.clientMessageIds]);
    assert.deepEqual(withdrawn, [["shutdown-queue", ids.slice(1)]]);
    assert.deepEqual(dropped(run)[0], [["prompt"], ["session-ending"], ids.slice(0, 1)]);
    assert.ok(dropped(run).slice(1).every(([, , reported]) => reported.every((id) => !ids.includes(id))));
});

test("a sub-agent that is busy at the deadline: done and cancel leave its turn alone, delete stops and deletes it", async () => {
    for (const [cmd, stopped] of [["done", []], ["cancel", []], ["delete", ["child-a"]]]) {
        const run = await driveSession([prompt("open"), command(cmd), elapse(300_000)], { start: withChild() });
        assert.ok(assertEnded(run, cmd).atMs >= 60_000);
        // The command waits in the sub-agent's own queue. Only delete also cancels the sub-agent's orchestration.
        assert.deepEqual(run.childCommands.map((sent) => [sent.sessionId, sent.cmd]), [["child-a", ENDS[cmd].child]]);
        assert.deepEqual(run.stopped, stopped, cmd);
    }
});

test("a command that the pre-dispatch sweep finds holds the prompt about to start, and a message behind it is dropped there", async () => {
    // The queue is empty at the end of the drain. The command is there when the sweep right before the turn looks again.
    for (const [kind, newer] of [["prompt", prompt("newer")], ["answer", answer]]) {
        const run = await driveSession([prompt("held"), atOnce(command("done"), 1), atOnce(newer), elapse(300_000)], { start: withChild(), childStatus: endsAt(8_000) });
        assertEnded(run, "done");
        assert.deepEqual(run.turns, []);
        assert.deepEqual(dropped(run).map(([kinds, reasons]) => [kinds, reasons]), [[["prompt"], ["session-ending"]], [[kind], ["session-ending"]]]);
    }
});

test("the last update in the sweep that found the command ends the session: a message between them is still reported", async () => {
    for (const [kind, newer] of [["prompt", prompt("newer")], ["answer", answer]]) {
        const run = await driveSession([prompt("held"), atOnce(command("done"), 1), atOnce(newer), atOnce(childEnded), elapse(300_000)], { start: withChild() });
        assertEnded(run, "done");
        assert.deepEqual(run.turns, []);
        assert.deepEqual(dropped(run).map(([kinds]) => kinds), [["prompt"], [kind]]);
    }
});

test("a command that the pre-dispatch sweep finds also holds a schedule that is due behind the prompt", async () => {
    const due = { kind: "timer", timer: { type: "cron", reason: "tick", deadlineMs: 0, originalDurationMs: 600_000 }, firedAtMs: 0 };
    const start = () => ({ start: withChild(cron), kv: new Map([["fifo.0", JSON.stringify([due])]]) });
    const run = await driveSession([atOnce(prompt("held")), atOnce(command("done"), 1), elapse(300_000)], start());
    assertEnded(run, "done");
    assert.deepEqual([run.turns, dropped(run)], [[], [[["prompt"], ["session-ending"], ["id-held"]]]]);
    const control = await driveSession([atOnce(prompt("held")), elapse(1_000)], start());
    assert.deepEqual(control.turns.map(label), ["held#0", "cron#0"]);
});

test("a command that is the last message a pre-dispatch sweep may take still holds the prompt about to start", async () => {
    const behind = Array.from({ length: MAX_PREDISPATCH_SWEEP - 1 }, (_, index) => atOnce(prompt(`behind ${index}`), index === 0 ? 1 : undefined));
    const run = await driveSession([prompt("held"), ...behind, atOnce(command("done")), elapse(300_000)], { start: withChild(), childStatus: endsAt(8_000) });
    assertEnded(run, "done");
    assert.deepEqual(run.turns, []);
    assert.equal(dropped(run).flatMap(([kinds]) => kinds).length, MAX_PREDISPATCH_SWEEP);
});

test("two prompts queued before the command that would both fail: no turn, no fatal error", async () => {
    // A person's prompt and an agent's never merge. Before the fix both ran, both failed, and the session was lost.
    for (const returned of [true, false]) for (const childEndsMs of [20_000, Infinity]) {
        const run = await driveSession([prompt("FAIL person"), prompt("FAIL agent", { sender: AGENT }), command("done"), elapse(300_000)], {
            start: withChild(), eager: true, turn: failsOnce(returned), childStatus: endsAt(childEndsMs),
        });
        assertEnded(run, "done");
        assert.deepEqual(run.turns, []);
    }
});

test("a retry that is owed when the command comes, and a schedule that is due during the wait, end with the session", async () => {
    // The third look at the queue is after the retry's 15 s pause, with the retry owed.
    const retry = await driveSession([prompt("FAIL one"), atOnce(command("cancel"), 2), elapse(300_000)], { start: withChild(), turn: failsOnce() });
    assert.ok(retry.inputs[0].ownedRetry && !retry.inputs[0].pendingShutdown);
    assertEnded(retry, "cancel");
    assert.deepEqual(retry.turns.map(label), ["FAIL one#0"]);
    const schedule = await driveSession([prompt("open"), elapse(580_000), command("done"), elapse(300_000)], { start: withChild(cron) });
    assertEnded(schedule, "done");
    assert.deepEqual(schedule.turns.map(label), ["open#0"]);
});

test("a model switch during the wait: the poll goes on, no turn runs, and the session ends in time", async () => {
    for (const [childEndsMs, byMs] of [[20_000, 26_000], [Infinity, 66_000]]) {
        const run = await driveSession([prompt("open"), command("done"), elapse(2_000), setModel, elapse(300_000)], { start: withChild(), childStatus: endsAt(childEndsMs) });
        assert.ok(assertEnded(run, "done").atMs < byMs);
        assert.deepEqual(run.turns.map(label), ["open#0"]);
        assert.ok(run.inputs.length < 10, `${run.inputs.length} executions`);
    }
});

test("back-to-back model switches do not hold the shutdown's poll back: the session ends at its deadline", async () => {
    // Each switch takes 20 s and is queued behind the one before. All are there before the deadline.
    const switches = Array.from({ length: 12 }, (_, index) => atOnce({ ...setModel, id: `model-${index}` }));
    const run = await driveSession([prompt("open"), command("done"), elapse(2_000), ...switches, elapse(300_000)], {
        start: withChild(), activityMs: (name) => (name === "updateSessionModel" ? 20_000 : 0),
    });
    // One switch can be running when the deadline passes. No second one starts before the session ends.
    assertTakesNothingLate(run);
    const { atMs } = assertEnded(run, "done");
    assert.ok(atMs >= 60_000 && atMs < 86_000, `ended at ${atMs} ms`);
    assert.ok(run.answers.filter((entry) => entry.cmd === "set_model").length <= 4, `${run.answers.length} answers`);
    assert.deepEqual(run.turns.map(label), ["open#0"]);
});

test("a slow continue-as-new during the wait does not move the deadline: no message is taken after it", async () => {
    // Ten polls end an execution at second 50, with 5 s left on the next poll. The new execution starts before or after second 60.
    for (const [restartMs, messageMs] of [[8_000, 61_000], [11_000, 55_000]]) for (const message of [setModel, prompt("hello")]) {
        const run = await driveSession([command("done"), elapse(messageMs), atOnce(message), elapse(300_000)], { start: withChild(), restartMs });
        assert.equal(run.inputs.length, 1);
        assert.equal(run.taken.length, 1, `${restartMs}: ${JSON.stringify(run.takenAtMs)}`);
        assertTakesNothingLate(run);
        assert.ok(assertEnded(run, "done").atMs <= 62_000);
        assert.equal(run.answers.length, 1);
    }
});

test("a full queue and a busy sub-agent: the queued prompts are reported once, no poll is queued, and no lost timer is reported", async () => {
    // Twenty prompts, too large for two to share a bucket, fill the queue.
    const full = Array.from({ length: 20 }, (_, index) => atOnce(prompt(`${index} ${"x".repeat(15 * 1024)}`)));
    // The report of the second case takes 7 s, so the poll is overdue when the session looks at its timer again.
    // In the last cases a message comes just before a poll, and the poll comes due between two reads of the clock.
    const message = (ms) => [elapse(ms), prompt("hello")];
    for (const [late, clockReadMs, reportMs] of [[[], 0, 0], [message(2_000), 0, 7_000], ...Array.from({ length: 20 }, (_, index) => [message(3_000 + index * 200), 300, 0])]) {
        const run = await driveSession([...full, atOnce(command("done")), ...late, elapse(300_000)], {
            start: withChild(), clockReadMs, activityMs: slow(reportMs),
        });
        assertEnded(run, "done");
        assert.deepEqual(dropped(run).map(([kinds, reasons]) => [kinds.length, new Set([...kinds, ...reasons])]), [[20, 1], ...(late.length > 0 ? [[1, 1]] : [])].map(([count]) => [count, new Set(["prompt", "session-ending"])]));
        const queued = [...run.kv].filter(([key]) => key.startsWith("fifo.")).flatMap(([, value]) => JSON.parse(value ?? "[]"));
        assert.deepEqual(queued, []);
    }
});

test("a regeneration that runs when the command comes does not hold the shutdown's poll back", async () => {
    const regenerate = { type: "cmd", cmd: "regenerate", id: "regen", args: { source: "operator", force: true } };
    const run = await driveSession([prompt("open"), regenerate, atOnce(command("done"), 5), elapse(900_000)], {
        start: withChild(),
        activity: (name) => ({
            runRegenArchive: { archiveArtifactId: "archive-1" }, runRegenSpawnDistiller: { distillerSessionId: "distiller-1" }, runRegenCheckDistiller: { status: "running" },
        })[name],
    });
    assert.ok(run.events.some((event) => event.eventType === "session.regenerate_requested"));
    assert.ok(!run.events.some((event) => /^session\.(regenerate_failed|epoch_committed)$/.test(event.eventType)), "the regeneration still runs at the end");
    const sentAtMs = run.childCommands[0].atMs;
    const { atMs } = assertEnded(run, "done");
    assert.ok(atMs - sentAtMs >= 60_000 && atMs - sentAtMs < 66_000, `ended ${atMs - sentAtMs} ms after the command`);
    assert.deepEqual(run.turns.map(label), ["open#0"]);
});

test("a Workflow intake write that fails again and again does not hold the shutdown's poll back", async () => {
    let claims = 0;
    const run = await driveSession([prompt("open"), command("done"), elapse(1_000), intake, elapse(400_000)], {
        start: withChild({ sessionId: INTAKE_SESSION }), activity: (name) => { if (name === WORKFLOW_INTAKE_ACTIVITIES.claim) claims += 1; return storeDown(name); },
    });
    assert.ok(claims >= 2, `${claims} claims failed`);
    assert.ok(assertEnded(run, "done", "stop", INTAKE_SESSION).atMs < 66_000);
    assert.deepEqual(run.turns.map(label), ["open#0"]);
});

// Each report of a dropped message takes 7 s, and the next message is there already.
const twelve = Array.from({ length: 12 }, (_, index) => atOnce(prompt(`more ${index}`)));
for (const [where, script, options] of [
    ["while an earlier intake write waits for its next try", [prompt("open"), command("done"), elapse(1_000), intake, elapse(29_900), ...twelve], { start: withChild({ sessionId: INTAKE_SESSION }), activity: storeDown }],
    ["in the pre-dispatch sweep that found the command", [prompt("held"), atOnce(command("done"), 1), ...twelve], { start: withChild() }],
]) {
    test(`a stream of messages ${where} does not hold the deadline back`, async () => {
        const run = await driveSession([...script, elapse(300_000)], { ...options, activityMs: slow(7_000) });
        assertTakesNothingLate(run);
        // Only the report that was running at the deadline is finished first.
        const { atMs } = assertEnded(run, "done", "stop", run.input.sessionId);
        assert.ok(atMs - run.childCommands[0].atMs < 68_000, `ended at ${atMs} ms`);
        assert.ok(dropped(run).length > 0 && dropped(run).length < 12, `${dropped(run).length} messages were taken`);
    });
}

test("a command after another command: each gets one answer, and the session ends as the first one asked", async () => {
    const run = await driveSession([prompt("open"), command("cancel", "first"), elapse(2_000), command("done", "second"), elapse(300_000)], { start: withChild(), childStatus: endsAt(9_000) });
    assertEnded(run, "cancel", "first");
    assert.deepEqual(answersTo(run, "second").map((entry) => entry.result), [{ ok: true, message: "Shutdown already in progress (cancel)." }]);
    assert.equal(run.childCommands.length, 1);
});

for (const [where, script, options] of [
    ["the drain", [prompt("open"), command("done", "first"), FIRE], { eager: true }],
    ["the pre-dispatch sweep", [prompt("held"), atOnce(command("done", "first"), 1)], {}],
]) {
    test(`a last update and a later command in one pass of ${where}: the session has ended, and the command is not taken`, async () => {
        const run = await driveSession([...script, atOnce(childEnded), atOnce(command("cancel", "second")), elapse(300_000)], { start: withChild(), ...options });
        assertEnded(run, "done", "first");
        assert.deepEqual(answersTo(run, "second"), []);
        assert.deepEqual(run.events.filter((event) => event.eventType === "session.command_received").map((event) => event.data.id), ["first"]);
        assert.equal(run.childCommands.length, 1);
    });
}

test("a last update and a model switch in one pass: a session that answered that it ended does not go on", async () => {
    const run = await driveSession([prompt("open"), command("done"), FIRE, atOnce(childEnded), atOnce(setModel), elapse(300_000)], { start: withChild(), eager: true });
    assertEnded(run, "done");
    assert.deepEqual([run.inputs, run.turns], [[], []]);
});

test("only a message that was not delivered is reported so: a withdrawn message and a second copy of a delivered one keep their own records", async () => {
    const run = await driveSession([prompt("open"), command("done"), prompt("open"), { cancelPending: ["id-withdrawn"] }, prompt("withdrawn"), prompt("hello"), elapse(300_000)], { start: withChild() });
    assertEnded(run, "done");
    assert.deepEqual(dropped(run), [[["prompt"], ["session-ending"], ["id-hello"]]]);
    assert.deepEqual(run.events.filter((event) => event.eventType === "pending_messages.cancelled").map((event) => event.data.clientMessageIds), [["id-withdrawn"]]);
});

for (const second of ["returned", "thrown"]) {
    test(`the issue's sequence with a ${second} error: the session ends cleanly, and nothing runs after the command`, async () => {
        const run = await driveSession([
            prompt("open"), command("done"), prompt("interrupt"), FIRE, prompt("fresh"), setModel, prompt("healthy"), prompt("FAIL later"), elapse(300_000),
        ], { start: withChild(cron), turn: (input) => (input.cycleOrigin === "cron" ? failedTurn : failsOnce(second === "returned")(input)) });
        assertEnded(run, "done");
        assert.deepEqual(run.turns.map(label), ["open#0"]);
        assert.deepEqual(dropped(run).flatMap(([, , ids]) => ids), ["id-interrupt", "id-fresh", "id-healthy", "id-FAIL-later"]);
    });
}

// ─── A session that comes from 1.0.88 ───────────────────────

/** Run the frozen 1.0.88 until it hands over to the latest version, and give the input and stored state it left. */
async function handedOverBy1088(script, options = {}) {
    const run = await driveSession(script, { start: withChild(cron), ...options, version: "1.0.88", stopAt: LATEST });
    assert.equal(run.end, "handed over");
    assert.equal(run.input.pendingShutdown.mode, "done");
    assert.deepEqual(answersTo(run, "stop"), []);
    return { start: run.input, kv: run.kv, nowMs: run.nowMs };
}

test("a shutdown that 1.0.88 let a message interrupt is forgotten: the session goes on, and its owed retry goes first", async () => {
    const stale = await handedOverBy1088([prompt("open"), command("done"), prompt("interrupt"), FIRE], { turn: (input) => (input.cycleOrigin === "cron" ? failedTurn : undefined) });
    assert.equal(stale.start.waitingForAgentIds, undefined);
    assert.ok(stale.start.ownedRetry);
    const run = await driveSession([prompt("fresh"), prompt("FAIL later"), prompt("last"), elapse(120_000)], { ...stale, turn: failsOnce() });
    assert.equal(run.error, null);
    assert.equal(run.end, "waiting");
    assert.deepEqual(run.turns.map(label), ["cron#1", "fresh#0", "FAIL later#0", "FAIL later#1", "last#0"]);
    assert.equal(run.turns[0].prompt, stale.start.ownedRetry.prompt);
    assert.deepEqual(dropped(run), []);
    assert.equal(run.input.pendingShutdown, undefined);
});

test("a live shutdown from 1.0.88 goes on under the rule: a message is dropped, an owed retry does not run, and the session ends", async () => {
    // 1.0.88 found the command in the sweep before a turn, ran that turn, and it threw: the retry is owed, and no poll is armed.
    for (const childEndsMs of [0, Infinity]) {
        const live = await handedOverBy1088([prompt("FAIL one"), atOnce(command("done"), 1)], { start: withChild(), turn: failsOnce() });
        assert.deepEqual(live.start.waitingForAgentIds, [CHILD.orchId]);
        assert.ok(live.start.ownedRetry && !live.start.activeTimerState);
        const run = await driveSession([atOnce(prompt("hello")), elapse(300_000)], { ...live, childStatus: endsAt(childEndsMs) });
        assertEnded(run, "done");
        assert.deepEqual(run.turns, []);
        // With its child ended already, the session ends at its first poll, before it reads the message.
        assert.deepEqual(dropped(run), childEndsMs === 0 ? [] : [[["prompt"], ["session-ending"], ["id-hello"]]]);
    }
});

test("a live shutdown from 1.0.88 with a queued prompt: the prompt is reported once and does not run", async () => {
    // 1.0.88 read the prompt, the command and a model switch in one pass, and the switch continued as new.
    const live = await handedOverBy1088([prompt("queued"), atOnce(command("done")), atOnce(setModel)], { start: withChild() });
    assert.deepEqual(live.start.waitingForAgentIds, [CHILD.orchId]);
    // The runtime's own marker for steers that were carried over is no message of a sender: nothing is reported for it.
    const marker = { kind: "prompt", prompt: "carried steers", bootstrap: true, carriedSteersWake: true };
    live.kv.set("fifo.0", JSON.stringify([...JSON.parse(live.kv.get("fifo.0")), marker]));
    const run = await driveSession([elapse(300_000)], { ...live });
    assertEnded(run, "done");
    assert.deepEqual([run.turns, dropped(run)], [[], [[["prompt"], ["session-ending"], ["id-queued"]]]]);
});

// ─── Without a command nothing changes ──────────────────────

test("controls without a command: owed retries, agent waits and queued prompts behave as before", async () => {
    const chain = await driveSession([prompt("open"), prompt("interrupt"), FIRE, prompt("fresh"), prompt("FAIL later"), prompt("last")], {
        start: withChild(cron),
        turn: (input, log) => (input.cycleOrigin === "cron" && log.turns.filter((turn) => turn.cycleOrigin === "cron").length === 1 ? failedTurn : failsOnce()(input)),
    });
    assert.deepEqual(chain.turns.map(label), ["open#0", "interrupt#0", "cron#0", "cron#1", "fresh#0", "FAIL later#0", "FAIL later#1", "last#0"]);
    const waits = await driveSession([prompt("open"), elapse(2_000), prompt("interrupt"), elapse(120_000)], {
        start: withChild(), turn: (input) => (input.prompt === "open" ? { type: "wait_for_agents", agentIds: [CHILD.orchId] } : undefined),
    });
    assert.deepEqual(waits.turns.map(label), ["open#0", "interrupt#0"]);
    for (const run of [chain, waits]) assert.deepEqual([run.end, run.answers, dropped(run)], ["waiting", [], []]);
});

// ─── Random search ──────────────────────────────────────────

const seeded = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One random session: 25 messages and steps, then ten quiet minutes. */
async function randomSession(seed, withCommands) {
    const rand = seeded(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    let n = 0;
    const commands = new Map();
    const makers = [
        () => prompt(`message ${++n}`), () => ({ prompt: `no ids ${++n}`, sender: USER }), () => prompt(`agent ${++n}`, { sender: AGENT }),
        () => ({ prompt: "[CHILD_UPDATE from=child-a type=cycle iter=1]\nupdate", sender: { kind: "agent", sessionId: "child-a" } }),
        () => ({ prompt: "[CHILD_UPDATE from=child-a type=completed iter=1]\nfinished", sender: { kind: "agent", sessionId: "child-a" } }),
        () => FIRE, () => FIRE, () => elapse(7_000), () => ({ ...setModel, id: `model-${++n}`, args: { model: `test:m${n}` } }),
        () => ({ cancelPending: [`id-message-${Math.max(1, n)}`] }), () => answer, () => ({ prompt: `queued ${++n}`, bootstrap: true }),
        ...(withCommands ? [() => { const cmd = pick(Object.keys(ENDS)); commands.set(`stop-${++n}`, cmd); return command(cmd, `stop-${n}`); }, () => intake, () => atOnce(prompt(`message ${++n}`))] : []),
    ];
    const script = Array.from({ length: 25 }, () => pick(makers)());
    const childEndsAfter = pick([3_000, 30_000, Infinity]);
    // With commands, the store and a continue-as-new can be slow, and the store refuses every intake write.
    const activityMs = slow(withCommands ? pick([0, 7_000, 20_000]) : 0);
    const restartMs = withCommands ? pick([0, 0, 4_000, 12_000]) : 0;
    let commandAt = null;
    const failed = [];
    const late = [];
    const run = await driveSession([...script, elapse(600_000)], {
        start: withChild({ sessionId: INTAKE_SESSION }), eager: rand() < 0.5, maxExecutions: 400, activityMs, restartMs, activity: storeDown,
        childStatus: (nowMs, log) => {
            if (log.childCommands.length > 0) commandAt ??= nowMs;
            return commandAt !== null && nowMs - commandAt >= childEndsAfter ? "completed" : "running";
        },
        turn: (input, log) => {
            // Kept for the caller: an assertion that throws here would look like a failed turn, which the session tries again.
            if (log.events.some((event) => event.eventType === "session.command_received" && commands.has(event.data.id))) late.push(input.prompt);
            const outcome = pick(["ok", "ok", "throws", "returns", "wait", "cron", "question", "agents"]);
            failed.push(outcome === "throws" || outcome === "returns");
            if (outcome === "throws") throw enoent();
            return {
                returns: failedTurn, wait: { type: "wait", seconds: 120, reason: "w" }, cron: { type: "cron", action: "set", intervalSeconds: 600, reason: "tick" },
                question: { type: "input_required", question: "q?" }, agents: { type: "wait_for_agents", agentIds: [CHILD.orchId] },
            }[outcome];
        },
    });
    return { run, commands, failed, late };
}

for (const withCommands of [false, true]) {
    test(`random sessions ${withCommands ? "with" : "without"} commands: ${withCommands ? "each one that took a command ends as asked" : "each one goes on"}, and none fails or loops`, async () => {
        const ends = {};
        let drops = 0;
        let queued = 0;
        let retries = 0;
        for (let seed = 1; seed <= Number(process.env.SEEDS ?? 400); seed += 1) {
            const { run, commands, failed, late } = await randomSession(seed, withCommands);
            const where = `seed ${seed}`;
            assert.equal(run.error, null, `${where}: ${run.error?.stack}`);
            assert.deepEqual(late, [], `${where}: a turn started after a command`);
            assertTakesNothingLate(run, where);
            ends[run.end] = (ends[run.end] ?? 0) + 1;
            const received = run.events.filter((event) => event.eventType === "session.command_received" && commands.has(event.data.id)).map((event) => event.data.id);
            assert.equal(run.end, received.length > 0 ? ENDS[commands.get(received[0])].end : "waiting", where);
            for (const id of commands.keys()) assert.equal(answersTo(run, id).length, received.includes(id) ? 1 : 0, `${where}: ${id}`);
            // Each message taken after the command is reported once, but for one that was withdrawn before it came.
            const later = received.length === 0 ? [] : run.taken.slice(run.taken.findIndex((message) => message.id === received[0])).filter((message) => message.answer !== undefined || (message.prompt && !message.workflowIntake && !message.prompt.startsWith("[CHILD_UPDATE")));
            const withdrawn = later.filter((message) => run.taken.slice(0, run.taken.indexOf(message)).some((other) => other.cancelPending?.includes(message.clientMessageIds?.[0])));
            const reports = dropped(run).filter(([, reasons]) => reasons[0] === "session-ending");
            const queueReports = reports.length - (later.length - withdrawn.length);
            assert.ok(queueReports === 0 || (queueReports === 1 && received.length > 0), `${where}: ${queueReports} reports of what was queued`);
            queued += queueReports;
            // Every prompt that a session took before it ended ran, was withdrawn, or was reported once.
            if (received.length > 0) for (const id of run.taken.flatMap((message) => message.workflowIntake ? [] : message.clientMessageIds ?? [])) {
                if (run.taken.some((message) => message.cancelPending?.includes(id))) continue;
                const ran = run.turns.some((turn) => turn.retryCount === 0 && turn.clientMessageIds.includes(id)) ? 1 : 0;
                assert.equal(ran + reports.filter(([, , ids]) => ids.includes(id)).length, 1, `${where}: ${id}`);
            }
            drops += later.length;
            // The turn after a failed one is its retry, until the third attempt. Only the end of the session drops one.
            run.turns.forEach((turn, index) => {
                const next = run.turns[index + 1];
                const owed = failed[index] && turn.retryCount < 2;
                if (next) assert.equal(next.retryCount, owed ? turn.retryCount + 1 : 0, `${where}: turn ${index + 1}`);
                else if (owed) assert.notEqual(run.end, "waiting", `${where}: the retry of turn ${index} was never sent`);
                if (owed && next) retries += 1;
            });
        }
        assert.ok(retries > 50, `${retries} retries`);
        if (withCommands) {
            assert.ok(drops > 50, `${drops} messages came after a command`);
            assert.ok(queued > 20, `${queued} commands found queued messages`);
            for (const end of ["waiting", "done", "cancelled", "deleted"]) assert.ok(ends[end] > 0, `no session ended ${end}: ${JSON.stringify(ends)}`);
        }
        if (process.env.SHOW_ENDS) console.log(JSON.stringify({ withCommands, ends, drops, queued, retries }));
    });
}
