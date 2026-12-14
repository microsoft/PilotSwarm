import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
} from "../src/index.js";

test("syncSessionEvents omits afterSeq when existing history has lastSeq = 0 and sends lastSeq when positive", async () => {
    const SID = "11111111-2222-3333-4444-555555555555";
    const calls = [];
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({
        type: "sessions/loaded",
        sessions: [{ sessionId: SID, title: "Empty session", status: "idle", updatedAt: Date.now() }],
    });
    store.dispatch({
        type: "history/set",
        sessionId: SID,
        history: { chat: [], activity: [], events: [], lastSeq: 0 },
    });

    const transport = {
        async getSessionEvents(sessionId, afterSeq, limit) {
            calls.push({ sessionId, afterSeq, limit });
            if (calls.length === 1) {
                return [
                    { seq: 50, sessionId, eventType: "user.message", data: { content: "hi" }, createdAt: new Date().toISOString() },
                ];
            }
            return [
                { seq: 51, sessionId, eventType: "assistant.message", data: { content: "hello" }, createdAt: new Date().toISOString() },
            ];
        },
        subscribeSession() { return () => {}; },
        async listSessions() { return []; },
        async listModels() { return []; },
    };

    const controller = new PilotSwarmUiController({ store, transport });
    await controller.syncSessionEvents(SID);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].afterSeq, undefined, "lastSeq = 0 must omit afterSeq so the server returns the latest page");

    await controller.syncSessionEvents(SID);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].afterSeq, 50, "positive lastSeq must be passed as afterSeq for forward delta sync");
});
