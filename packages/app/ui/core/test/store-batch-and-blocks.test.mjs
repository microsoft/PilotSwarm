import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    appReducer,
    createInitialState,
    createStore,
    parseMarkdownLines,
    PilotSwarmUiController,
    selectChatPaneChrome,
    selectTranscriptBlocks,
} from "../src/index.js";

// Minimal browser globals for renderToStaticMarkup of PilotSwarmWebApp (mirrors app-render-smoke.test.mjs).
globalThis.window = globalThis.window || {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    matchMedia: (query) => ({
        matches: false,
        media: String(query),
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
    }),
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
    createElement: () => ({ style: {}, classList: { add() {} }, appendChild() {}, removeChild() {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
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

const { LazySurfaceErrorBoundary, PilotSwarmWebApp } = await import("../../react/src/index.js");

test("store.batch coalesces nested dispatches into one notification and recovers on throw", () => {
    const reducer = (state, action) => {
        if (action.type === "inc") return { ...state, count: state.count + (action.by || 1) };
        if (action.type === "noop") return state;
        return state;
    };
    const store = createStore(reducer, { count: 0 });
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });

    // Nested batch fires exactly once and exposes synchronous state mid-batch.
    store.batch(() => {
        store.dispatch({ type: "inc", by: 1 });
        assert.equal(store.getState().count, 1);
        assert.equal(notifications, 0);
        store.batch(() => {
            store.dispatch({ type: "inc", by: 2 });
            assert.equal(store.getState().count, 3);
            assert.equal(notifications, 0);
        });
        assert.equal(notifications, 0);
        store.dispatch({ type: "inc", by: 4 });
    });
    assert.equal(store.getState().count, 7);
    assert.equal(notifications, 1);

    // No-op batch fires zero notifications.
    store.batch(() => {
        store.dispatch({ type: "noop" });
    });
    assert.equal(notifications, 1);

    // Exception inside batch still flushes committed state and resets depth.
    assert.throws(() => {
        store.batch(() => {
            store.dispatch({ type: "inc", by: 1 });
            throw new Error("boom");
        });
    }, /boom/);
    assert.equal(store.getState().count, 8);
    assert.equal(notifications, 2);

    // Subsequent single dispatch works normally (depth not wedged).
    store.dispatch({ type: "inc", by: 1 });
    assert.equal(store.getState().count, 9);
    assert.equal(notifications, 3);
});

test("controller.syncSessionEvents batches 200-event catch-up into 1 store notification", async () => {
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const sessionId = "11111111-2222-3333-4444-555555555555";
    const events = Array.from({ length: 200 }, (_, i) => ({
        seq: i + 1,
        eventType: i % 2 === 0 ? "user.message" : "assistant.message",
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        data: { content: `Message ${i + 1}`, messageId: `m-${i + 1}` },
    }));
    store.dispatch({
        type: "sessions/loaded",
        sessions: [{ sessionId, title: "Batch test", status: "idle", updatedAt: Date.now() }],
    });
    store.dispatch({
        type: "history/set",
        sessionId,
        history: { chat: [], activity: [], events: [], lastSeq: 0 },
    });

    let served = false;
    const transport = {
        async getSessionEvents(id, afterSeq) {
            if (served || afterSeq >= 200) return [];
            served = true;
            return events;
        },
        subscribeSession() { return () => {}; },
        async listSessions() { return []; },
        async listModels() { return []; },
    };
    const controller = new PilotSwarmUiController({ store, transport });
    let notifications = 0;
    const unsub = store.subscribe(() => { notifications += 1; });

    await controller.syncSessionEvents(sessionId);
    unsub();

    assert.equal(store.getState().history.bySessionId.get(sessionId)?.lastSeq, 200);
    assert.equal(notifications, 1, `Expected 1 store notification for 200-event catch-up, got ${notifications}`);
});

test("parseMarkdownLines emits width-independent codeFence sentinel in sentinel mode", () => {
    const md = "Intro line\n```js\nconst veryLongVariableName = 'a string that exceeds twenty chars easily';\n```\nAfter line";
    const narrow = parseMarkdownLines(md, { width: 24, tableMode: "sentinel" });
    const wide = parseMarkdownLines(md, { width: 120, tableMode: "sentinel" });

    assert.deepEqual(narrow, wide, "sentinel parseMarkdownLines must be width-independent");
    const fence = narrow.find((line) => line?.kind === "codeFence");
    assert.ok(fence, "expected { kind: 'codeFence' } sentinel");
    assert.equal(fence.language, "js");
    assert.equal(fence.content, "const veryLongVariableName = 'a string that exceeds twenty chars easily';");

    // Box-art mode remains untouched for non-sentinel callers.
    const boxArt = parseMarkdownLines(md, { width: 40, tableMode: "boxArt" });
    assert.equal(boxArt.some((line) => line?.kind === "codeFence"), false);
});

test("selectTranscriptBlocks memoizes per-message blocks stably across appends and carries deterministic keys", () => {
    const sessionId = "22222222-2222-3333-4444-555555555555";
    const msg1 = { id: "u-1", role: "user", text: "Hello\n```ts\nconst x = 1;\n```", createdAt: 1_700_000_000_000, clientMessageIds: ["cm-1"] };
    const msg2 = { id: "a-1", role: "assistant", text: "Reply\n| A | B |\n| - | - |\n| 1 | 2 |", createdAt: 1_700_000_001_000 };
    const msg3 = { id: "a-2", role: "assistant", text: "Second reply", createdAt: 1_700_000_002_000 };

    const makeState = (chat) => {
        let state = createInitialState({ mode: "remote" });
        state = appReducer(state, {
            type: "sessions/loaded",
            sessions: [{ sessionId, title: "Blocks test", status: "idle", updatedAt: 1_700_000_002_000 }],
        });
        state = appReducer(state, {
            type: "history/set",
            sessionId,
            history: { chat, activity: [], events: [], lastSeq: chat.length },
        });
        return state;
    };

    const state1 = makeState([msg1, msg2]);
    const blocks1a = selectTranscriptBlocks(state1);
    const blocks1b = selectTranscriptBlocks(state1);
    assert.equal(blocks1a, blocks1b, "identical state returns cached blocks array");
    assert.ok(blocks1a.length >= 2);
    for (const block of blocks1a) {
        assert.equal(typeof block.key, "string");
        assert.ok(block.key.length > 0, "every transcript block must have a non-empty stable key");
    }
    const keys1 = new Set(blocks1a.map((b) => b.key));
    assert.equal(keys1.size, blocks1a.length, "block keys must be unique");

    // Appending msg3 reuses exact block object references for unchanged msg1 and msg2.
    const state2 = makeState([msg1, msg2, msg3]);
    const blocks2 = selectTranscriptBlocks(state2);
    assert.ok(blocks2.length > blocks1a.length);
    for (let i = 0; i < blocks1a.length; i += 1) {
        if (blocks1a[i].type === "line" && blocks1a[i].line?.text === "") continue;
        assert.equal(blocks2[i].key, blocks1a[i].key, `block ${i} key must remain stable after append`);
    }
});

function createRenderController(state) {
    const store = createStore(appReducer, state);
    const transport = {
        async start() {},
        async stop() {},
        async listSessions() { return []; },
        async listModels() { return []; },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };
    return new PilotSwarmUiController({ store, transport });
}

test("I-A4: OutboxStrip renders fenced code blocks in queued prompts instead of blank lines", () => {
    const sessionId = "33333333-2222-3333-4444-555555555555";
    let state = createInitialState({ mode: "remote" });
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: [{ sessionId, title: "Outbox Code Test", status: "running", updatedAt: 1_700_000_000_000 }],
    });
    state = appReducer(state, { type: "sessions/selected", sessionId });
    state = appReducer(state, {
        type: "history/set",
        sessionId,
        history: { chat: [], activity: [], events: [], lastSeq: 0 },
    });
    state = {
        ...state,
        outbox: {
            bySessionId: {
                [sessionId]: [{
                    id: "q-1",
                    phase: "queued",
                    text: "Please check:\n```sql\nSELECT 42 AS answer;\n```",
                    createdAt: 1_700_000_001_000,
                }],
            },
        },
    };

    const html = renderToStaticMarkup(React.createElement(PilotSwarmWebApp, {
        controller: createRenderController(state),
    }));
    assert.ok(html.includes("ps-md-code-block"), "queued code fence must render ps-md-code-block");
    assert.ok(html.includes("SELECT"), "queued code fence body must be rendered");
    assert.ok(html.includes("answer"), "queued code fence tokens must be preserved");
});

test("I-A5 & M-A6: ChatTranscriptPane [+N] badge matches selectChatPaneChrome and shows controlling session title", () => {
    const rootId = "44444444-2222-3333-4444-555555555555";
    const wfId = "44444444-2222-3333-4444-555555555556";
    const childId = "44444444-2222-3333-4444-555555555557";
    const grandChild1 = "44444444-2222-3333-4444-555555555558";
    const grandChild2 = "44444444-2222-3333-4444-555555555559";

    // Case 1: Expanded root with a workflow child -> NO phantom [+1] badge!
    let expandedState = createInitialState({ mode: "remote" });
    expandedState = appReducer(expandedState, {
        type: "sessions/loaded",
        sessions: [
            { sessionId: rootId, title: "Root Parent", status: "running", updatedAt: 20_000 },
            { sessionId: wfId, parentSessionId: rootId, sessionKind: "workflow", title: "Nightly WF", status: "running", updatedAt: 19_000 },
        ],
    });
    expandedState = appReducer(expandedState, { type: "sessions/selected", sessionId: rootId });
    if (expandedState.sessions.collapsedIds.has(rootId)) {
        expandedState = appReducer(expandedState, { type: "sessions/expand", sessionId: rootId });
    }
    const expectedExpanded = selectChatPaneChrome(expandedState, { width: 120 });
    const expectedExpandedText = expectedExpanded.title.map((r) => r.text).join("");
    assert.ok(!expectedExpandedText.includes("[+"), `expanded root should have no [+N] badge, got: ${expectedExpandedText}`);

    const expandedHtml = renderToStaticMarkup(React.createElement(PilotSwarmWebApp, {
        controller: createRenderController(expandedState),
    }));
    assert.ok(!expandedHtml.includes("[+1]"), "expanded root with workflow child must not show phantom [+1] badge");

    // Case 2: Expanded root whose child is collapsed with 2 grandchildren -> must show [+2] matching selectChatPaneChrome!
    let nestedState = createInitialState({ mode: "remote" });
    nestedState = appReducer(nestedState, {
        type: "sessions/loaded",
        sessions: [
            { sessionId: rootId, title: "Root Parent", status: "running", updatedAt: 30_000 },
            { sessionId: childId, parentSessionId: rootId, title: "Middle Child", status: "running", updatedAt: 29_000 },
            { sessionId: grandChild1, parentSessionId: childId, title: "Grandchild 1", status: "running", updatedAt: 28_000 },
            { sessionId: grandChild2, parentSessionId: childId, title: "Grandchild 2", status: "running", updatedAt: 27_000 },
        ],
    });
    nestedState = appReducer(nestedState, { type: "sessions/selected", sessionId: rootId });
    if (nestedState.sessions.collapsedIds.has(rootId)) {
        nestedState = appReducer(nestedState, { type: "sessions/expand", sessionId: rootId });
    }
    if (!nestedState.sessions.collapsedIds.has(childId)) {
        nestedState = appReducer(nestedState, { type: "sessions/collapse", sessionId: childId });
    }
    const expectedNested = selectChatPaneChrome(nestedState, { width: 120 });
    assert.ok(expectedNested.title.some((r) => r.text.includes("[+2]")), "expected [+2] from selectChatPaneChrome");

    const nestedHtml = renderToStaticMarkup(React.createElement(PilotSwarmWebApp, {
        controller: createRenderController(nestedState),
    }));
    assert.ok(nestedHtml.includes("[+2]"), "ChatTranscriptPane must render [+2] for hidden grandchildren under collapsed child");

    // Case 3 (M-A6): Pending question card displays controlling session's title
    let controlledState = createInitialState({ mode: "remote" });
    controlledState = appReducer(controlledState, {
        type: "sessions/loaded",
        sessions: [
            { sessionId: wfId, title: "Release Controller WF", sessionKind: "workflow", status: "running", updatedAt: 40_000 },
            {
                sessionId: childId,
                parentSessionId: wfId,
                title: "Worker Step",
                status: "input_required",
                pendingQuestion: { question: "Proceed with rollout?" },
                updatedAt: 39_000,
            },
        ],
    });
    controlledState = appReducer(controlledState, { type: "sessions/selected", sessionId: childId });
    controlledState = {
        ...controlledState,
        ui: {
            ...controlledState.ui,
            workflowInputPolicies: {
                [childId]: {
                    canSendPrompt: false,
                    canAnswer: false,
                    canSteer: false,
                    reason: "This step is owned by a workflow.",
                    controllingSessionId: wfId,
                },
            },
        },
    };
    const controlledHtml = renderToStaticMarkup(React.createElement(PilotSwarmWebApp, {
        controller: createRenderController(controlledState),
    }));
    assert.ok(
        controlledHtml.includes("Release Controller WF"),
        "pending-question card must display controlling session title from state.sessions.byId",
    );
});

test("I-A3: LazySurfaceErrorBoundary catches chunk load errors and renders reload fallback banner", () => {
    const derived = LazySurfaceErrorBoundary.getDerivedStateFromError(new Error("Failed to fetch dynamically imported module"));
    assert.ok(derived.error instanceof Error);
    const boundary = new LazySurfaceErrorBoundary({ label: "Workflow view", children: null });
    boundary.state = derived;
    const html = renderToStaticMarkup(boundary.render());
    assert.ok(html.includes("ps-lazy-error-banner"));
    assert.ok(html.includes("Workflow view"));
    assert.ok(html.includes("Reload"));
});
