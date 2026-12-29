/**
 * The lasting name of a turn, by which a later attempt finds the commands that an earlier one ran in the sandbox. The real session
 * program on a virtual clock (helpers/orchestration-clock.mjs).
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla GateRefuses
import test from "node:test";
import assert from "node:assert/strict";
import { atOnce, driveSession, elapse } from "../helpers/orchestration-clock.mjs";

const MINUTE = 60_000;
const GATES = {
    budget: () => ({ type: "wait", seconds: 600, reason: "budget", gate: "budget", budget: true }),
    workspace: () => ({ type: "wait", seconds: 30, reason: "folder", gate: "workspace", code: "WORKSPACE_UNAVAILABLE" }),
};
const HOURLY = { cronSchedule: { intervalSeconds: 3600, reason: "Deploy the site." }, activeTimerState: { type: "cron", remainingMs: MINUTE, originalDurationMs: 60 * MINUTE, reason: "Deploy the site." } };
const lost = () => { throw new Error("the worker is gone"); };
/** Runs the script. `answers` are the results of the turns in order, and every turn after them works. */
async function names(script, answers, start = {}, activity = () => undefined) {
    const seen = [];
    const log = await driveSession(script, { start, maxExecutions: 200, activity, turn: (input) => {
        seen.push({ name: input.turnName, earlier: input.earlierTurnNames ?? [], prompt: input.prompt, held: input.stashedPrompts ?? [], note: input.workspaceNotice ?? "" });
        return answers[seen.length - 1]?.();
    } });
    assert.equal(log.end, "waiting", String(log.error));
    return seen;
}

for (const [gate, refuses] of Object.entries(GATES)) {
    for (const [what, script, start] of [
        ["a schedule", [elapse(30 * MINUTE)], HOURLY],
        ["the end of a wait", [elapse(30 * MINUTE)], { activeTimerState: { remainingMs: 30_000, originalDurationMs: 30_000, reason: "the build", type: "wait" } }],
        ["a message", [{ prompt: "Deploy the site." }, elapse(30 * MINUTE)], {}],
    ]) {
        test(`${gate}: a turn of ${what} is cut, and the gate refuses its next attempt: it goes on under its name`, async () => {
            const [first, refused, next] = await names(script, [lost, refuses], start);
            assert.ok(first.name);
            assert.deepEqual([refused.name, next.name], [first.name, first.name]);
        });
    }

    test(`${gate}: a wake-up that the gate held fails for good: each later one is a new turn, and only the next one knows the old name`, async () => {
        const seen = await names([elapse(210 * MINUTE)], [refuses, lost, lost, lost], HOURLY);
        const [{ name }] = seen;
        assert.deepEqual(seen.slice(1, 4).map((turn) => turn.name), [name, name, name]);
        const later = seen.slice(4);
        assert.equal(new Set([name, ...later.map((turn) => turn.name)]).size, 4, "each turn has a name of its own");
        // The folder gate keeps the text of a wake-up, and the budget does not.
        const brings = [gate === "workspace", false, false];
        assert.deepEqual(later.map(({ note }) => note.includes("Deploy the site.")), brings);
        assert.deepEqual(later.map(({ earlier }) => earlier), [[name], [], []]);
    });

    test(`${gate}: a message that the gate held fails for good, and the next message brings it again: a new turn that knows the old name`, async () => {
        const seen = await names([{ prompt: "Deploy the site." }, elapse(30 * MINUTE), { prompt: "And now?" }, elapse(MINUTE), { prompt: "Thank you." }], [refuses, lost, lost, lost]);
        const [{ name }] = seen;
        assert.deepEqual(seen.slice(4).map(({ prompt, held, earlier }) => [prompt, held, earlier]), [["And now?", ["Deploy the site."], [name]], ["Thank you.", [], []]]);
        assert.equal(new Set([name, seen[4].name, seen[5].name]).size, 3);
    });

    test(`${gate}: 25 later turns that never reached the model do not push out the one that can have run a command`, async () => {
        const never = () => ({ type: "error", message: "not allowed", retryable: false, notRun: true });
        const more = Array.from({ length: 25 }, (_, n) => [{ prompt: `Try ${n}` }, elapse(MINUTE)]).flat();
        const seen = await names([{ prompt: "Deploy the site." }, elapse(30 * MINUTE), ...more, { prompt: "And now?" }], [refuses, lost, lost, lost, ...Array(25).fill(never)]);
        const { prompt, held, earlier } = seen.at(-1);
        assert.deepEqual([prompt, held, earlier], ["And now?", ["Deploy the site."], [seen[0].name]]);
    });
}

test("a message fails for good: its three attempts have one name, the next message knows it, and the one after that does not", async () => {
    const seen = await names([{ prompt: "Deploy the site." }, elapse(30 * MINUTE), { prompt: "And now?" }, elapse(MINUTE), { prompt: "Thank you." }], [lost, lost, lost]);
    const [{ name }] = seen;
    assert.deepEqual(seen.map((turn) => [turn.name === name, turn.earlier]), [[true, []], [true, []], [true, []], [false, [name]], [false, []]]);
});

const failed = (more = {}) => () => ({ type: "error", message: "401 not allowed", retryable: false, ...more });
const stopped = () => ({ type: "stopped", reason: "enough" });
const stoppedEarly = (more = {}) => () => ({ type: "stopped", reason: "enough", notRun: true, ...more });
const refused = (more = {}) => () => ({ type: "completed", content: "You cannot use this folder.", notRun: true, ...more });
const three = [{ prompt: "Deploy the site." }, elapse(MINUTE), { prompt: "And now?" }, elapse(MINUTE), { prompt: "Thank you." }];
for (const [what, answers, knows] of [
    ["fails after its model got the prompt", [failed()], [[], [0], []]],
    ["fails before its model ran, after a run that was lost", [failed({ notRun: true, ranBefore: true })], [[], [0], []]],
    ["starts again, and its folder is refused for good", [refused({ ranBefore: true })], [[], [0], []]],
    ["never ran, because its folder is refused for good", [refused()], [[], [], []]],
    ["never ran", [failed({ notRun: true })], [[], [], []]],
    ["fails, and the next one fails before its model got the prompt", [failed(), failed({ notRun: true })], [[], [0], [0]]],
    ["fails, and the next one fails, too", [failed(), failed()], [[], [0], [1]]],
    ["is stopped", [stopped], [[], [], []]],
    ["fails, and the next one is stopped", [failed(), stopped], [[], [0], [0]]],
    ["fails, and the next one is stopped before its model got the prompt", [failed(), stoppedEarly()], [[], [0], [0]]],
    ["fails, and the next one starts again and is stopped before its model got the prompt", [failed(), stoppedEarly({ ranBefore: true })], [[], [0], [0]]],
    ["is stopped before its model got the prompt", [stoppedEarly()], [[], [], []]],
    ["works", [], [[], [], []]],
]) {
    test(`a turn ${what}: which turns the later ones know`, async () => {
        const seen = await names(three, answers);
        assert.deepEqual(seen.map(({ earlier }) => earlier.map((name) => seen.findIndex((turn) => turn.name === name))), knows);
    });
}

test("a turn fails for good, and the folder of 25 later ones is refused: the next one with a model still knows it", async () => {
    const more = Array.from({ length: 25 }, (_, n) => [{ prompt: `Try ${n}` }, elapse(MINUTE)]).flat();
    const seen = await names([{ prompt: "Deploy the site." }, elapse(MINUTE), ...more, { prompt: "And now?" }], [failed(), ...Array(25).fill(refused())]);
    assert.deepEqual([seen.at(-1).prompt, seen.at(-1).earlier], ["And now?", [seen[0].name]]);
});

test("a turn loses an attempt and is stopped in the next one: the next message knows nothing of it", async () => {
    const seen = await names([{ prompt: "Deploy the site." }, elapse(5 * MINUTE), { prompt: "And now?" }], [lost, stopped]);
    assert.deepEqual(seen.map(({ earlier }) => earlier), [[], [], []]);
});

for (const [how, fails] of [["throws", lost], ["returns an error", () => ({ type: "error", message: "the model failed" })]]) {
    test(`an attempt that ${how}, and the conversation starts anew before its retry: the retry is a new turn that knows the old name`, async () => {
        const regenerate = { type: "cmd", cmd: "regenerate", id: "regen", args: { source: "operator", force: true, distillMode: "deterministic" } };
        const seen = await names([{ prompt: "Deploy the site." }, elapse(5_000), atOnce(regenerate), elapse(30 * MINUTE), { prompt: "Thank you." }], [fails, lost], {}, (name) => ({
            runRegenArchive: { archiveArtifactId: "archive-1" }, runRegenDistill: { packageArtifactId: "package-1", bootstrap: "What happened so far." },
        })[name]);
        const [first, ...later] = seen;
        const [retry, again] = later.filter(({ prompt }) => prompt.startsWith("Deploy the site."));
        assert.notEqual(retry.name, first.name);
        assert.deepEqual([retry.earlier, again.name, again.earlier], [[first.name], retry.name, [first.name]]);
        const grounding = later.find(({ prompt }) => prompt.startsWith("What happened so far."));
        assert.deepEqual([[first.name, retry.name].includes(grounding.name), grounding.earlier], [false, []]);
    });
}
