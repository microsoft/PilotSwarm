/**
 * A client that waits for an answer reads the status first and the latest answer second. A new answer can come between the two.
 * Then the client holds an old status and a new answer. It must still return this answer when the session is idle.
 * No database, no real wait.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmClient, PilotSwarmSession } from "../../dist/client.js";

const answer = (version, content = `answer ${version}`) => ({ schemaVersion: 1, version, emittedAt: 1, iteration: version, type: "completed", content });
const question = (version) => ({ schemaVersion: 1, version, emittedAt: 1, iteration: version, type: "input_required", question: `question ${version}` });

/**
 * One step is what the client sees, and `iteration` is the turn that its status names: the status that it reads, and the latest answer when it asks for it right after.
 * The last step of a prompt stays. `prompts[n]` has the steps after prompt n + 1.
 */
function session(prompts, before = { status: "idle", responseVersion: 0, latest: null }) {
    let now = before;
    let version = 1;
    let steps = [];
    let sent = 0;
    const replies = [];
    const more = () => { now = steps.shift(); version += 1; };
    return {
        replies,
        read: () => ({ version, status: { status: now.status, iteration: now.iteration ?? now.responseVersion, responseVersion: now.responseVersion } }),
        latest: () => now.latest,
        send: () => { steps = [...prompts[sent]]; sent += 1; },
        /** The next step, for a caller that saw `after`. When nothing is left, a short real pause, so that a wait can run out of time. */
        change: async (after) => {
            if (version <= after && steps.length > 0) more();
            else if (version <= after) await new Promise((resolve) => setTimeout(resolve, 5));
        },
        /** The session goes on while nobody waits. */
        goOn: (step) => { steps.push(step); },
    };
}

function open(world, onUserInput) {
    const client = new PilotSwarmClient({});
    const status = () => { const { version, status: custom } = world.read(); return { status: "Running", customStatusVersion: version, customStatus: JSON.stringify(custom) }; };
    client._catalog = {
        getSession: async () => ({ sessionId: "s", state: "idle", orchestrationId: "session-s", parentSessionId: null }),
        requireSessionSandboxBinding: async () => ({ kind: "null", membershipState: "active" }),
        updateSession: async () => {},
    };
    client.activeOrchestrations.set("s", "session-s");
    client.duroxideClient = {
        getStatus: async () => status(),
        waitForStatusChange: async (_id, after) => { await world.change(after); return status(); },
        getValue: async () => (world.latest() ? JSON.stringify(world.latest()) : null),
        enqueueEvent: async (_id, _queue, text) => { const message = JSON.parse(text); if (message.prompt) world.send(); else world.replies.push(message.answer); },
    };
    return new PilotSwarmSession("s", client, onUserInput);
}

test("an answer that comes between the status and the fetch is returned, and its text comes once", async () => {
    const world = session([[
        { status: "running", iteration: 2, responseVersion: 1, latest: answer(2) },
        { status: "idle", responseVersion: 2, latest: answer(2) },
    ]]);
    const texts = [];
    assert.equal(await open(world).sendAndWait("go", 500, (text) => texts.push(text)), "answer 2");
    assert.deepEqual(texts, ["answer 2"]);
});

test("an answer that is there while the session still runs is returned when it is idle with the same number", async () => {
    const world = session([[
        { status: "running", responseVersion: 1, latest: answer(1) },
        { status: "idle", responseVersion: 1, latest: answer(1) },
    ]]);
    const texts = [];
    assert.equal(await open(world).sendAndWait("go", 500, (text) => texts.push(text)), "answer 1");
    assert.deepEqual(texts, ["answer 1"]);
});

test("a newer answer still wins over one that was seen before", async () => {
    const world = session([[
        { status: "running", responseVersion: 1, latest: answer(1) },
        { status: "running", responseVersion: 1, latest: answer(1) },
        { status: "idle", responseVersion: 2, latest: answer(2) },
    ]]);
    const texts = [];
    assert.equal(await open(world).sendAndWait("go", 500, (text) => texts.push(text)), "answer 2");
    assert.deepEqual(texts, ["answer 1", "answer 2"]);
});

test("a question that comes between the status and the fetch is asked once", async () => {
    const world = session([[
        { status: "running", responseVersion: 1, latest: question(2) },
        { status: "input_required", responseVersion: 2, latest: question(2) },
        { status: "running", responseVersion: 2, latest: question(2) },
        { status: "idle", responseVersion: 3, latest: answer(3) },
    ]]);
    const asked = [];
    const one = open(world, async ({ question: text }) => { asked.push(text); return { answer: "yes" }; });
    assert.equal(await one.sendAndWait("go", 500), "answer 3");
    assert.deepEqual([asked, world.replies], [["question 2"], ["yes"]]);
});

test("after a wait that ran out of time, the next wait returns the answer", async () => {
    const world = session([[{ status: "running", iteration: 2, responseVersion: 1, latest: answer(2) }]]);
    const one = open(world);
    await one.send("go");
    await assert.rejects(one.wait(40), /Timeout/);
    world.goOn({ status: "idle", responseVersion: 2, latest: answer(2) });
    assert.equal(await one.wait(500), "answer 2");
});

test("an answer that nobody returned is not the answer of the next prompt", async () => {
    const world = session([
        [{ status: "running", iteration: 2, responseVersion: 1, latest: answer(2) }],
        [
            { status: "idle", responseVersion: 2, latest: answer(2) },
            { status: "running", responseVersion: 2, latest: answer(2) },
            { status: "idle", responseVersion: 3, latest: answer(3) },
        ],
    ]);
    const one = open(world);
    await one.send("first");
    await assert.rejects(one.wait(40), /Timeout/);
    world.goOn({ status: "idle", responseVersion: 2, latest: answer(2) });
    await world.change(world.read().version);
    await one.send("second");
    assert.equal(await one.wait(500), "answer 3");
});

// A stopped turn counts as an iteration. A turn that was refused does not, so the status goes back to the one before.
for (const [end, iteration] of [["stopped", 2], ["refused", 1]]) test(`when the turn of a prompt is ${end}, the answer of the turn before is not returned for it`, async () => {
    const world = session([[
        { status: "running", iteration: 2, responseVersion: 1, latest: answer(1) },
        { status: "idle", iteration, responseVersion: 1, latest: answer(1) },
    ]], { status: "running", iteration: 1, responseVersion: 0, latest: null });
    const texts = [];
    await assert.rejects(open(world).sendAndWait("go", 60, (text) => texts.push(text)), /Timeout/);
    assert.deepEqual(texts, ["answer 1"], "as before, the text of a turn that ends reaches a waiting client once");
});

test("an answer that was seen in its own turn is not returned after a later turn that ended without an answer", async () => {
    const world = session([[
        { status: "running", iteration: 1, responseVersion: 1, latest: answer(1) },
        { status: "running", iteration: 2, responseVersion: 1, latest: answer(1) },
        { status: "idle", iteration: 2, responseVersion: 1, latest: answer(1) },
    ]]);
    await assert.rejects(open(world).sendAndWait("go", 60), /Timeout/);
});

test("an answer that came before the prompt is not returned for it, also while the session renews its context", async () => {
    const world = session([
        [{ status: "idle", responseVersion: 1, latest: answer(1) }, { status: "running", responseVersion: 1, latest: answer(1) }],
        [
            { status: "running", responseVersion: 1, latest: answer(1) },
            { status: "idle", responseVersion: 1, latest: answer(1) },
            { status: "running", iteration: 2, responseVersion: 1, latest: answer(1) },
            { status: "idle", responseVersion: 2, latest: answer(2) },
        ],
    ]);
    const one = open(world);
    await one.send("first");
    for (let i = 0; i < 2; i += 1) await world.change(world.read().version);
    await one.send("second");
    assert.equal(await one.wait(500), "answer 2");
});

for (const [when, first, second] of [["before", 1, 1], ["after", 0, 1]]) {
    test(`a first wait that sees its answer ${when} the second prompt and runs out of time gives it to nobody`, async () => {
        const world = session([
            [{ status: "running", responseVersion: first, latest: first ? answer(first) : null }],
            [{ status: "running", responseVersion: second, latest: answer(second) }],
        ]);
        const one = open(world);
        await one.send("first");
        const firstWait = assert.rejects(one.wait(80), /Timeout/);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await one.send("second");
        await firstWait;
        world.goOn({ status: "idle", responseVersion: 1, latest: answer(1) });
        world.goOn({ status: "running", responseVersion: 1, latest: answer(1) });
        world.goOn({ status: "idle", responseVersion: 2, latest: answer(2) });
        assert.equal(await one.wait(500), "answer 2");
    });
}
