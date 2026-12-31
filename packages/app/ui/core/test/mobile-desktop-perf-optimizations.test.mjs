import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
    selectSessionRows,
    selectTranscriptBlocks,
} from "../src/index.js";

test("pinnedIds and collapsedIds keep === identity across unchanged deltaLoaded/loaded, and hasWaitingSession tracks non-system input_required", () => {
    const initial = createInitialState({
        mode: "remote",
        pinnedSessionIds: ["s-1"],
        collapsedSessionIds: ["p-1"],
    });
    assert.equal(initial.sessions.hasWaitingSession, false);

    const baseSessions = [
        { sessionId: "sys-1", title: "Sweeper", status: "input_required", isSystem: true, updatedAt: 1_000 },
        { sessionId: "s-1", title: "Pinned", status: "idle", updatedAt: 2_000 },
        { sessionId: "p-1", title: "Parent", status: "running", updatedAt: 3_000 },
        { sessionId: "c-1", title: "Child", parentSessionId: "p-1", status: "idle", updatedAt: 3_500 },
    ];

    let state = appReducer(initial, { type: "sessions/loaded", sessions: baseSessions });
    const pinsAfterLoad = state.sessions.pinnedIds;
    const collapsedAfterLoad = state.sessions.collapsedIds;
    // System session in input_required must NOT flip hasWaitingSession true.
    assert.equal(state.sessions.hasWaitingSession, false);

    // Updating an unrelated session via deltaLoaded must preserve pinnedIds and collapsedIds === references.
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{ sessionId: "s-1", title: "Pinned updated", status: "running", updatedAt: 4_000 }],
    });
    assert.strictEqual(state.sessions.pinnedIds, pinsAfterLoad, "pinnedIds reference stays stable on deltaLoaded");
    assert.strictEqual(state.sessions.collapsedIds, collapsedAfterLoad, "collapsedIds Set reference stays stable on deltaLoaded");
    assert.equal(state.sessions.hasWaitingSession, false);

    // A non-system session entering input_required flips hasWaitingSession true.
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{ sessionId: "s-1", title: "Pinned updated", status: "input_required", updatedAt: 5_000 }],
    });
    assert.equal(state.sessions.hasWaitingSession, true);
    assert.strictEqual(state.sessions.pinnedIds, pinsAfterLoad, "pinnedIds still stable after status change");
    assert.strictEqual(state.sessions.collapsedIds, collapsedAfterLoad, "collapsedIds still stable after status change");

    // Full sessions/loaded returning the session to idle clears hasWaitingSession and keeps refs stable.
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: baseSessions.map((s) => (s.sessionId === "s-1" ? { ...s, status: "idle", updatedAt: 6_000 } : s)),
    });
    assert.equal(state.sessions.hasWaitingSession, false);
    assert.strictEqual(state.sessions.pinnedIds, pinsAfterLoad, "pinnedIds reference stays stable on sessions/loaded");
    assert.strictEqual(state.sessions.collapsedIds, collapsedAfterLoad, "collapsedIds Set reference stays stable on sessions/loaded");
});

test("selectSessionRows preserves === row identity across 1,500 sessions when 1 session updates or selection moves", () => {
    const count = 1500;
    const now = Date.now();
    const sessions = Array.from({ length: count }, (_, i) => ({
        sessionId: `sess-${String(i).padStart(4, "0")}`,
        title: `Session ${i}`,
        status: "idle",
        updatedAt: now - (count - i) * 1000,
    }));

    let state = createInitialState({ mode: "remote" });
    state = appReducer(state, { type: "sessions/loaded", sessions });
    state = appReducer(state, { type: "sessions/selected", sessionId: "sess-0000" });

    const rowsInitial = selectSessionRows(state);
    assert.equal(rowsInitial.length, count);
    const initialById = new Map(rowsInitial.map((r) => [r.sessionId, r]));

    // Update 1 of 1,500 sessions via deltaLoaded.
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{ sessionId: "sess-0750", title: "Session 750 (updated)", status: "running", updatedAt: now + 10_000 }],
    });
    const rowsAfterUpdate = selectSessionRows(state);
    assert.equal(rowsAfterUpdate.length, count);

    let sameAfterUpdate = 0;
    for (const row of rowsAfterUpdate) {
        if (row === initialById.get(row.sessionId)) sameAfterUpdate += 1;
    }
    assert.equal(sameAfterUpdate, count - 1, `expected ${count - 1} unchanged row references, got ${sameAfterUpdate}`);
    assert.notStrictEqual(
        rowsAfterUpdate.find((r) => r.sessionId === "sess-0750"),
        initialById.get("sess-0750"),
        "updated session row must be rebuilt",
    );

    // Move active selection from sess-0000 to sess-0001: only those 2 rows should change reference.
    const beforeSelectById = new Map(rowsAfterUpdate.map((r) => [r.sessionId, r]));
    state = appReducer(state, { type: "sessions/selected", sessionId: "sess-0001" });
    const rowsAfterSelect = selectSessionRows(state);
    assert.equal(rowsAfterSelect.length, count);

    let sameAfterSelect = 0;
    for (const row of rowsAfterSelect) {
        if (row === beforeSelectById.get(row.sessionId)) sameAfterSelect += 1;
    }
    assert.equal(sameAfterSelect, count - 2, `expected ${count - 2} unchanged row references on selection change, got ${sameAfterSelect}`);
});

test("loadSession attaches WS without duplicate getSessionEvents and respects ui.inspectorVisible gating", async () => {
    const callOrder = [];
    let getSessionEventsCount = 0;
    let getOrchestrationStatsCount = 0;

    const transport = {
        async start() {},
        async stop() {},
        async getSession(id) {
            callOrder.push(`getSession:${id}`);
            return { sessionId: id, title: `Title ${id}`, status: "idle", updatedAt: 10_000 };
        },
        async getSessionEvents(id) {
            getSessionEventsCount += 1;
            callOrder.push(`getSessionEvents:${id}`);
            return [{ seq: 1, eventType: "user.message", createdAt: 10_000, data: { content: "hi" } }];
        },
        async getOrchestrationStats(id) {
            getOrchestrationStatsCount += 1;
            callOrder.push(`getOrchestrationStats:${id}`);
            return { sessionId: id, status: "idle", iteration: 1 };
        },
        subscribeSession(id) {
            callOrder.push(`subscribeSession:${id}`);
            return () => {};
        },
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({
        type: "sessions/loaded",
        sessions: [{ sessionId: "s-1", title: "Title s-1", status: "idle", updatedAt: 10_000 }],
    });

    // Hide Inspector (as the web portal does when Diagnostics is closed).
    store.dispatch({ type: "ui/inspectorVisible", visible: false });
    assert.equal(store.getState().ui.inspectorVisible, false);

    await controller.loadSession("s-1");
    await new Promise((r) => setTimeout(r, 10));

    // subscribeSession must happen before getSessionEvents, and getSessionEvents must fire only once (no duplicate from attachActiveSession).
    assert.equal(callOrder.indexOf("subscribeSession:s-1") < callOrder.indexOf("getSessionEvents:s-1"), true, "WS subscribes before REST history");
    assert.equal(getSessionEventsCount, 1, "loadSession must not fire duplicate getSessionEvents");
    assert.equal(getOrchestrationStatsCount, 0, "loadSession must skip getOrchestrationStats while inspectorVisible is false");

    // Showing Inspector triggers ensureInspectorData and fetches orchestration stats.
    store.dispatch({ type: "ui/inspectorVisible", visible: true });
    await controller.ensureInspectorData();
    assert.equal(getOrchestrationStatsCount, 1, "ensureInspectorData fetches getOrchestrationStats once inspectorVisible becomes true");
});

test("refreshSessions delta mode skips listSessionGroups on empty deltas and fetches on non-empty deltas or full mode", async () => {
    let groupCalls = 0;
    let deltaBehavior = "empty";

    const transport = {
        async start() {},
        async stop() {},
        async listSessionGroups() {
            groupCalls += 1;
            return [{ groupId: "g-1", title: "Folder 1", memberCount: 1, updatedAt: 10_000 }];
        },
        async listSessionsPage({ systemFilter, updatedAfter }) {
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (updatedAfter != null) {
                if (deltaBehavior === "empty") return { sessions: [], hasMore: false, nextCursor: null };
                return {
                    sessions: [{ sessionId: "s-1", title: "Changed", status: "running", updatedAt: 20_000 }],
                    hasMore: false,
                    nextCursor: null,
                };
            }
            return {
                sessions: [{ sessionId: "s-1", title: "Initial", status: "idle", updatedAt: 10_000 }],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession(id) {
            return { sessionId: id, title: "Initial", status: "idle", updatedAt: 10_000 };
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });

    // Initial full load fetches groups once.
    await controller.refreshSessions({ mode: "full" });
    assert.equal(groupCalls, 1, "initial full refresh fetches session groups");

    // Empty delta tick skips listSessionGroups.
    deltaBehavior = "empty";
    await controller.refreshSessions({ mode: "delta" });
    assert.equal(groupCalls, 1, "empty delta refresh skips listSessionGroups");

    // Non-empty delta tick fetches listSessionGroups.
    deltaBehavior = "changed";
    await controller.refreshSessions({ mode: "delta" });
    assert.equal(groupCalls, 2, "non-empty delta refresh fetches listSessionGroups");

    // Full mode always fetches listSessionGroups.
    deltaBehavior = "empty";
    await controller.refreshSessions({ mode: "full" });
    assert.equal(groupCalls, 3, "full refresh always fetches listSessionGroups");
});

test("selectTranscriptBlocks memoizes merged historical chatCallGroup blocks across streaming deltas", () => {
    const baseState = createInitialState({ mode: "remote" });
    const sessionId = "s-stream";
    const callA = {
        id: "call-a",
        role: "activity",
        activityKind: "call",
        category: "Tool",
        title: "bash",
        status: "Done",
        body: "ok",
        createdAt: 1_000,
    };
    const callB = {
        id: "call-b",
        role: "activity",
        activityKind: "call",
        category: "Tool",
        title: "grep",
        status: "Done",
        body: "ok",
        createdAt: 2_000,
    };
    const makeChatState = (tailText) => ({
        ...baseState,
        sessions: {
            ...baseState.sessions,
            activeSessionId: sessionId,
            byId: { [sessionId]: { sessionId, title: "Stream", status: "running", updatedAt: 3_000 } },
        },
        history: {
            bySessionId: new Map([[sessionId, {
                events: [],
                chat: [
                    callA,
                    callB,
                    { id: "live-1", role: "assistant", content: tailText, streaming: true, createdAt: 3_000 },
                ],
            }]]),
        },
    });

    const blocks1 = selectTranscriptBlocks(makeChatState("Hello"));
    const blocks2 = selectTranscriptBlocks(makeChatState("Hello world"));
    const group1 = blocks1.find((b) => b.type === "chatCallGroup");
    const group2 = blocks2.find((b) => b.type === "chatCallGroup");
    assert.ok(group1 && group2, "merged chatCallGroup exists");
    assert.strictEqual(group1, group2, "historical merged chatCallGroup block keeps === identity across tail streaming deltas");
    assert.strictEqual(group1.calls, group2.calls, "merged calls array keeps === identity");
});
