import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "pilotswarm-sdk/api";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
    selectOutboxOverlayBlocks,
} from "../src/index.js";

const SID = "11111110-2222-3333-4444-555555555550";
const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };

function makeSentPromptStore() {
    const map = new Map();
    const writes = [];
    const removes = [];
    const keyOf = (owner, sessionId, id) => `${owner}\u0000${sessionId}\u0000${id}`;
    return {
        writes,
        removes,
        list(owner, sessionId) {
            const prefix = `${owner}\u0000${sessionId}\u0000`;
            return [...map.entries()]
                .filter(([k]) => k.startsWith(prefix))
                .map(([, v]) => ({ ...v, clientMessageIds: [...v.clientMessageIds] }))
                .sort((a, b) => a.createdAt - b.createdAt);
        },
        put(owner, sessionId, item) {
            writes.push({ owner, sessionId, id: item.id, phase: item.phase, attempted: item.attempted, text: item.text });
            map.set(keyOf(owner, sessionId, item.id), {
                id: item.id,
                text: item.text,
                createdAt: item.createdAt,
                phase: item.phase,
                attempted: item.attempted,
                clientMessageIds: [...item.clientMessageIds],
                attachments: item.attachments,
            });
        },
        remove(owner, sessionId, id) {
            removes.push({ owner, sessionId, id });
            map.delete(keyOf(owner, sessionId, id));
        },
    };
}

function makeHarness({ sendImpl, cancelImpl, principal = { provider: "entra", subject: "user-a" }, sentPrompts = makeSentPromptStore() } = {}) {
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal, authorization: { allowed: true, role: "user" } });
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: SID, title: "S1", status: "idle" }] });
    store.dispatch({ type: "sessions/selected", sessionId: SID });
    const sends = [];
    const cancels = [];
    const resumeHandlers = new Set();
    const transport = {
        sendMessage: async (sessionId, text, options) => {
            sends.push({ sessionId, text, options });
            if (sendImpl) return sendImpl(sessionId, text, options);
            return { queued: true };
        },
        cancelPendingMessage: async (sessionId, ids) => {
            cancels.push({ sessionId, ids });
            if (cancelImpl) return cancelImpl(sessionId, ids);
        },
        getSessionEvents: async () => [],
        getSessionEventsBefore: async () => [],
        subscribeSession: () => () => {},
        onAuthResumed: (fn) => {
            resumeHandlers.add(fn);
            return () => resumeHandlers.delete(fn);
        },
        stop: async () => { resumeHandlers.clear(); },
    };
    const controller = new PilotSwarmUiController({ store, transport, sentPrompts });
    const fireResume = () => {
        const fns = [...resumeHandlers];
        resumeHandlers.clear();
        for (const fn of fns) fn();
    };
    return { store, controller, sends, cancels, sentPrompts, fireResume };
}

test("holds pre-request sign-in failure with attempted: false, zero timers/writes while held, and sends once on resume", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let blocked = true;
    const { store, controller, sends, sentPrompts, fireResume } = makeHarness({
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED",
                    status: 401,
                    signInRequired: true,
                    requestSent: false,
                });
            }
            return { queued: true };
        },
    });

    controller.setPrompt("check the deploy");
    await controller.sendPrompt();
    await settle();

    const items = controller.getSessionOutbox(SID);
    assert.equal(items.length, 1);
    assert.equal(items[0].phase, "pending");
    assert.equal(items[0].attempted, false);
    assert.equal(items[0].waitingForSignIn, true);
    assert.equal(sends.length, 1);

    const overlay = selectOutboxOverlayBlocks(store.getState());
    assert.match(overlay.header[0].text, /waiting for sign-in/i);
    assert.equal(overlay.blocks[0].phaseLabel, "waiting for sign-in");

    const writesAfterHold = sentPrompts.writes.length;
    const storedAfterHold = sentPrompts.list("entra\u0001user-a", SID);
    assert.equal(storedAfterHold.length, 1);
    assert.equal(storedAfterHold[0].attempted, false);

    // Wait 12 seconds (>6s old drop timer and >>10ms retry timer): zero sends, zero storage writes.
    for (let i = 0; i < 12; i += 1) {
        t.mock.timers.tick(1000);
        await settle();
    }
    assert.equal(sends.length, 1);
    assert.equal(sentPrompts.writes.length, writesAfterHold);
    assert.equal(controller.getSessionOutbox(SID).length, 1);

    // Sign in returns: sends once without another submit.
    blocked = false;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(sends.length, 2);
    assert.equal(sends[1].text, "check the deploy");
    assert.equal(controller.getSessionOutbox(SID)[0].phase, "queued");
    await controller.stop();
});

test("lost answer then failed renewal then new prompt: keeps attempted: true, never merges, both run once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let mode = "network";
    const { controller, sends, sentPrompts, fireResume } = makeHarness({
        sendImpl: async () => {
            if (mode === "network") {
                mode = "signin";
                throw new Error("connection dropped");
            }
            if (mode === "signin") {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED",
                    status: 401,
                    signInRequired: true,
                    requestSent: false,
                });
            }
            return { queued: true };
        },
    });

    controller.setPrompt("prompt A");
    await controller.sendPrompt();
    await settle();
    // 10 ms retry hits failed renewal and holds A with attempted: true.
    t.mock.timers.tick(15);
    await settle();

    let items = controller.getSessionOutbox(SID);
    assert.equal(items.length, 1);
    assert.equal(items[0].text, "prompt A");
    assert.equal(items[0].attempted, true);
    assert.equal(items[0].waitingForSignIn, true);
    const sendsBeforeB = sends.length;

    // User sends prompt B while bar shows: B is held immediately without merging or sending.
    controller.setPrompt("prompt B");
    await controller.sendPrompt();
    await settle();

    items = controller.getSessionOutbox(SID);
    assert.equal(items.length, 2);
    assert.equal(items[0].text, "prompt A");
    assert.equal(items[0].attempted, true);
    assert.equal(items[1].text, "prompt B");
    assert.equal(items[1].attempted, false);
    assert.equal(items[1].waitingForSignIn, true);
    assert.equal(sends.length, sendsBeforeB, "no send attempt for B while held");

    const writesWhileHeld = sentPrompts.writes.length;
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(sends.length, sendsBeforeB);
    assert.equal(sentPrompts.writes.length, writesWhileHeld);

    // Sign-in returns: A sends alone first, then B sends alone.
    mode = "ok";
    const sendsBeforeResume = sends.length;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    t.mock.timers.tick(20);
    await settle();

    const resumedSends = sends.slice(sendsBeforeResume);
    assert.deepEqual(resumedSends.map((s) => s.text), ["prompt A", "prompt B"]);
    assert.deepEqual(controller.getSessionOutbox(SID).map((item) => item.phase), ["queued", "queued"]);
    await controller.stop();
});

test("post-request signInRequired (requestSent: true) keeps attempted: true", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { controller } = makeHarness({
        sendImpl: async () => {
            throw new ApiError("could not renew sign-in", {
                code: "UNAUTHORIZED",
                status: 401,
                signInRequired: true,
                requestSent: true,
            });
        },
    });
    controller.setPrompt("after 401");
    await controller.sendPrompt();
    await settle();
    const [item] = controller.getSessionOutbox(SID);
    assert.equal(item.phase, "pending");
    assert.equal(item.attempted, true);
    assert.equal(item.waitingForSignIn, true);
    await controller.stop();
});

test("user can edit and cancel a held prompt while waiting for sign-in", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let blocked = true;
    const { controller, sends, cancels, fireResume } = makeHarness({
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED",
                    status: 401,
                    signInRequired: true,
                    requestSent: false,
                });
            }
            return { queued: true };
        },
    });

    controller.setPrompt("first draft");
    await controller.sendPrompt();
    controller.setPrompt("drop me");
    await controller.sendPrompt();
    await settle();
    assert.equal(controller.getEditableOutboxItems(SID).length, 2);

    const [first, second] = controller.getSessionOutbox(SID);
    assert.equal(controller.enterPendingPromptEdit(SID, first.id), true);
    controller.setPrompt("edited draft");
    await controller.sendPrompt();
    await settle();
    assert.equal(controller.getSessionOutbox(SID).find((i) => i.id === first.id)?.text, "edited draft");
    assert.equal(controller.getState().ui.promptEdit, null);
    assert.equal(sends.length, 1, "committing an edit on a held item must not try to send");

    assert.equal(await controller.cancelOutboxItem(SID, second.id), true);
    assert.equal(cancels.length, 0, "cancelling an unattempted held item sends no server tombstone");
    assert.equal(controller.getSessionOutbox(SID).length, 1);

    blocked = false;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(sends.length, 2);
    assert.equal(sends[1].text, "edited draft");
    await controller.stop();
});

test("non-recoverable 401 and 403 stay terminal rejected and drop after 6 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const err of [
        new ApiError("Unauthorized", { code: "UNAUTHORIZED", status: 401 }),
        new ApiError("Forbidden", { code: "FORBIDDEN", status: 403 }),
    ]) {
        const { controller } = makeHarness({ sendImpl: async () => { throw err; } });
        controller.setPrompt("refused");
        await controller.sendPrompt();
        await settle();
        assert.equal(controller.getSessionOutbox(SID)[0]?.phase, "rejected");
        t.mock.timers.tick(6100);
        await settle();
        assert.equal(controller.getSessionOutbox(SID).length, 0);
        await controller.stop();
    }
});

test("restoreSentPrompts after phone redirect auto-sends attempted: false, holds attempted: true as unconfirmed, and ignores another user", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sharedStore = makeSentPromptStore();
    sharedStore.put("entra\u0001user-a", SID, {
        id: "msg:unsent",
        text: "never sent",
        createdAt: 1000,
        phase: "pending",
        attempted: false,
        clientMessageIds: ["msg:unsent"],
    });
    sharedStore.put("entra\u0001user-a", SID, {
        id: "msg:tried",
        text: "maybe sent",
        createdAt: 2000,
        phase: "pending",
        attempted: true,
        clientMessageIds: ["msg:tried"],
    });

    // Different user signs in after reload: sends nothing, restores nothing.
    const userB = makeHarness({ principal: { provider: "entra", subject: "user-b" }, sentPrompts: sharedStore });
    userB.controller.restoreSentPrompts(SID);
    t.mock.timers.tick(50);
    await settle();
    assert.equal(userB.controller.getSessionOutbox(SID).length, 0);
    assert.equal(userB.sends.length, 0);
    await userB.controller.stop();

    // Original user signs in after reload: unsent sends once; tried stays unconfirmed.
    const userA = makeHarness({ principal: { provider: "entra", subject: "user-a" }, sentPrompts: sharedStore });
    userA.controller.restoreSentPrompts(SID);
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(userA.sends.map((s) => s.text), ["never sent"]);
    const outbox = userA.controller.getSessionOutbox(SID);
    assert.equal(outbox.find((i) => i.id === "msg:unsent")?.phase, "queued");
    assert.equal(outbox.find((i) => i.id === "msg:tried")?.unconfirmed, true);
    assert.equal(outbox.find((i) => i.id === "msg:tried")?.phase, "pending");
    await userA.controller.stop();
});
