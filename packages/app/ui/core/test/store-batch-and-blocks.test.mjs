import test from "node:test";
import assert from "node:assert/strict";
import {
    appReducer,
    createInitialState,
    createStore,
    parseMarkdownLines,
    PilotSwarmUiController,
    selectTranscriptBlocks,
} from "../src/index.js";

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
