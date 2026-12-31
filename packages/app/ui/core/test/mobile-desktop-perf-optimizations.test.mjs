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

import { ApiClient } from "../../../../sdk/api/src/api-client.js";

test("pinnedIds and collapsedIds keep === identity across unchanged deltaLoaded/loaded, and hasWaitingSession tracks pendingQuestion.question", () => {
    const initial = createInitialState({
        mode: "remote",
        pinnedSessionIds: ["s-1"],
        collapsedSessionIds: ["p-1"],
    });
    assert.equal(initial.sessions.hasWaitingSession, false);

    const baseSessions = [
        { sessionId: "sys-1", title: "Sweeper", status: "input_required", isSystem: true, updatedAt: 1_000 },
        { sessionId: "s-1", title: "Pinned", status: "input_required", updatedAt: 2_000 },
        { sessionId: "p-1", title: "Parent", status: "running", updatedAt: 3_000 },
        { sessionId: "c-1", title: "Child", parentSessionId: "p-1", status: "idle", updatedAt: 3_500 },
    ];

    let state = appReducer(initial, { type: "sessions/loaded", sessions: baseSessions });
    const pinsAfterLoad = state.sessions.pinnedIds;
    const collapsedAfterLoad = state.sessions.collapsedIds;
    // status === "input_required" without pendingQuestion.question must NOT flip hasWaitingSession true.
    assert.equal(state.sessions.hasWaitingSession, false);

    // Updating an unrelated session via deltaLoaded must preserve pinnedIds and collapsedIds === references.
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{ sessionId: "s-1", title: "Pinned updated", status: "running", updatedAt: 4_000 }],
    });
    assert.strictEqual(state.sessions.pinnedIds, pinsAfterLoad, "pinnedIds reference stays stable on deltaLoaded");
    assert.strictEqual(state.sessions.collapsedIds, collapsedAfterLoad, "collapsedIds Set reference stays stable on deltaLoaded");
    assert.equal(state.sessions.hasWaitingSession, false);

    // A session with pendingQuestion.question flips hasWaitingSession true (matching 0.8.30 Toolbar).
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{
            sessionId: "s-1",
            title: "Pinned updated",
            status: "input_required",
            pendingQuestion: { question: "Proceed with rollout?" },
            updatedAt: 5_000,
        }],
    });
    assert.equal(state.sessions.hasWaitingSession, true);
    assert.strictEqual(state.sessions.pinnedIds, pinsAfterLoad, "pinnedIds still stable after question arrives");
    assert.strictEqual(state.sessions.collapsedIds, collapsedAfterLoad, "collapsedIds still stable after question arrives");

    // Clearing pendingQuestion clears hasWaitingSession immediately even if status is still input_required.
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{
            sessionId: "s-1",
            title: "Pinned updated",
            status: "input_required",
            pendingQuestion: null,
            updatedAt: 5_500,
        }],
    });
    assert.equal(state.sessions.hasWaitingSession, false);

    // System sessions with pendingQuestion.question also light the waiting dot (exact 0.8.30 parity).
    state = appReducer(state, {
        type: "sessions/deltaLoaded",
        sessions: [{
            sessionId: "sys-1",
            title: "Sweeper",
            status: "input_required",
            isSystem: true,
            pendingQuestion: { question: "Approve sweep?" },
            updatedAt: 5_750,
        }],
    });
    assert.equal(state.sessions.hasWaitingSession, true);

    // Full sessions/loaded clearing pendingQuestion resets hasWaitingSession and keeps refs stable.
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: baseSessions.map((s) => ({ ...s, status: "idle", pendingQuestion: null, updatedAt: 6_000 })),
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

test("loadSession catches up events written in the snapshot->subscribe gap and respects ui.inspectorVisible gating", async () => {
    const eventCalls = [];
    let getOrchestrationStatsCount = 0;

    const transport = {
        async start() {},
        async stop() {},
        async getSession(id) {
            return { sessionId: id, title: `Title ${id}`, status: "idle", updatedAt: 10_000 };
        },
        async getSessionEvents(id, afterSeq = null) {
            eventCalls.push({ id, afterSeq });
            if (afterSeq == null) {
                return [{ seq: 1, eventType: "user.message", createdAt: 10_000, data: { content: "hi" } }];
            }
            if (afterSeq === 1) {
                // Event written between ensureSessionHistory and subscribeSession.
                return [{ seq: 2, eventType: "assistant.message", createdAt: 10_500, data: { content: "gap reply" } }];
            }
            return [];
        },
        async getOrchestrationStats(id) {
            getOrchestrationStatsCount += 1;
            return { sessionId: id, status: "idle", iteration: 1 };
        },
        subscribeSession() {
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
    await new Promise((r) => setTimeout(r, 15));

    // Gap event seq: 2 must be caught up via post-subscribe syncSessionEvents(afterSeq=1).
    const events = store.getState().history.bySessionId.get("s-1")?.events || [];
    assert.deepEqual(events.map((e) => e.seq), [1, 2], "event written between snapshot and subscribe must be caught up");
    assert.equal(eventCalls.some((c) => c.afterSeq === 1), true, "post-subscribe catch-up requests afterSeq=lastSeq");
    assert.equal(getOrchestrationStatsCount, 0, "loadSession must skip getOrchestrationStats while inspectorVisible is false");

    // Showing Inspector triggers ensureInspectorData and fetches orchestration stats.
    store.dispatch({ type: "ui/inspectorVisible", visible: true });
    await controller.ensureInspectorData();
    assert.equal(getOrchestrationStatsCount, 1, "ensureInspectorData fetches getOrchestrationStats once inspectorVisible becomes true");
});

test("refreshSessions skips syncVisibleSessionDetails when ui.sessionListVisible is false while still syncing active session", async () => {
    const detailCalls = [];
    const sessions = [
        { sessionId: "s-active", title: "Active", status: "running", updatedAt: 20_000 },
        { sessionId: "s-other-1", title: "Other 1", status: "running", updatedAt: 19_000 },
        { sessionId: "s-other-2", title: "Other 2", status: "running", updatedAt: 18_000 },
    ];
    const transport = {
        async start() {},
        async stop() {},
        async listSessions() { return sessions; },
        async getSession(id) {
            detailCalls.push(id);
            return sessions.find((s) => s.sessionId === id);
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions });
    store.dispatch({ type: "sessions/selected", sessionId: "s-active" });
    store.dispatch({ type: "ui/sessionListVisible", visible: false });

    await controller.refreshSessions({ mode: "full" });
    assert.ok(detailCalls.includes("s-active"), "active session detail is still synced while list is hidden");
    assert.equal(detailCalls.includes("s-other-1"), false, "hidden session list skips non-active detail sync");
    assert.equal(detailCalls.includes("s-other-2"), false, "hidden session list skips non-active detail sync");

    detailCalls.length = 0;
    store.dispatch({ type: "ui/sessionListVisible", visible: true });
    await controller.syncVisibleSessionDetails(new Set(["s-active"]), { onlyChangedOrActive: true });
    assert.ok(detailCalls.includes("s-other-1"), "opening session list syncs visible running row details");
});

test("ApiClient.handleBrowserWake skips reconnect while authPaused (4403 / 401) and resumes after start()", async () => {
    let socketCreations = 0;
    class FakeWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
            super();
            socketCreations += 1;
            this.readyState = FakeWebSocket.OPEN;
            queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send() {}
        close() { this.readyState = FakeWebSocket.CLOSED; }
    }

    const client = new ApiClient({
        apiUrl: "http://127.0.0.1:9999",
        WebSocketImpl: FakeWebSocket,
        onForbidden() {},
        onUnauthorized() {},
    });
    const unsub = client.subscribeSession("s-1", () => {});
    await client.ensureSocket();
    assert.equal(socketCreations, 1);

    // Server closes with 4403 (auth refusal): client enters authPaused and must NOT reconnect on wake.
    const sock = client.socket;
    sock.readyState = FakeWebSocket.CLOSED;
    sock.dispatchEvent(Object.assign(new Event("close"), { code: 4403, reason: "Forbidden" }));
    assert.equal(client.authPaused, true);
    client.handleBrowserWake();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(socketCreations, 1, "handleBrowserWake must not reconnect while authPaused");

    // Explicit start() clears authPaused so wake reconnect works again.
    await client.start();
    assert.equal(client.authPaused, false);
    client.handleBrowserWake();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(socketCreations, 2, "handleBrowserWake reconnects once authPaused is cleared by start()");

    unsub();
    await client.stop();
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
        kind: "chat-call",
        role: "activity",
        category: "Tool",
        title: "bash",
        text: "bash",
        status: "Done",
        body: "ok",
        createdAt: 1_000,
    };
    const callB = {
        id: "call-b",
        kind: "chat-call",
        role: "activity",
        category: "Tool",
        title: "grep",
        text: "grep",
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

test("PromptComposer single-row shrink cache derives single-row height from computed style and keys caches on theme/font/scale (B3/N3)", async () => {
    const fs = await import("node:fs");
    const webAppSource = fs.readFileSync(new URL("../../react/src/web-app.js", import.meta.url), "utf8");
    const start = webAppSource.indexOf("const measureSingleRowHeight = React.useCallback(");
    const end = webAppSource.indexOf("const remeasureIfWidthChanged = () => {", start);
    assert.ok(start > 0 && end > start, "PromptComposer height measurement block exists");
    const block = webAppSource.slice(start, end);
    assert.match(block, /window\.getComputedStyle\(node\)/, "single-row height derives from getComputedStyle, not wrapped non-empty text");
    assert.match(block, /node\.clientHeight <= singleRowPx \+ 2/, "shrink fast-path requires current clientHeight to already be single-row");
    assert.match(webAppSource.slice(Math.max(0, start - 600), start), /themeId.*codeFont.*touchScale/, "style cache key includes themeId, codeFont, and touchScale");
});
