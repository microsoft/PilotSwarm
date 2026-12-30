import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController } from "../src/controller.js";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";
import { createStore } from "../src/store.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeTarget() {
    const listeners = new Map();
    return {
        visibilityState: "visible",
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type) => listeners.delete(type),
        fire: (type) => listeners.get(type)?.(),
        listeners,
    };
}

async function harness(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const win = fakeTarget();
    const doc = fakeTarget();
    globalThis.addEventListener = win.addEventListener;
    globalThis.removeEventListener = win.removeEventListener;
    globalThis.document = doc;
    const net = { up: false, sent: [], tries: 0, hold: null };
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    const controller = new PilotSwarmUiController({
        store,
        transport: {
            stop: async () => {},
            sendMessage: async (_sessionId, text) => {
                net.tries += 1;
                if (net.hold) await net.hold;
                if (!net.up) throw new TypeError("Failed to fetch");
                net.sent.push(text);
            },
        },
    });
    controller.syncSessionEvents = async () => {};
    controller.scheduleSessionsRefresh = () => {};
    controller.scheduleOutboxRecheck = () => {};
    t.after(async () => {
        await controller.stop();
        delete globalThis.addEventListener;
        delete globalThis.removeEventListener;
        delete globalThis.document;
    });
    const advance = async (ms) => {
        t.mock.timers.tick(ms);
        for (let i = 0; i < 5; i += 1) await settle();
    };
    const send = async (text) => {
        controller.queuePromptInOutbox("s1", text);
        await controller.dispatchPendingOutbox("s1").catch(() => {});
    };
    return { controller, net, win, doc, advance, send };
}

test("failed sends wait 1, 2, 4, 8, 16 and then at most 30 seconds", async (t) => {
    const { net, advance, send } = await harness(t);
    await send("one");
    assert.equal(net.tries, 1);
    for (const [index, wait] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
        await advance(wait - 1);
        assert.equal(net.tries, index + 1, `no try before ${wait} ms`);
        await advance(1);
        assert.equal(net.tries, index + 2, `a try at ${wait} ms`);
    }
});

test("a success sends the rest after 10 ms and sets the wait back to 1 second", async (t) => {
    const { net, advance, send } = await harness(t);
    await send("one");
    await advance(1000);
    net.up = true;
    await send("two");
    await advance(10);
    assert.deepEqual(net.sent, ["one", "two"]);
    net.up = false;
    await send("three");
    const tries = net.tries;
    await advance(1000);
    assert.equal(net.tries, tries + 1);
});

for (const [name, wake] of [["online", ({ win }) => win.fire("online")], ["visible", ({ doc }) => doc.fire("visibilitychange")]]) {
    test(`the prompt goes out at once when the page is ${name} again`, async (t) => {
        const h = await harness(t);
        await h.send("one");
        h.net.up = true;
        wake(h);
        await h.advance(10);
        assert.deepEqual(h.net.sent, ["one"]);
    });
}

for (const [name, during] of [["the browser comes online", ({ win }) => win.fire("online")], ["a new prompt arrives", ({ controller }) => controller.queuePromptInOutbox("s1", "two")]]) {
    test(`a send that fails after ${name} is tried again at once`, async (t) => {
        const h = await harness(t);
        await h.send("zero");
        let release;
        h.net.hold = new Promise((resolve) => { release = resolve; });
        await h.advance(1000);
        during(h);
        h.net.hold = null;
        release();
        await h.advance(0);
        const tries = h.net.tries;
        await h.advance(10);
        assert.equal(h.net.tries, tries + 1);
    });
}

test("stop() ends the retries and removes the listeners", async (t) => {
    const { controller, net, win, doc, advance, send } = await harness(t);
    await send("one");
    await controller.stop();
    await advance(60000);
    assert.equal(net.tries, 1);
    assert.equal(win.listeners.size + doc.listeners.size, 0);
});
