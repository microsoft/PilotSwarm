// A prompt whose send failed waits before the next try (issue #645): 1 s, then
// twice as long each time, at most 30 s, for each session on its own. A prompt
// that the server refuses for good is not tried again.
import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "pilotswarm-sdk/api";
import { PilotSwarmUiController, appReducer, createInitialState, createStore, selectOutboxOverlayBlocks } from "../src/index.js";
import { createSentPromptStore } from "../../../web/src/lib/sent-prompt-store.js";
import { linkSessionOutbox } from "../../../web/src/moa/session-outbox-link.js";

const A = "session-a";
const B = "session-b";
// 1 s, 2 s, 4 s, 8 s, 16 s and 30 s after the failure before.
const TRIES_IN_60_S = [0, 1, 3, 7, 15, 31];
const offline = () => { throw new TypeError("Failed to fetch"); };
const unavailable = () => { throw new ApiError("try later", { code: "SERVICE_UNAVAILABLE", status: 503 }); };
const accepted = async () => ({ queued: true });
const refuse = (message, fields) => () => { throw Object.assign(new Error(message), fields); };
const DETACHED = "This session was detached from its sandbox and cannot run commands or return to Worker.";
const detached = refuse(DETACHED, { status: 409, code: "SANDBOX_DETACHED", retryable: false });
const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

function setup(t, { send = offline, sentPrompts } = {}) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const h = { now: 0, sends: [], send };
    h.view = () => {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        store.dispatch({ type: "sessions/loaded", sessions: [A, B].map((sessionId) => ({ sessionId, title: sessionId, status: "idle" })) });
        store.dispatch({ type: "sessions/selected", sessionId: A });
        const controller = new PilotSwarmUiController({ store, sentPrompts, transport: {
            start: async () => {},
            stop: async () => {},
            listSessions: async () => [A, B].map((sessionId) => ({ sessionId, title: sessionId, status: "idle" })),
            getSession: async (sessionId) => ({ sessionId, title: sessionId, status: "idle" }),
            getSessionEvents: async () => [],
            subscribeSession: () => () => {},
            sendMessage: async (sessionId, text, options) => {
                h.sends.push({ at: h.now / 1000, sessionId, text, ids: options.clientMessageIds });
                return h.send(sessionId, text);
            },
        } });
        t.after(() => controller.stop());
        return controller;
    };
    h.controller = h.view();
    h.prompt = async (text, sessionId = A, controller = h.controller) => {
        controller.queuePromptInOutbox(sessionId, text);
        await controller.dispatchPendingOutbox(sessionId).catch(() => {});
        await settle();
    };
    h.pass = async (ms, each) => {
        for (const end = h.now + ms; h.now < end;) {
            h.now += 10;
            t.mock.timers.tick(10);
            await settle();
            await each?.(h.now);
        }
    };
    // The timer adds nothing to a wait, so a try is seen in its own 10 ms step.
    h.tries = (sessionId = A) => h.sends.filter((s) => s.sessionId === sessionId).map((s) => s.at);
    return h;
}

/** A browser page: a document, and the events of its window. */
function page(t) {
    const listeners = new Map();
    const target = {
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
    };
    const before = ["document", "addEventListener", "removeEventListener"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.assign(globalThis, target, { document: { visibilityState: "hidden", ...target } });
    t.after(() => {
        for (const [key, was] of before) {
            if (was) Object.defineProperty(globalThis, key, was);
            else delete globalThis[key];
        }
    });
    return {
        listeners,
        fire: async (type, visibilityState = "hidden") => {
            globalThis.document.visibilityState = visibilityState;
            listeners.get(type)?.({ type });
            await settle();
        },
    };
}

for (const [name, send] of [
    ["the network is down", offline],
    ["the server answers 503", unavailable],
    ["503 with retryable false", refuse("no provider", { status: 503, retryable: false })],
    ["408", refuse("could not renew sign-in", { status: 408, code: "SIGN_IN_TIMEOUT" })],
    ["429", refuse("too many requests", { status: 429 })],
    ["409 with retryable true", refuse("busy", { status: 409, code: "WORKSPACE_BUSY", retryable: true })],
    ["409 of a server that starts", refuse("NodeSdkTransport is not started", { status: 409, code: "INTERNAL_ERROR" })],
]) {
    test(`${name}: six tries in 60 seconds, with the same envelope`, async (t) => {
        const h = setup(t, { send });
        await h.prompt("check the build");
        await h.pass(60_000);
        assert.deepEqual(h.tries(), TRIES_IN_60_S);
        assert.equal(new Set(h.sends.map((s) => JSON.stringify([s.text, s.ids]))).size, 1);
        await h.pass(61_000);
        assert.deepEqual(h.tries().slice(6), [61, 91, 121], "never longer than 30 s");
    });
}

test("the list poll and the session sync do not shorten or lengthen the wait", async (t) => {
    const h = setup(t);
    await h.prompt("check the build");
    await h.pass(60_000, (now) => { if (now % 500 === 0) h.controller.maybeFlushQueuedOutbox(A); });
    assert.deepEqual(h.tries(), TRIES_IN_60_S);
});

test("a poll during a slow failing try does not shorten the next wait", async (t) => {
    const h = setup(t, { send: () => new Promise((_, reject) => setTimeout(() => reject(new TypeError("Failed to fetch")), 500)) });
    h.controller.queuePromptInOutbox(A, "check the build");
    h.controller.scheduleOutboxDispatch(A);
    await h.pass(10_000, () => { h.controller.maybeFlushQueuedOutbox(A); });
    // 10 ms, then each wait starts when the try before it failed.
    assert.deepEqual(h.tries(), [0.01, 1.51, 4.01, 8.51]);
});

for (const [name, type, visibility] of [
    ["the browser is online again", "online", "hidden"],
    ["the tab is visible again", "visibilitychange", "visible"],
]) {
    test(`${name}: the prompt goes out at once, and a new failure starts at 1 s again`, async (t) => {
        const browser = page(t);
        const h = setup(t);
        await h.controller.start();
        await h.prompt("check the build");
        await h.pass(20_000);
        assert.deepEqual(h.tries(), [0, 1, 3, 7, 15]);
        await browser.fire(type, visibility);
        await h.pass(1_500);
        assert.deepEqual(h.tries().slice(5), [20.01, 21.01]);
        h.send = accepted;
        await browser.fire(type, visibility);
        await h.pass(60_000);
        assert.deepEqual(h.tries().slice(7), [21.51]);
        assert.equal(h.controller.getSessionOutbox(A)[0].phase, "queued");
    });
}

test("a try that is under way when the browser is online again: the next wait is 1 s", async (t) => {
    const browser = page(t);
    const h = setup(t);
    await h.controller.start();
    await h.prompt("check the build");
    await h.pass(7_500);
    let fail;
    h.send = () => new Promise((_, reject) => { fail = () => reject(new TypeError("Failed to fetch")); });
    await h.pass(7_500);
    await browser.fire("online");
    h.send = accepted;
    fail();
    await settle();
    await h.pass(2_000);
    assert.deepEqual(h.tries(), [0, 1, 3, 7, 15, 16]);
});

test("another prompt of the user in that session sends the waiting one at once, in order", async (t) => {
    const h = setup(t);
    await h.prompt("first");
    await h.pass(20_000);
    h.send = accepted;
    await h.prompt("second");
    await h.pass(60_000);
    assert.deepEqual(h.sends.slice(5).map((s) => [s.at, s.text]), [[20, "first"], [20.01, "second"]]);
    assert.deepEqual(h.sends[5].ids, h.sends[0].ids);
});

test("a send that succeeds sets the wait back", async (t) => {
    const h = setup(t);
    await h.prompt("first");
    await h.pass(14_990);
    h.send = accepted;
    await h.pass(10);
    h.send = offline;
    await h.prompt("second");
    await h.pass(3_500);
    assert.deepEqual(h.tries().slice(4), [15, 15, 16, 18]);
});

test("a receipt that arrives during a wait sets the wait back", async (t) => {
    const h = setup(t);
    await h.prompt("first");
    await h.pass(3_500);
    // The server had taken the prompt, although its answer was lost.
    h.controller.reconcileOutboxAgainstEvent(A, { sessionId: A, seq: 1, eventType: "user.message", data: { content: "first", clientMessageIds: h.sends[0].ids } });
    assert.deepEqual(h.controller.getSessionOutbox(A), []);
    await h.pass(500);
    await h.prompt("second");
    await h.pass(3_500);
    assert.deepEqual(h.tries(), [0, 1, 3, 4, 5, 7]);
});

for (const [name, settleFirst] of [
    ["a receipt", (h) => h.controller.reconcileOutboxAgainstEvent(A, { sessionId: A, seq: 1, eventType: "user.message", data: { content: "first", clientMessageIds: h.sends[0].ids } })],
    ["a cancel", (h) => h.controller.cancelOutboxItem(A, h.controller.getSessionOutbox(A).find((i) => i.attempted).id)],
]) {
    test(`${name} that settles the waiting prompt sends the new one behind it at once`, async (t) => {
        const h = setup(t);
        await h.prompt("first");
        await h.pass(4_000);
        await h.prompt("second");
        await h.pass(500);
        assert.deepEqual(h.sends.map((s) => [s.at, s.text]), [0, 1, 3, 4].map((at) => [at, "first"]));
        await settleFirst(h);
        await h.pass(3_500);
        // The new prompt starts with a wait of its own.
        assert.deepEqual(h.sends.slice(4).map((s) => [s.at, s.text]), [4.51, 5.51, 7.51].map((at) => [at, "second"]));
    });
}

test("a receipt during a try that then fails sends the new prompt at once", async (t) => {
    const h = setup(t);
    await h.prompt("first");
    let fail;
    h.send = () => new Promise((_, reject) => { fail = () => reject(new TypeError("Failed to fetch")); });
    await h.pass(1_000);
    h.controller.queuePromptInOutbox(A, "second");
    h.controller.reconcileOutboxAgainstEvent(A, { sessionId: A, seq: 1, eventType: "user.message", data: { content: "first", clientMessageIds: h.sends[0].ids } });
    h.send = accepted;
    fail();
    await settle();
    await h.pass(20);
    assert.deepEqual(h.sends.map((s) => [s.at, s.text]), [[0, "first"], [1, "first"], [1.01, "second"]]);
});

test("two sessions do not share the wait", async (t) => {
    const h = setup(t);
    await h.prompt("for a");
    await h.pass(20_000);
    await h.prompt("for b", B);
    await h.pass(40_000);
    assert.deepEqual(h.tries(A), TRIES_IN_60_S);
    assert.deepEqual(h.tries(B), [20, 21, 23, 27, 35, 51]);
});

test("stop and a deleted session leave no timer and no listener", async (t) => {
    const browser = page(t);
    const h = setup(t);
    await h.controller.start();
    await h.prompt("for a");
    await h.prompt("for b", B);
    h.controller.handleSessionGone(B);
    assert.deepEqual([...h.controller._outboxDispatchTimers.keys()], [A]);
    // One try is under way when the controller stops, and fails after it.
    let fail;
    h.send = () => new Promise((_, reject) => { fail = () => reject(new TypeError("Failed to fetch")); });
    await h.pass(1_000);
    await h.controller.stop();
    fail();
    await h.pass(60_000);
    assert.deepEqual([h.tries(A), h.tries(B)], [[0, 1], [0]]);
    assert.equal(h.controller._outboxDispatchTimers.size, 0);
    assert.deepEqual([...browser.listeners.keys()], []);
});

test("stop ends a try that waits: nothing is sent later", async (t) => {
    const h = setup(t);
    await h.prompt("check the build");
    await h.pass(500);
    await h.controller.stop();
    assert.equal(h.controller._outboxDispatchTimers.size, 0);
    await h.pass(60_000);
    assert.deepEqual(h.tries(), [0]);
});

test("Master of Agents: two panes and the main chat share one wait, and a closed pane loses no try", async (t) => {
    const browser = page(t);
    const h = setup(t);
    await h.controller.start();
    const panes = [h.view(), h.view()];
    const unlink = panes.map((pane) => linkSessionOutbox(h.controller, pane, A));
    await h.prompt("from a pane", A, panes[0]);
    const poll = () => { for (const view of [h.controller, ...panes]) view.maybeFlushQueuedOutbox(A); };
    await h.pass(20_000, poll);
    assert.deepEqual(h.tries(), [0, 1, 3, 7, 15]);
    // What LivePanel does when a pane closes.
    await panes[0].stop();
    unlink[0]();
    await h.pass(20_000, poll);
    assert.deepEqual(h.tries(), TRIES_IN_60_S);
    h.send = accepted;
    await browser.fire("online");
    await h.pass(60_000, poll);
    assert.deepEqual(h.tries().slice(6), [40.01]);
    assert.equal(panes[1].getSessionOutbox(A)[0].phase, "queued");
});

test("Master of Agents: a hidden pane that reads the session late starts no second timer", async (t) => {
    const h = setup(t);
    const pane = h.view();
    const unlink = linkSessionOutbox(h.controller, pane, A);
    await h.prompt("from a pane", A, pane);
    await h.pass(500);
    unlink();
    pane.maybeFlushQueuedOutbox(A);
    await h.pass(59_500);
    assert.deepEqual(h.tries(), TRIES_IN_60_S);
    h.send = accepted;
    await h.pass(60_000);
    assert.deepEqual(h.tries().slice(6), [61]);
});

test("Master of Agents: an old receipt that a hidden pane reads late does not shorten the wait of a newer prompt", async (t) => {
    const h = setup(t);
    const pane = h.view();
    const unlink = linkSessionOutbox(h.controller, pane, A);
    await h.prompt("first", A, pane);
    await h.pass(500);
    unlink();
    const receipt = { sessionId: A, seq: 1, eventType: "user.message", data: { content: "first", clientMessageIds: h.sends[0].ids } };
    h.controller.reconcileOutboxAgainstEvent(A, receipt);
    await h.prompt("second");
    await h.pass(100);
    pane.reconcileOutboxAgainstEvent(A, receipt);
    await h.pass(3_400);
    assert.deepEqual(h.sends.map((s) => [s.at, s.text]), [[0, "first"], [0.5, "second"], [1.5, "second"], [3.5, "second"]]);
});

// The panes and the main chat share the list of sends under way (#619) and the timer (#645).
for (const [name, meanwhile, later = []] of [
    ["the main chat reads the session", (h) => h.controller.maybeFlushQueuedOutbox(A)],
    ["a second pane opens on the session", (h) => { linkSessionOutbox(h.controller, h.view(), A); h.controller.maybeFlushQueuedOutbox(A); }],
    ["the user sends another prompt in the main chat", (h) => h.prompt("second"), ["second"]],
    ["the user sends another prompt in the pane", (h, pane) => h.prompt("second", A, pane), ["second"]],
]) {
    for (const [end, fails] of [["ends well", false], ["fails", true]]) {
        test(`Master of Agents: while the slow first send of a pane is under way, ${name}: it goes out once, and the send ${end}`, async (t) => {
            const h = setup(t);
            await h.controller.start();
            const pane = h.view();
            linkSessionOutbox(h.controller, pane, A);
            let endSend;
            h.send = () => new Promise((resolve, reject) => { endSend = () => (fails ? reject(new TypeError("Failed to fetch")) : resolve({ queued: true })); });
            h.prompt("first", A, pane);
            await h.pass(1_000);
            assert.ok(endSend, "the first send is under way");
            meanwhile(h, pane);
            await h.pass(5_000);
            assert.deepEqual(h.sends.map((s) => s.text), ["first"], "nothing is sent while the first send is under way");
            h.send = accepted;
            endSend();
            await settle();
            await h.pass(60_000);
            assert.deepEqual(h.sends.map((s) => s.text), ["first", ...(fails ? ["first"] : []), ...later]);
            if (fails) assert.deepEqual([h.sends[1].at, h.sends[1].ids], [7, h.sends[0].ids], "the same envelope, 1 s after the failure");
            assert.ok(h.controller.getSessionOutbox(A).every((item) => item.phase === "queued"));
        });
    }
}

test("a session deleted during a try: the late failure starts no new timer", async (t) => {
    const h = setup(t);
    let fail;
    h.send = () => new Promise((_, reject) => { fail = () => reject(new TypeError("Failed to fetch")); });
    h.controller.queuePromptInOutbox(A, "check the build");
    h.controller.scheduleOutboxDispatch(A);
    await h.pass(20);
    h.controller.handleSessionGone(A);
    fail();
    await settle();
    assert.deepEqual([h.controller._outboxDispatchTimers.size, h.controller._outboxWaits.size], [0, 0]);
});

for (const [name, send] of [
    ["409 with retryable false", detached],
    ["409, the session is over", refuse("Session 11111110 is a terminal orchestration and cannot accept new messages.", { status: 409, code: "INTERNAL_ERROR" })],
    ["409, a retired version", refuse("Start a new session.", { status: 409, code: "ORCHESTRATION_VERSION_RETIRED" })],
    ["409, a Workflow session", refuse("It does not accept prompts.", { status: 409, code: "WORKFLOW_SESSION_NOT_CONVERSATIONAL" })],
    ["400, a missing image", refuse("Attachment 'a.png' is not an artifact of this session.", { status: 400, code: "INVALID_ATTACHMENT" })],
    ["413", refuse("Request body too large", { status: 413, code: "PAYLOAD_TOO_LARGE" })],
]) {
    test(`refused for good (${name}): one try, text and reason stay, the next prompt goes out, dismiss works`, async (t) => {
        const h = setup(t, { send });
        await h.prompt("refused");
        await h.pass(60_000);
        assert.deepEqual(h.tries(), [0]);
        const [item] = h.controller.getSessionOutbox(A);
        assert.deepEqual([item.phase, item.text], ["undelivered", "refused"]);
        const [block] = selectOutboxOverlayBlocks(h.controller.getState()).blocks;
        let reason;
        try { send(); } catch (error) { reason = error.message; }
        assert.deepEqual([block.phaseLabel, block.notice], ["Not delivered", reason]);

        h.send = accepted;
        await h.prompt("next");
        assert.deepEqual(h.sends.slice(1).map((s) => s.text), ["next"]);
        assert.equal(await h.controller.cancelOutboxItem(A, item.id), true);
        assert.deepEqual(h.controller.getSessionOutbox(A).map((i) => i.text), ["next"]);
    });
}

test("a prompt behind a refused one goes out at once", async (t) => {
    const h = setup(t);
    await h.prompt("first");
    await h.prompt("second");
    h.send = async (_id, text) => (text === "first" ? detached() : accepted());
    await h.pass(10_000);
    assert.deepEqual(h.sends.slice(2).map((s) => [s.at, s.text]), [[2, "first"], [2.01, "second"]]);
    assert.deepEqual(h.controller.getSessionOutbox(A).map((i) => [i.text, i.phase]).sort(), [["first", "undelivered"], ["second", "queued"]]);
});

test("a refused prompt is not sent again after a reload of the tab", async (t) => {
    const kept = new Map();
    const storage = {
        get length() { return kept.size; },
        key: (index) => [...kept.keys()][index] ?? null,
        getItem: (key) => kept.get(key) ?? null,
        setItem: (key, value) => { kept.set(key, value); },
        removeItem: (key) => { kept.delete(key); },
    };
    const h = setup(t, { send: detached, sentPrompts: createSentPromptStore({ storage: () => storage }) });
    await h.prompt("refused");
    await h.pass(5_000);
    await h.controller.stop();
    const reloaded = h.view();
    reloaded.restoreSentPrompts();
    reloaded.restoreSentPrompts(A);
    await h.pass(60_000);
    assert.deepEqual([h.tries(), reloaded.getSessionOutbox(A)], [[0], []]);
});

test("a steer that goes out as a message reports the server's reason, not a full queue", async (t) => {
    const h = setup(t, { send: detached });
    // Another view's dispatch sends the message, so this one sees no error.
    h.controller.dispatchPendingOutbox(A).catch(() => {});
    const result = await h.controller._sendFallbackMessage(A, "refused");
    assert.deepEqual([h.tries(), result.ok, result.error?.message], [[0], false, DETACHED]);
});
