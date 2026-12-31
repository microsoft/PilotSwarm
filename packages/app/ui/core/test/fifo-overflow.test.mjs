// Regression tests for issue #210: surface session.fifo_overflow as a system
// notice in the shared transcript and mark matching sender outbox messages as
// not delivered across both portal blocks and flattened-line selectors.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    CHAT_HISTORY_EVENT_TYPES,
    PilotSwarmUiController,
    appReducer,
    appendEventToHistory,
    buildHistoryModel,
    createInitialState,
    createStore,
    selectChatLines,
    selectOutboxOverlayBlocks,
    selectOutboxOverlayLines,
    selectTranscriptBlocks,
} from "../src/index.js";
import { driveSession, elapse } from "../../../../sdk/test/helpers/orchestration-clock.mjs";

const SID = "s-fifo-1";

function evt(seq, eventType, data) {
    return {
        sessionId: SID,
        seq,
        eventType,
        data,
        createdAt: 1_700_000_000_000 + seq * 1000,
    };
}

function renderState(history, extra = {}) {
    return {
        sessions: {
            activeSessionId: SID,
            byId: { [SID]: { sessionId: SID, title: "Overflow test", status: "running" } },
        },
        history: { bySessionId: new Map([[SID, history]]) },
        outbox: { bySessionId: {} },
        auth: {},
        ui: {},
        branding: {},
        ...extra,
    };
}

function flattenLine(line) {
    if (Array.isArray(line)) return line.map((run) => run?.text || "").join("");
    return String(line?.text || "");
}

function flattenChatLines(history) {
    return selectChatLines(renderState(history), 100).map(flattenLine).join("\n");
}

function makeControllerHarness(transportFactory = () => ({})) {
    const calls = { events: [], send: [], cancel: [] };
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    const controller = new PilotSwarmUiController({
        store,
        transport: {
            getSessionEvents: async (...args) => { calls.events.push(args); return []; },
            subscribeSession: () => () => {},
            sendMessage: async (...args) => { calls.send.push(args); return { queued: true }; },
            cancelPendingMessage: async (...args) => { calls.cancel.push(args); return { ok: true }; },
            stop: async () => {},
            ...transportFactory(calls),
        },
    });
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: SID, title: "Overflow test", status: "running" }] });
    store.dispatch({ type: "sessions/selected", sessionId: SID });
    const outbox = () => store.getState().outbox.bySessionId[SID] || [];
    return { controller, store, calls, outbox };
}

test("1. CHAT_HISTORY_EVENT_TYPES includes session.fifo_overflow", () => {
    assert.ok(
        CHAT_HISTORY_EVENT_TYPES.includes("session.fifo_overflow"),
        "backward chat-history paging must retain session.fifo_overflow notices",
    );
});

test("2. buildHistoryModel and appendEventToHistory produce a fifo-overflow system notice and [queue] activity for too-large", () => {
    const overflowEvt = evt(2, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: ["msg:1700:big1"],
        kinds: ["prompt"],
        reasons: ["too-large"],
        maxItemBytes: 61440,
    });

    const bulk = buildHistoryModel([
        evt(1, "user.message", { content: "earlier ok", clientMessageIds: ["msg:1700:ok"] }),
        overflowEvt,
    ], {});

    const bulkNotice = bulk.chat.find((item) => item.kind === "fifo-overflow");
    assert.ok(bulkNotice, "bulk load builds a fifo-overflow chat item");
    assert.equal(bulkNotice.role, "system");
    assert.deepEqual(bulkNotice.clientMessageIds, ["msg:1700:big1"]);
    assert.deepEqual(bulkNotice.reasons, ["too-large"]);

    const bulkActivity = bulk.activity.find((item) => item.eventType === "session.fifo_overflow");
    assert.ok(bulkActivity, "bulk load builds an activity item");
    assert.match(bulkActivity.text, /\[queue\]/);
    assert.match(bulkActivity.text, /too-large/);
    assert.match(bulkActivity.text, /msg:1700:big1/);

    let live = buildHistoryModel([evt(1, "user.message", { content: "earlier ok", clientMessageIds: ["msg:1700:ok"] })], {});
    live = appendEventToHistory(live, overflowEvt);
    const liveNotice = live.chat.find((item) => item.kind === "fifo-overflow");
    assert.ok(liveNotice, "live append builds a fifo-overflow chat item");
    assert.equal(liveNotice.id, bulkNotice.id);

    const rendered = flattenChatLines(live);
    assert.match(rendered, /Message not delivered/);
    assert.match(rendered, /60 KiB/);
    assert.match(rendered, /too-large/);
    assert.match(rendered, /msg:1700:big1/);
});

test("3. full, mixed, answer, timer, and >4 IDs overflows render consistently in selectChatLines and selectTranscriptBlocks", () => {
    const events = [
        evt(1, "session.fifo_overflow", {
            lostCount: 2,
            clientMessageIds: ["msg:a", "msg:b"],
            kinds: ["prompt", "prompt"],
            reasons: ["full", "full"],
            maxItemBytes: 61440,
        }),
        evt(2, "session.fifo_overflow", {
            lostCount: 2,
            clientMessageIds: ["msg:c", "msg:d"],
            kinds: ["prompt", "prompt"],
            reasons: ["too-large", "full"],
            maxItemBytes: 61440,
        }),
        evt(3, "session.fifo_overflow", {
            lostCount: 1,
            clientMessageIds: [],
            kinds: ["answer"],
            reasons: ["too-large"],
            maxItemBytes: 61440,
        }),
        evt(4, "session.fifo_overflow", {
            lostCount: 1,
            clientMessageIds: [],
            kinds: ["timer"],
            reasons: ["full"],
            maxItemBytes: 61440,
        }),
        evt(5, "session.fifo_overflow", {
            lostCount: 5,
            clientMessageIds: ["id-1", "id-2", "id-3", "id-4", "id-5"],
            kinds: ["prompt", "prompt", "prompt", "prompt", "prompt"],
            reasons: ["full", "full", "full", "full", "full"],
            maxItemBytes: 61440,
        }),
    ];

    const history = buildHistoryModel(events, {});
    const state = renderState(history);
    const lines = selectChatLines(state, 100);
    const notices = lines.filter((line) => line?.kind === "systemNotice");
    assert.equal(notices.length, 5, "all five overflow events render as systemNotice lines");
    assert.ok(notices.every((line) => line.color === "red"), "overflow notices render in red");

    assert.match(notices[0].text, /Messages not delivered:.*queue is full \(full\).*msg:a, msg:b/);
    assert.match(notices[1].text, /too-large.*full.*msg:c, msg:d/);
    assert.match(notices[2].text, /1 answer exceeded the 60 KiB limit \(too-large\)/);
    assert.match(notices[3].text, /Queued item not delivered:.*1 timer dropped because the session queue is full \(full\)/);
    assert.match(notices[4].text, /id-1, id-2, id-3, id-4 \(\+1 more\)/);
    assert.match(notices[4].body, /id-5/, "expanded details body lists every affected ID");

    const blocks = selectTranscriptBlocks(state);
    const blockNotices = blocks.filter((b) => b.type === "line" && b.line?.kind === "systemNotice").map((b) => b.line);
    assert.equal(blockNotices.length, 5, "selectTranscriptBlocks renders all five system notices");
    assert.deepEqual(
        blockNotices.map((l) => l.text),
        notices.map((l) => l.text),
        "portal block selector and flattened line selector stay in step",
    );
});

test("4. repeated session.fifo_overflow events with identical text and IDs are not collapsed by dedup", () => {
    const model = buildHistoryModel([
        evt(1, "session.fifo_overflow", {
            lostCount: 1,
            clientMessageIds: ["msg:dup"],
            kinds: ["prompt"],
            reasons: ["full"],
            maxItemBytes: 61440,
        }),
        evt(2, "session.fifo_overflow", {
            lostCount: 1,
            clientMessageIds: ["msg:dup"],
            kinds: ["prompt"],
            reasons: ["full"],
            maxItemBytes: 61440,
        }),
    ], {});

    const notices = model.chat.filter((item) => item.kind === "fifo-overflow");
    assert.equal(notices.length, 2, "distinct overflow seqs must not be deduplicated");
});

test("5. live session.fifo_overflow marks matching sender outbox item undelivered in both overlay selectors while keeping unrelated items queued", () => {
    const { controller, store, outbox } = makeControllerHarness();
    const big = controller.buildOutboxItem("huge prompt payload", "queued");
    const ok = controller.buildOutboxItem("normal follow-up", "queued");
    controller.setSessionOutboxItems(SID, [big, ok]);

    controller.mergeSessionEvent(SID, evt(10, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: big.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["too-large"],
        maxItemBytes: 61440,
    }));

    const items = outbox();
    assert.equal(items.find((i) => i.id === big.id)?.phase, "undelivered");
    assert.equal(items.find((i) => i.id === ok.id)?.phase, "queued");

    const overlay = selectOutboxOverlayBlocks(store.getState(), 100);
    assert.match(overlay.header[0].text, /1 queued/);
    assert.match(overlay.header[0].text, /1 not delivered/);

    const bigBlock = overlay.blocks.find((b) => b.itemId === big.id);
    assert.ok(bigBlock, "undelivered outbox block stays visible");
    assert.equal(bigBlock.phase, "undelivered");
    assert.equal(bigBlock.phaseLabel, "Not delivered");
    assert.match(bigBlock.notice, /60 KiB/);
    assert.match(bigBlock.notice, /too-large/);
    assert.match(bigBlock.lines.map(flattenLine).join("\n"), /✕/);

    const flat = selectOutboxOverlayLines(store.getState(), 100).map(flattenLine).join("\n");
    assert.match(flat, /1 not delivered/);
    assert.match(flat, /✕.*huge prompt payload/);
    assert.match(flat, /Not delivered · .*60 KiB.*too-large/);
});

test("6. bulk history load, reconnect catch-up, and replay reconcile session.fifo_overflow idempotently", async () => {
    const loaded = [];
    const catchUpEvents = [];
    const { controller, outbox } = makeControllerHarness(() => ({
        getSessionEvents: async (_sessionId, afterSeq) => (afterSeq ? catchUpEvents : loaded),
    }));
    const item = controller.buildOutboxItem("queued during full fifo", "queued");
    controller.setSessionOutboxItems(SID, [item]);
    loaded.push(evt(11, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["full"],
        maxItemBytes: 61440,
    }));

    await controller.ensureSessionHistory(SID, { force: true });
    assert.equal(outbox()[0]?.phase, "undelivered");
    const firstNotice = outbox()[0]?.overflowNotice;

    // Replaying the same event must be an idempotent no-op.
    controller.mergeSessionEvent(SID, loaded[0]);
    assert.equal(outbox()[0]?.phase, "undelivered");
    assert.deepEqual(outbox()[0]?.overflowNotice, firstNotice);

    // Incremental catch-up via syncSessionEvents also reconciles overflow events.
    const item2 = controller.buildOutboxItem("missed during disconnect", "queued");
    controller.setSessionOutboxItems(SID, [item2]);
    catchUpEvents.push(evt(12, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item2.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["full"],
        maxItemBytes: 61440,
    }));
    await controller.syncSessionEvents(SID);
    assert.equal(outbox()[0]?.phase, "undelivered");
});

test("7. fast session.fifo_overflow arriving before sendMessage settles stays undelivered on both resolve and reject", async () => {
    let releaseSend;
    const sendPromise = new Promise((resolve) => { releaseSend = resolve; });
    const { controller, outbox } = makeControllerHarness(() => ({
        sendMessage: async () => {
            await sendPromise;
            return { queued: true };
        },
    }));

    const item = controller.queuePromptInOutbox(SID, "too big prompt");
    const dispatchPromise = controller.dispatchPendingOutbox(SID);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    controller.mergeSessionEvent(SID, evt(12, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["too-large"],
        maxItemBytes: 61440,
    }));
    assert.equal(outbox()[0]?.phase, "undelivered");

    releaseSend();
    await dispatchPromise;
    assert.equal(outbox()[0]?.phase, "undelivered", "late sendMessage resolution must not revert undelivered to queued");

    // Transient transport failure after fast overflow must not revert to pending or auto-resend.
    let rejectSend;
    let sendCount = 0;
    const { controller: c2, outbox: outbox2 } = makeControllerHarness(() => ({
        sendMessage: async () => {
            sendCount += 1;
            await new Promise((_resolve, reject) => { rejectSend = reject; });
        },
    }));
    const item2 = c2.queuePromptInOutbox(SID, "too big transient");
    const dispatch2 = c2.dispatchPendingOutbox(SID).catch(() => {});
    for (let i = 0; i < 10; i++) await Promise.resolve();
    c2.mergeSessionEvent(SID, evt(13, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item2.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["too-large"],
        maxItemBytes: 61440,
    }));
    rejectSend(new Error("ECONNRESET"));
    await dispatch2;
    assert.equal(outbox2()[0]?.phase, "undelivered", "late sendMessage failure must not revert undelivered to pending");
    assert.equal(sendCount, 1, "must not auto-resend after overflow");
});

test("8. dismissing an undelivered outbox item removes it locally without calling cancelPendingMessage", async () => {
    const { controller, calls, outbox } = makeControllerHarness();
    const item = controller.buildOutboxItem("dropped prompt", "queued");
    controller.setSessionOutboxItems(SID, [item]);
    controller.mergeSessionEvent(SID, evt(13, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["full"],
        maxItemBytes: 61440,
    }));
    assert.equal(outbox()[0]?.phase, "undelivered");

    const dismissed = await controller.cancelOutboxItem(SID, item.id);
    assert.equal(dismissed, true);
    assert.deepEqual(outbox(), []);
    assert.equal(calls.cancel.length, 0, "dismissing an already-dropped item must not send a server cancel tombstone");
});

test("9. exact-ID resend acknowledgement clears undelivered item, while text-only match leaves it intact", () => {
    const { controller, outbox } = makeControllerHarness();
    const item = controller.buildOutboxItem("retry me", "queued");
    controller.setSessionOutboxItems(SID, [item]);
    controller.mergeSessionEvent(SID, evt(14, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["full"],
        maxItemBytes: 61440,
    }));
    assert.equal(outbox()[0]?.phase, "undelivered");

    // Text-only user.message without matching clientMessageId must NOT clear undelivered.
    controller.mergeSessionEvent(SID, evt(15, "user.message", { content: "retry me" }));
    assert.equal(outbox().length, 1);
    assert.equal(outbox()[0]?.phase, "undelivered");

    // Exact-ID user.message clears the undelivered item.
    controller.mergeSessionEvent(SID, evt(16, "user.message", {
        content: "retry me",
        clientMessageIds: item.clientMessageIds,
    }));
    assert.deepEqual(outbox(), []);
});

test("10. durable user.message is never marked undelivered and steer fallback reports failure on overflow", async () => {
    let history = buildHistoryModel([
        evt(1, "user.message", { content: "already delivered", clientMessageIds: ["cid-dur"] }),
    ], {});
    history = appendEventToHistory(history, evt(2, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: ["cid-dur"],
        kinds: ["prompt"],
        reasons: ["full"],
        maxItemBytes: 61440,
    }));

    const durable = history.chat.find((m) => m.role === "user");
    assert.equal(durable.pendingPhase, undefined, "durable user.message must never be marked undelivered");
    assert.match(flattenChatLines(history), /✓✓.*already delivered/);

    // Steer fallback returns ok:false with the overflow reason if the message overflows during dispatch.
    let controllerRef;
    const { controller } = makeControllerHarness(() => ({
        sendMessage: async (_sid, _text, opts) => {
            controllerRef.mergeSessionEvent(SID, evt(30, "session.fifo_overflow", {
                lostCount: 1,
                clientMessageIds: opts.clientMessageIds,
                kinds: ["prompt"],
                reasons: ["too-large"],
                maxItemBytes: 61440,
            }));
            return { queued: true };
        },
    }));
    controllerRef = controller;
    const fallback = await controller._sendFallbackMessage(SID, "oversized steer fallback");
    assert.equal(fallback.ok, false);
    assert.match(String(fallback.error?.message || ""), /60 KiB.*too-large/);
});

test("11. portal SSR renders the fifo-overflow system notice and undelivered outbox strip with Dismiss", async () => {
    globalThis.window = globalThis.window || {
        innerWidth: 1440,
        innerHeight: 900,
        devicePixelRatio: 1,
        matchMedia: () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
        addEventListener() {},
        removeEventListener() {},
        requestAnimationFrame: (fn) => { fn(); return 0; },
        cancelAnimationFrame() {},
        getComputedStyle: () => ({ font: "13px monospace", getPropertyValue: () => "" }),
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    globalThis.document = globalThis.document || {
        documentElement: { style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} } },
        body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, removeChild() {} },
        createElement: () => ({ style: {}, classList: { add() {} }, appendChild() {}, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
        querySelector: () => null,
        addEventListener() {},
        removeEventListener() {},
    };
    if (!globalThis.navigator?.clipboard) {
        Object.defineProperty(globalThis, "navigator", {
            value: { userAgent: "node", clipboard: { writeText: async () => {} } },
            configurable: true,
        });
    }

    const { PilotSwarmWebApp } = await import("../../react/src/web-app.js");
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const transport = new Proxy({}, { get: () => async () => ({}), has: () => true });
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: SID, title: "Overflow SSR", status: "running" }] });
    store.dispatch({ type: "sessions/selected", sessionId: SID });

    const item = controller.buildOutboxItem("oversized prompt body", "queued");
    controller.setSessionOutboxItems(SID, [item]);
    controller.mergeSessionEvent(SID, evt(20, "session.fifo_overflow", {
        lostCount: 1,
        clientMessageIds: item.clientMessageIds,
        kinds: ["prompt"],
        reasons: ["too-large"],
        maxItemBytes: 61440,
    }));

    const html = renderToStaticMarkup(React.createElement(PilotSwarmWebApp, { controller }));
    assert.match(html, /Message not delivered/);
    assert.match(html, /too-large/);
    const escapedId = item.clientMessageIds[0].replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    assert.match(
        html,
        new RegExp(`ps-system-notice-summary-text[^>]*>[^<]*ID: ${escapedId}`),
        "portal transcript system notice shows the affected client message id",
    );
    assert.match(html, /data-phase="undelivered"/);
    assert.match(html, /data-testid="dismiss-undelivered"/);
    assert.match(html, /Not delivered/);
});

test("a prompt that a session dropped because it was told to end is not delivered in the sender's outbox and transcript (issue #594)", async () => {
    const { controller, store, outbox } = makeControllerHarness();
    const item = controller.buildOutboxItem("one more thing", "queued");
    controller.setSessionOutboxItems(SID, [item]);
    // The event is the one that the real orchestration records.
    const run = await driveSession([
        { type: "cmd", cmd: "done", id: "stop", args: {} }, elapse(2_000), { prompt: item.text, clientMessageIds: item.clientMessageIds }, elapse(100_000),
    ], { start: { subAgents: [{ orchId: "session-child-a", sessionId: "child-a", task: "helper", status: "running" }] } });
    const events = run.events.filter((event) => event.eventType === "session.fifo_overflow").map((event, index) => evt(10 + index, event.eventType, event.data));
    assert.equal(events.length, 1);
    controller.mergeSessionEvent(SID, events[0]);
    assert.equal(outbox()[0].phase, "undelivered");
    const [block] = selectOutboxOverlayBlocks(store.getState(), 100).blocks;
    assert.equal(block.phaseLabel, "Not delivered");
    assert.match(block.notice, /session-ending/);
    assert.match(flattenChatLines(buildHistoryModel(events)), /1 message refused by the session queue \(session-ending\)/);
});
