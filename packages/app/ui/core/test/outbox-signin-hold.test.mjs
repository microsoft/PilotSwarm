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
import { linkSessionOutbox } from "../../../web/src/moa/session-outbox-link.js";

const SID_A = "11111110-2222-3333-4444-555555555550";
const SID_B = "11111111-2222-3333-4444-555555555551";
const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };

function makeSentPromptStore() {
    const map = new Map();
    const writes = [];
    const removes = [];
    const keyOf = (owner, sessionId, id) => `${owner}\u0000${sessionId}\u0000${id}`;
    return {
        writes,
        removes,
        listSessions(owner) {
            const prefix = `${owner}\u0000`;
            return [...new Set([...map.keys()]
                .filter((k) => k.startsWith(prefix))
                .map((k) => k.slice(prefix.length).split("\u0000")[0])
                .filter(Boolean))];
        },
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

function makeHarness({
    sendImpl,
    cancelImpl,
    principal = { provider: "entra", subject: "user-a" },
    sentPrompts = makeSentPromptStore(),
    reconnects = new Set(),
    sessionId = SID_A,
} = {}) {
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "auth/context", principal, authorization: { allowed: true, role: "user" } });
    store.dispatch({
        type: "sessions/loaded",
        sessions: [
            { sessionId: SID_A, title: "S1", status: "idle" },
            { sessionId: SID_B, title: "S2", status: "idle" },
        ],
    });
    store.dispatch({ type: "sessions/selected", sessionId });
    const sends = [];
    const cancels = [];
    const receiptReads = [];
    const onUnauthorized = (resume) => {
        if (typeof resume === "function") reconnects.add(resume);
    };
    const transport = {
        api: { onUnauthorized },
        sendMessage: async (sid, text, options) => {
            sends.push({ sessionId: sid, text, clientMessageIds: [...(options?.clientMessageIds || [])] });
            if (sendImpl) return sendImpl(sid, text, options);
            return { queued: true };
        },
        cancelPendingMessage: async (sid, ids) => {
            cancels.push({ sessionId: sid, ids });
            if (cancelImpl) return cancelImpl(sid, ids);
        },
        getSessionEvents: async () => [],
        getSessionEventsBefore: async (sid) => { receiptReads.push(sid); return []; },
        subscribeSession: () => () => {},
        stop: async () => {},
    };
    const controller = new PilotSwarmUiController({ store, transport, sentPrompts });
    const fireResume = () => {
        const fns = [...reconnects];
        reconnects.clear();
        for (const fn of fns) fn();
    };
    return { store, controller, sends, cancels, receiptReads, sentPrompts, reconnects, fireResume };
}

test("holds pre-request sign-in failure with attempted: false, zero timers/writes while held, and sends once via onUnauthorized resume", async (t) => {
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

    const items = controller.getSessionOutbox(SID_A);
    assert.equal(items.length, 1);
    assert.equal(items[0].phase, "pending");
    assert.equal(items[0].attempted, false);
    assert.equal(items[0].authHold, true);
    assert.equal(sends.length, 1);

    const overlay = selectOutboxOverlayBlocks(store.getState());
    assert.match(overlay.header[0].text, /waiting for sign-in/i);
    assert.equal(overlay.blocks[0].phaseLabel, "waiting for sign-in");

    const writesAfterHold = sentPrompts.writes.length;
    assert.equal(sentPrompts.list("entra\u0001user-a", SID_A)[0].attempted, false);

    // 12 seconds pass: zero further sends, zero storage writes.
    for (let i = 0; i < 12; i += 1) {
        t.mock.timers.tick(1000);
        await settle();
    }
    assert.equal(sends.length, 1);
    assert.equal(sentPrompts.writes.length, writesAfterHold);
    assert.equal(controller.getSessionOutbox(SID_A).length, 1);

    blocked = false;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(sends.length, 2);
    assert.equal(sends[1].text, "check the deploy");
    assert.equal(controller.getSessionOutbox(SID_A)[0].phase, "queued");
    await controller.stop();
});

test("lost response then failed renewal then new prompt: reuses original IDs, never merges, and server runs each prompt once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const acceptedIds = new Set();
    const acceptedPrompts = [];
    let mode = "lost_response";

    const { controller, sends, sentPrompts, fireResume } = makeHarness({
        sendImpl: async (_sid, text, options) => {
            const ids = options.clientMessageIds || [];
            if (mode === "signin") {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED",
                    status: 401,
                    signInRequired: true,
                    requestSent: false,
                });
            }
            // Server records acceptance by exact clientMessageIds (deduplicating retries).
            const isDup = ids.some((id) => acceptedIds.has(id));
            if (!isDup) {
                for (const id of ids) acceptedIds.add(id);
                acceptedPrompts.push({ text, ids: [...ids] });
            }
            if (mode === "lost_response") {
                mode = "signin";
                throw new Error("connection dropped after server accepted");
            }
            return { queued: true };
        },
    });

    controller.setPrompt("prompt A");
    await controller.sendPrompt();
    await settle();
    const originalAIds = sends[0].clientMessageIds;
    assert.equal(acceptedPrompts.length, 1, "server already accepted prompt A before response dropped");

    // Next try hits failed renewal and holds A with attempted: true.
    // After a lost connection it comes after 1 second (#645).
    t.mock.timers.tick(1_000);
    await settle();

    let items = controller.getSessionOutbox(SID_A);
    assert.equal(items.length, 1);
    assert.equal(items[0].attempted, true);
    assert.equal(items[0].authHold, true);
    const sendsBeforeB = sends.length;

    // User sends prompt B while bar shows: B stays separate, zero sends.
    controller.setPrompt("prompt B");
    await controller.sendPrompt();
    await settle();
    items = controller.getSessionOutbox(SID_A);
    assert.equal(items.length, 2);
    assert.equal(items[0].attempted, true);
    assert.equal(items[1].attempted, false);
    assert.equal(items[1].authHold, true);
    assert.equal(sends.length, sendsBeforeB);

    const writesWhileHeld = sentPrompts.writes.length;
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(sends.length, sendsBeforeB);
    assert.equal(sentPrompts.writes.length, writesWhileHeld);

    // Sign-in returns: A retries with its EXACT original IDs (deduplicated by server); B sends with distinct IDs.
    mode = "ok";
    const sendsBeforeResume = sends.length;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    t.mock.timers.tick(20);
    await settle();

    const resumed = sends.slice(sendsBeforeResume);
    assert.equal(resumed.length, 2);
    assert.equal(resumed[0].text, "prompt A");
    assert.deepEqual(resumed[0].clientMessageIds, originalAIds, "A must reuse its exact original clientMessageIds");
    assert.equal(resumed[1].text, "prompt B");
    assert.ok(resumed[1].clientMessageIds.every((id) => !originalAIds.includes(id)), "B must have distinct clientMessageIds");
    assert.deepEqual(acceptedPrompts.map((p) => p.text), ["prompt A", "prompt B"], "each prompt must be accepted once");
    await controller.stop();
});

test("linked main and pane controllers: zero sendMessage/storage retries while held, shared in-flight guard stops duplicate dispatch, and unlink hands resume to main", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reconnects = new Set();
    const sentPrompts = makeSentPromptStore();
    let blocked = true;
    let releaseDelayedA = null;
    let delayNextMainSend = false;

    const main = makeHarness({
        reconnects,
        sentPrompts,
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
                });
            }
            if (delayNextMainSend) {
                delayNextMainSend = false;
                await new Promise((resolve) => { releaseDelayedA = resolve; });
            }
            return { queued: true };
        },
    });
    const panel = makeHarness({
        reconnects,
        sentPrompts: null,
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
                });
            }
            return { queued: true };
        },
    });
    const unlink = linkSessionOutbox(main.controller, panel.controller, SID_A);

    // Main raises hold on prompt M, then pane holds prompt A on the same linked session.
    main.controller.setPrompt("from main");
    await main.controller.sendPrompt();
    await settle();
    panel.controller.setPrompt("from pane");
    await panel.controller.sendPrompt();
    await settle();

    // Snapshot BOTH controllers' sendMessage counts and stored outbox writes after initial hold.
    const mainSendsHeld = main.sends.length;
    const panelSendsHeld = panel.sends.length;
    const writesHeld = sentPrompts.writes.length;
    for (let i = 0; i < 12; i += 1) {
        t.mock.timers.tick(1000);
        await settle();
    }
    assert.equal(main.sends.length, mainSendsHeld, "main must not retry sendMessage while held");
    assert.equal(panel.sends.length, panelSendsHeld, "pane must not retry sendMessage while held");
    assert.equal(sentPrompts.writes.length, writesHeld, "stored outbox must not be rewritten while held");

    // Delayed POST race: main resumes the held envelope with a slow POST; pane submits B while it is in flight.
    blocked = false;
    delayNextMainSend = true;
    const mainBeforeResume = main.sends.length;
    const panelBeforeResume = panel.sends.length;
    main.fireResume();
    t.mock.timers.tick(15);
    await settle();
    assert.equal(main.sends.length - mainBeforeResume, 1, "main started the resumed envelope");
    assert.ok(releaseDelayedA, "main POST is in flight");

    panel.controller.setPrompt("new from pane while in flight");
    const paneSendPromise = panel.controller.sendPrompt();
    await settle();
    assert.equal(panel.sends.length - panelBeforeResume, 0, "pane must wait on shared in-flight guard and never resend the in-flight envelope");

    releaseDelayedA();
    await paneSendPromise;
    t.mock.timers.tick(20);
    await settle();
    const combinedResumed = [
        ...main.sends.slice(mainBeforeResume),
        ...panel.sends.slice(panelBeforeResume),
    ];
    assert.equal(combinedResumed.length, 2, "resumed envelope and new prompt B must each be sent exactly once across both controllers");
    assert.equal(combinedResumed[0].text, "from main\n\nfrom pane");
    assert.equal(combinedResumed[1].text, "new from pane while in flight");

    // Unlink handoff: pane holds prompt C, then closes/unlinks before sign-in -> main still resumes C once.
    blocked = true;
    panel.controller.setPrompt("after unlink");
    await panel.controller.sendPrompt();
    await settle();
    unlink();
    assert.equal(panel.controller.getSessionOutbox(SID_A).length, 0, "unlinked panel clears local mirrored copy");
    blocked = false;
    const mainBeforeUnlinkResume = main.sends.length;
    const panelBeforeUnlinkResume = panel.sends.length;
    main.fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(panel.sends.length, panelBeforeUnlinkResume, "unlinked panel must not send");
    assert.equal(main.sends.length - mainBeforeUnlinkResume, 1, "main resumes held prompt after panel unlinks");
    assert.equal(main.sends.at(-1).text, "after unlink");

    await panel.controller.stop();
    await main.controller.stop();
});

test("text-only live user.message from another client cannot delete a never-sent auth hold", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let blocked = true;
    const { controller, sends, sentPrompts, fireResume } = makeHarness({
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
                });
            }
            return { queued: true };
        },
    });

    controller.setPrompt("yes");
    await controller.sendPrompt();
    await settle();
    assert.equal(controller.getSessionOutbox(SID_A).length, 1);

    // Another client sends "yes" without clientMessageIds over the still-open socket.
    controller.reconcileOutboxAgainstEvent(SID_A, {
        seq: 10,
        sessionId: SID_A,
        eventType: "user.message",
        createdAt: new Date().toISOString(),
        data: { content: "yes" },
    });
    assert.equal(controller.getSessionOutbox(SID_A).length, 1, "never-sent hold must survive same-text event without IDs");
    assert.equal(sentPrompts.list("entra\u0001user-a", SID_A).length, 1);

    blocked = false;
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(sends.length, 2);
    assert.equal(sends[1].text, "yes");
    await controller.stop();
});

test("unattempted hold is editable and cancellable; attempted hold is explicitly read-only and cancellable without losing input", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let mode = "post_request_signin";
    const { controller, sends, cancels, fireResume } = makeHarness({
        sendImpl: async () => {
            if (mode === "post_request_signin") {
                mode = "pre_request_signin";
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: true,
                });
            }
            if (mode === "pre_request_signin") {
                throw new ApiError("could not renew sign-in", {
                    code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
                });
            }
            return { queued: true };
        },
    });

    // Prompt 1: post-request 401 -> attempted: true, authHold: true.
    controller.setPrompt("tried prompt");
    await controller.sendPrompt();
    // Prompt 2 & 3: queued while held -> attempted: false, authHold: true.
    controller.setPrompt("fresh draft");
    await controller.sendPrompt();
    controller.setPrompt("drop me");
    await controller.sendPrompt();
    await settle();

    const [tried, fresh, dropMe] = controller.getSessionOutbox(SID_A);
    assert.equal(tried.attempted, true);
    assert.equal(fresh.attempted, false);
    assert.equal(controller.getEditableOutboxItems(SID_A).length, 2);

    // Selecting the attempted hold marks promptEdit readOnly and refuses silent replacement.
    assert.equal(controller.enterPendingPromptEdit(SID_A, tried.id), true);
    assert.equal(controller.getState().ui.promptEdit?.readOnly, true);
    controller.setPrompt("replacement that must not be silently swallowed");
    assert.equal(controller.getState().ui.prompt, "tried prompt");
    assert.equal(controller.getSessionOutbox(SID_A)[0].text, "tried prompt");
    controller.exitPendingPromptEdit({ restoreDraft: true });

    // Selecting the fresh hold edits in place and Enter preserves the edit without sending.
    assert.equal(controller.enterPendingPromptEdit(SID_A, fresh.id), true);
    assert.equal(controller.getState().ui.promptEdit?.readOnly, false);
    controller.setPrompt("fresh edited");
    await controller.sendPrompt();
    await settle();
    assert.equal(controller.getSessionOutbox(SID_A).find((i) => i.id === fresh.id)?.text, "fresh edited");
    assert.equal(controller.getState().ui.promptEdit, null);
    assert.equal(sends.length, 1);

    // Cancelling an unattempted hold sends no server tombstone.
    assert.equal(await controller.cancelOutboxItem(SID_A, dropMe.id), true);
    assert.equal(cancels.length, 0);

    // Resume sends tried prompt first, then fresh edited prompt.
    mode = "ok";
    fireResume();
    t.mock.timers.tick(20);
    await settle();
    t.mock.timers.tick(20);
    await settle();
    assert.deepEqual(sends.slice(1).map((s) => s.text), ["tried prompt", "fresh edited"]);
    await controller.stop();
});

test("recoverable sign-in 401 holds past 6 s while non-recoverable 401 and 403 stay terminal rejected", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const recoverable = makeHarness({
        sendImpl: async () => {
            throw new ApiError("could not renew sign-in", {
                code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
            });
        },
    });
    recoverable.controller.setPrompt("hold me");
    await recoverable.controller.sendPrompt();
    t.mock.timers.tick(6500);
    await settle();
    assert.equal(recoverable.controller.getSessionOutbox(SID_A)[0]?.phase, "pending");
    assert.equal(recoverable.controller.getSessionOutbox(SID_A)[0]?.authHold, true);
    await recoverable.controller.stop();

    for (const err of [
        new ApiError("Unauthorized", { code: "UNAUTHORIZED", status: 401 }),
        new ApiError("Forbidden", { code: "FORBIDDEN", status: 403 }),
    ]) {
        const terminal = makeHarness({ sendImpl: async () => { throw err; } });
        terminal.controller.setPrompt("refused");
        await terminal.controller.sendPrompt();
        await settle();
        assert.equal(terminal.controller.getSessionOutbox(SID_A)[0]?.phase, "rejected");
        t.mock.timers.tick(6100);
        await settle();
        assert.equal(terminal.controller.getSessionOutbox(SID_A).length, 0);
        await terminal.controller.stop();
    }
});

test("full reload onto session A restores held prompts for session B produced by real failed sends (attempted: false sends once, attempted: true stays unconfirmed, other user sends nothing)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sharedStore = makeSentPromptStore();

    // First page: user-a sends on session B and produces both attempted: true and attempted: false holds via real failed sends.
    let mode = "network";
    const beforeReload = makeHarness({
        sessionId: SID_B,
        sentPrompts: sharedStore,
        sendImpl: async () => {
            if (mode === "network") {
                mode = "signin";
                throw new Error("dropped");
            }
            throw new ApiError("could not renew sign-in", {
                code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false,
            });
        },
    });
    beforeReload.controller.setPrompt("maybe sent on B");
    await beforeReload.controller.sendPrompt();
    t.mock.timers.tick(15);
    await settle();
    beforeReload.controller.setPrompt("never sent on B");
    await beforeReload.controller.sendPrompt();
    await settle();
    await beforeReload.controller.stop();

    // Reload as a different user onto session A: sends nothing.
    const otherUser = makeHarness({
        sessionId: SID_A,
        principal: { provider: "entra", subject: "user-b" },
        sentPrompts: sharedStore,
    });
    otherUser.controller.restoreSentPrompts();
    t.mock.timers.tick(50);
    await settle();
    assert.equal(otherUser.sends.length, 0);
    assert.equal(otherUser.controller.getSessionOutbox(SID_B).length, 0);
    await otherUser.controller.stop();

    // Reload as original user onto session A (NEVER opening session B): B's never-sent prompt auto-sends once; B's attempted prompt stays unconfirmed.
    const afterReload = makeHarness({
        sessionId: SID_A,
        principal: { provider: "entra", subject: "user-a" },
        sentPrompts: sharedStore,
    });
    afterReload.controller.restoreSentPrompts();
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(afterReload.sends.map((s) => [s.sessionId, s.text]), [[SID_B, "never sent on B"]]);
    // Unopened attempted row stays in storage (not eagerly restored or rechecked on A).
    assert.equal(afterReload.controller.getSessionOutbox(SID_B).find((i) => i.text === "maybe sent on B"), undefined);
    // Opening session B later restores the attempted row as unconfirmed without resending.
    afterReload.controller.restoreSentPrompts(SID_B);
    const outboxB = afterReload.controller.getSessionOutbox(SID_B);
    assert.equal(outboxB.find((i) => i.text === "never sent on B")?.phase, "queued");
    assert.equal(outboxB.find((i) => i.text === "maybe sent on B")?.unconfirmed, true);
    assert.equal(outboxB.find((i) => i.text === "maybe sent on B")?.phase, "pending");
    assert.equal(afterReload.sends.length, 1);
    await afterReload.controller.stop();

    // Unopened queued/attempted rows on B trigger ZERO eager getSessionEventsBefore reads when landing on A.
    const quietReload = makeHarness({
        sessionId: SID_A,
        principal: { provider: "entra", subject: "user-a" },
        sentPrompts: sharedStore,
    });
    quietReload.controller.restoreSentPrompts();
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(quietReload.receiptReads.length, 0, "inactive queued/attempted rows must not trigger eager receipt reads");
    await quietReload.controller.stop();
});

test("same-text live user.message without IDs cannot delete unattempted B during resume while A is in flight", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let mode = "lost";
    let releaseA = null;
    const { controller, sends, sentPrompts, fireResume } = makeHarness({
        sendImpl: async (_sid, text) => {
            if (mode === "lost") { mode = "signin"; throw new Error("dropped"); }
            if (mode === "signin") {
                throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            }
            if (text === "prompt A" && mode === "delayA") {
                mode = "ok";
                await new Promise((r) => { releaseA = r; });
            }
            return { queued: true };
        },
    });
    controller.setPrompt("prompt A");
    await controller.sendPrompt();
    t.mock.timers.tick(15);
    await settle();
    controller.setPrompt("yes");
    await controller.sendPrompt();
    await settle();

    // Resume: authHold clears on BOTH A and B; A starts with delayed POST while B is still unattempted.
    mode = "delayA";
    const beforeResume = sends.length;
    fireResume();
    t.mock.timers.tick(15);
    await settle();
    assert.ok(releaseA, "A is in flight");

    // Same-text live event without clientMessageIds arrives while A is in flight and authHold is already false!
    controller.reconcileOutboxAgainstEvent(SID_A, {
        seq: 20, sessionId: SID_A, eventType: "user.message", createdAt: new Date().toISOString(),
        data: { content: "yes" },
    });
    assert.ok(controller.getSessionOutbox(SID_A).some((i) => i.text === "yes"), "unattempted B must survive text-only receipt during resume");
    assert.ok(sentPrompts.list("entrauser-a", SID_A).some((i) => i.text === "yes"));

    releaseA();
    await settle();
    t.mock.timers.tick(20);
    await settle();
    assert.deepEqual(sends.slice(beforeResume).map((s) => s.text), ["prompt A", "yes"]);
    await controller.stop();
});

test("suspending/unlinking a pane AFTER resume clears authHold but BEFORE its 10 ms timer fires transfers dispatch to main", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reconnects = new Set();
    const sentPrompts = makeSentPromptStore();
    let blocked = true;
    const main = makeHarness({ sessionId: SID_A, reconnects, sentPrompts });
    const panel = makeHarness({
        sessionId: SID_B,
        reconnects,
        sentPrompts: null,
        sendImpl: async () => {
            if (blocked) {
                throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            }
            return { queued: true };
        },
    });
    const unlink = linkSessionOutbox(main.controller, panel.controller, SID_B);

    panel.controller.setPrompt("pane B prompt");
    await panel.controller.sendPrompt();
    await settle();

    // Sign in returns: panel clears authHold and arms its 10 ms timer.
    blocked = false;
    panel.fireResume();
    // Simulate LivePanel.suspend BEFORE the 10 ms timer fires: clear panel timers and unlink!
    for (const timer of panel.controller._outboxDispatchTimers?.values() || []) clearTimeout(timer);
    panel.controller._outboxDispatchTimers?.clear();
    unlink();

    t.mock.timers.tick(20);
    await settle();
    assert.deepEqual(main.sends.map((s) => [s.sessionId, s.text]), [[SID_B, "pane B prompt"]], "main must dispatch runnable pending prompt after pane suspends");
    assert.equal(panel.sends.length, 1, "suspended pane must not send after unlink");
    await panel.controller.stop();
    await main.controller.stop();
});

test("two linked panes: selecting a fresh hold in pane 2 exits edit mode cleanly when pane 1 resumes and claims it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reconnects = new Set();
    const sentPrompts = makeSentPromptStore();
    let blocked = true;
    const main = makeHarness({ reconnects, sentPrompts });
    const pane1 = makeHarness({
        reconnects, sentPrompts: null,
        sendImpl: async () => {
            if (blocked) throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            return { queued: true };
        },
    });
    const pane2 = makeHarness({ reconnects, sentPrompts: null });
    linkSessionOutbox(main.controller, pane1.controller, SID_A);
    linkSessionOutbox(main.controller, pane2.controller, SID_A);

    pane1.controller.setPrompt("shared hold");
    await pane1.controller.sendPrompt();
    await settle();

    // Pane 2 has an existing draft and selects the fresh hold for editing.
    pane2.controller.setPrompt("my draft");
    const [held] = pane2.controller.getSessionOutbox(SID_A);
    assert.equal(pane2.controller.enterPendingPromptEdit(SID_A, held.id), true);
    assert.equal(pane2.controller.getState().ui.promptEdit?.itemId, held.id);

    // Sign in returns and pane 1 claims and dispatches the row.
    blocked = false;
    pane1.fireResume();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(pane2.controller.getState().ui.promptEdit, null, "pane 2 must exit edit mode once another view claims the row");
    assert.equal(pane2.controller.getState().ui.prompt, "my draft", "pane 2 restores its prior draft instead of swallowing later input");
    await pane2.controller.stop();
    await pane1.controller.stop();
    await main.controller.stop();
});

test("restored never-sent prompt for a deleted session (404 NOT_FOUND) stops immediately without 10 ms retries", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sharedStore = makeSentPromptStore();
    const before = makeHarness({
        sessionId: SID_B,
        sentPrompts: sharedStore,
        sendImpl: async () => {
            throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
        },
    });
    before.controller.setPrompt("to deleted chat");
    await before.controller.sendPrompt();
    await settle();
    await before.controller.stop();

    const after = makeHarness({
        sessionId: SID_A,
        sentPrompts: sharedStore,
        sendImpl: async () => {
            throw new ApiError("Session not found", { code: "NOT_FOUND", status: 404 });
        },
    });
    after.controller.restoreSentPrompts();
    t.mock.timers.tick(20);
    await settle();
    assert.equal(after.sends.length, 1);
    assert.equal(after.controller.getSessionOutbox(SID_B)[0]?.phase, "rejected");

    // Advance 10 seconds: zero retries, rejected item drops after 6 s, storage cleared.
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(after.sends.length, 1, "404 NOT_FOUND must not retry every 10 ms");
    assert.equal(after.controller.getSessionOutbox(SID_B).length, 0);
    assert.equal(sharedStore.list("entrauser-a", SID_B).length, 0);
    await after.controller.stop();
});


test("real pane close sequence (stop, suspend awaiting flush values, unlink) while chat A POST stays unresolved hands off B before sign-in and never re-raises the bar", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reconnects = new Set();
    const sentPrompts = makeSentPromptStore();
    let needsSignIn = false;
    let barShownCount = 0;
    let blocked = false;
    let releaseA = null;

    // Faithfully mirror usePortalAuth.handleUnauthorized(resume) bar state.
    const handleUnauthorized = (resume) => {
        if (typeof resume === "function") reconnects.add(resume);
        if (!needsSignIn) {
            needsSignIn = true;
            barShownCount += 1;
        }
    };
    const signInOnce = () => {
        needsSignIn = false;
        const fns = [...reconnects];
        reconnects.clear();
        for (const fn of fns) fn();
    };

    const main = makeHarness({
        sessionId: SID_A,
        reconnects,
        sentPrompts,
        sendImpl: async (sid) => {
            if (sid === SID_A) {
                await new Promise((resolve) => { releaseA = resolve; });
                return { queued: true };
            }
            if (blocked) {
                handleUnauthorized();
                throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            }
            return { queued: true };
        },
    });
    main.controller.transport.api.onUnauthorized = handleUnauthorized;

    const panelB = makeHarness({
        sessionId: SID_B,
        reconnects,
        sentPrompts: null,
        sendImpl: async () => {
            if (blocked) {
                handleUnauthorized();
                throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            }
            return { queued: true };
        },
    });
    panelB.controller.transport.api.onUnauthorized = handleUnauthorized;
    const unlinkB = linkSessionOutbox(main.controller, panelB.controller, SID_B);

    // 1. Chat A starts a slow POST that stays unanswered.
    main.controller.setPrompt("slow send on A");
    const sendA = main.controller.sendPrompt();
    await settle();
    assert.ok(releaseA, "chat A POST is in flight and unresolved");

    // 2. Sign-in expires; ONLY pane B holds a prompt.
    blocked = true;
    panelB.controller.setPrompt("held on pane B");
    await panelB.controller.sendPrompt();
    await settle();
    assert.equal(needsSignIn, true);
    assert.equal(barShownCount, 1);

    // 3. Exact LivePanel unmount/close sequence (MoaWorkspace.jsx:235 + 295-306):
    //    child.stop() runs, then suspend clears timers, awaits child.outboxFlushPromises.values(), then calls unlink().
    const stopPromise = panelB.controller.stop();
    const suspendPromise = (async () => {
        for (const timer of panelB.controller._outboxDispatchTimers?.values() || []) clearTimeout(timer);
        panelB.controller._outboxDispatchTimers?.clear();
        await Promise.allSettled([...(panelB.controller.outboxFlushPromises?.values() || [])]);
        unlinkB();
    })();
    await Promise.all([stopPromise, suspendPromise]);

    // 4. User signs in ONCE while chat A is STILL unresolved.
    blocked = false;
    signInOnce();
    t.mock.timers.tick(20);
    await settle();

    // B must be sent once by main while A is still open; sign-in bar must stay gone.
    assert.deepEqual(
        main.sends.filter((s) => s.sessionId === SID_B).map((s) => s.text),
        ["held on pane B"],
        "pane B prompt must send once while chat A is still unresolved",
    );
    assert.equal(needsSignIn, false, "sign-in bar must not come back");
    assert.equal(barShownCount, 1, "sign-in bar was only shown once");

    // 5. Chat A eventually resolves; still no second sign-in bar or duplicate send.
    releaseA();
    await sendA;
    t.mock.timers.tick(20);
    await settle();
    assert.equal(needsSignIn, false);
    assert.equal(barShownCount, 1);
    assert.equal(main.sends.filter((s) => s.sessionId === SID_B).length, 1);
    await main.controller.stop();
});

test("a cancel that fails puts back only its own prompt and keeps one that waits for a sign-in", async () => {
    let failCancel;
    const { controller, sends, fireResume } = makeHarness({
        sendImpl: async () => {
            if (sends.length === 1) throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true, requestSent: false });
            return { queued: true };
        },
        cancelImpl: () => new Promise((_resolve, reject) => { failCancel = () => reject(new Error("offline")); }),
    });
    const first = controller.buildOutboxItem("first", "queued");
    controller.setSessionOutboxItems(SID_A, [first]);
    const cancelled = controller.cancelOutboxItem(SID_A, first.id);
    controller.setPrompt("second");
    await controller.sendPrompt();
    await settle();
    failCancel();
    assert.equal(await cancelled, false);
    assert.deepEqual(controller.getSessionOutbox(SID_A).map(({ text, phase, authHold }) => [text, phase, authHold === true]),
        [["first", "queued", false], ["second", "pending", true]]);
    fireResume();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sends.at(-1).text, "second");
    assert.equal(sends.length, 2);
    await controller.stop?.();
});
