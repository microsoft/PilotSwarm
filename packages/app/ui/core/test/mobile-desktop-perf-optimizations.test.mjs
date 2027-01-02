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

test("selectSessionRows preserves === row identity across 1,500 sessions when 1 session updates or selection moves", (t) => {
    const count = 1500;
    const frozenNow = 1_700_000_000_000;
    t.mock.method(Date, "now", () => frozenNow);
    const now = frozenNow;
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

test("R2-B1: hidden session list still hydrates and clears pendingQuestion for input_required rows without re-polling empty ones", async () => {
    const detailCalls = [];
    let catalog = [
        { sessionId: "s-active", title: "Active", status: "idle", updatedAt: 10_000 },
        { sessionId: "s-bg-run", title: "BG Running", status: "running", updatedAt: 10_000 },
        { sessionId: "s-bg-q", title: "BG Question", status: "running", updatedAt: 10_000 },
        { sessionId: "s-bg-noq", title: "BG Empty Input", status: "input_required", updatedAt: 10_000 },
    ];
    let detailsById = {
        "s-active": { sessionId: "s-active", title: "Active", status: "idle", updatedAt: 10_000 },
        "s-bg-run": { sessionId: "s-bg-run", title: "BG Running", status: "running", updatedAt: 10_000 },
        "s-bg-q": { sessionId: "s-bg-q", title: "BG Question", status: "running", updatedAt: 10_000 },
        "s-bg-noq": { sessionId: "s-bg-noq", title: "BG Empty Input", status: "input_required", pendingQuestion: null, updatedAt: 10_000 },
    };
    const transport = {
        async start() {},
        async stop() {},
        async listSessions() { return catalog; },
        async getSession(id) {
            detailCalls.push(id);
            return detailsById[id] || null;
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions: catalog });
    store.dispatch({ type: "sessions/selected", sessionId: "s-active" });
    store.dispatch({ type: "ui/sessionListVisible", visible: false });

    // First poll: checks s-bg-noq once (no pendingQuestion), skips s-bg-run.
    await controller.refreshSessions({ mode: "full" });
    assert.equal(detailCalls.includes("s-bg-run"), false, "unrelated running background session is skipped while list is hidden");
    assert.equal(detailCalls.filter((id) => id === "s-bg-noq").length, 1, "input_required session without pendingQuestion is checked once");
    assert.equal(store.getState().sessions.hasWaitingSession, false);

    // Second poll with unchanged s-bg-noq and s-bg-q entering input_required:
    // s-bg-noq must NOT be re-polled; s-bg-q IS hydrated and flips hasWaitingSession true.
    detailCalls.length = 0;
    catalog = catalog.map((s) => (s.sessionId === "s-bg-q" ? { ...s, status: "input_required", updatedAt: 20_000 } : s));
    detailsById["s-bg-q"] = {
        sessionId: "s-bg-q",
        title: "BG Question",
        status: "input_required",
        pendingQuestion: { question: "Deploy now?" },
        updatedAt: 20_000,
    };
    await controller.refreshSessions({ mode: "full" });
    assert.equal(detailCalls.includes("s-bg-noq"), false, "already-checked input_required session at same updatedAt is not re-polled");
    assert.equal(detailCalls.includes("s-bg-run"), false, "unrelated running session stays skipped");
    assert.equal(detailCalls.includes("s-bg-q"), true, "newly input_required session is hydrated even while list is hidden");
    assert.equal(store.getState().sessions.hasWaitingSession, true, "hasWaitingSession flips true for background question");

    // Background session answers and returns to running with a provably newer
    // updatedAt (30_000 > 20_000): the catalog action retires pendingQuestion
    // immediately without even needing an extra background getSession RPC!
    detailCalls.length = 0;
    catalog = catalog.map((s) => (s.sessionId === "s-bg-q" ? { ...s, status: "running", updatedAt: 30_000 } : s));
    detailsById["s-bg-q"] = {
        sessionId: "s-bg-q",
        title: "BG Question",
        status: "running",
        statusVersion: 2,
        updatedAt: 30_000,
    };
    await controller.refreshSessions({ mode: "full" });
    assert.equal(detailCalls.includes("s-bg-q"), false, "provably newer catalog transition retires pendingQuestion without extra detail RPC");
    assert.equal(detailCalls.includes("s-bg-run"), false, "unrelated running session still skipped");
    assert.equal(store.getState().sessions.hasWaitingSession, false, "hasWaitingSession clears immediately on newer running catalog transition");
});

test("S-B1: stale running list row + stale detail read without pendingQuestion must not wipe a live question", async () => {
    const T0 = 1_700_000_000_000;
    const question = { question: "Confirm production cutover?" };
    const transport = {
        async start() {},
        async stop() {},
        async getSession(id) {
            // Stale pre-question detail fetch: older updatedAt/statusVersion and no pendingQuestion.
            return { sessionId: id, title: "Prod", status: "running", statusVersion: 1, updatedAt: T0 + 1_000 };
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    // Live question arrives at statusVersion 2, T0 + 5_000.
    store.dispatch({
        type: "sessions/loaded",
        sessions: [{
            sessionId: "s-q",
            title: "Prod",
            status: "input_required",
            statusVersion: 2,
            updatedAt: T0 + 5_000,
            pendingQuestion: question,
        }],
    });
    assert.equal(store.getState().sessions.hasWaitingSession, true);

    // Even if a transient running row lands (without clearing pendingQuestion), a stale
    // detail fetch at older updatedAt/statusVersion omitting pendingQuestion must NOT wipe it.
    store.dispatch({
        type: "sessions/merged",
        session: { sessionId: "s-q", status: "running", statusVersion: 2, updatedAt: T0 + 5_000 },
    });
    await controller.syncSessionDetail("s-q");
    assert.deepEqual(store.getState().sessions.byId["s-q"].pendingQuestion, question, "stale detail read must preserve live pendingQuestion");
    assert.equal(store.getState().sessions.hasWaitingSession, true, "waiting dot stays lit across stale detail read");
});

test("mobile banner Option A compacts phone header to 1 line with ellipsis and relocates identity/version into mobile Settings", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const css = readFileSync(fileURLToPath(new URL("../../../web/src/index.css", import.meta.url)), "utf8");
    const appJsx = readFileSync(fileURLToPath(new URL("../../../web/src/App.jsx", import.meta.url)), "utf8");
    const webAppJs = readFileSync(fileURLToPath(new URL("../../react/src/web-app.js", import.meta.url)), "utf8");

    // Phone compact 1-line banner rules + long-name ellipsis + Horizon Dawn / Hearth scaling.
    assert.match(css, /\.portal-header-brand-copy\s*\{[^}]*flex-direction:\s*row;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    assert.match(css, /\.portal-header-kicker\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*max-width:\s*min\(64%,\s*calc\(100%\s*-\s*3\.5rem\)\);/s);
    assert.match(css, /\.portal-header-name,\s*\.portal-header-identity\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    assert.match(css, /\.portal-header-email\s*\{\s*display:\s*none;\s*\}/s);
    assert.match(css, /\.portal-header-user\s+\.portal-header-version\s*\{\s*display:\s*none;\s*\}/s);
    assert.match(css, /:root\[data-ps-theme="horizon-dawn"\]\s+\.portal-header\s*\{[^}]*min-height:\s*50px;/s);
    assert.match(css, /:root\[data-ps-theme="horizon-dawn"\]\s+\.portal-header-brand-copy\s*\{[^}]*padding-right:\s*32px;/s);
    assert.match(css, /:root\[data-ps-theme="hearth"\]\s+\.portal-header\s*\{[^}]*min-height:\s*46px;/s);

    // Relocated identity + workspace title + email + version summary card wired from App.jsx -> PilotSwarmWebApp -> AdminMobileSettingsList.
    assert.match(appJsx, /portalIdentity:\s*\{[\s\S]{0,700}?versionLabel:\s*PILOTSWARM_PORTAL_VERSION_LABEL/);
    assert.match(webAppJs, /ps-admin-mobile-identity/);
    assert.match(webAppJs, /ps-admin-mobile-identity__kicker/);
    assert.match(webAppJs, /ps-admin-mobile-identity__email/);
    assert.match(webAppJs, /ps-admin-mobile-identity__badge is-version/);
});

test("F-B1: syncPendingQuestionDetails respects owner filter and bounds getSession fan-out at 400 input_required sessions", async () => {
    const me = { provider: "entra", subject: "user-me", displayName: "Me" };
    const other = { provider: "entra", subject: "user-other", displayName: "Other" };
    const detailCalls = [];

    // Part 1: Another owner's input_required session hidden by Me+System filter must NOT be fetched.
    const filteredCatalog = [
        { sessionId: "s-mine", title: "Mine", status: "idle", owner: me, updatedAt: 20_000 },
        { sessionId: "s-other-q", title: "Other Question", status: "input_required", owner: other, updatedAt: 19_000 },
    ];
    const filteredTransport = {
        async start() {},
        async stop() {},
        async listSessions() { return filteredCatalog; },
        async getSession(id) {
            detailCalls.push(id);
            if (id === "s-other-q") {
                return { ...filteredCatalog[1], pendingQuestion: { question: "Not yours?" } };
            }
            return filteredCatalog.find((s) => s.sessionId === id) || null;
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const filteredState = createInitialState({
        mode: "remote",
        sessionOwnerFilter: { all: false, includeMe: true, includeSystem: true, ownerKeys: [] },
    });
    filteredState.auth = { principal: me, authorization: null };
    const filteredStore = createStore(appReducer, filteredState);
    const filteredController = new PilotSwarmUiController({ store: filteredStore, transport: filteredTransport });
    filteredStore.dispatch({ type: "sessions/loaded", sessions: filteredCatalog });
    filteredStore.dispatch({ type: "sessions/selected", sessionId: "s-mine" });
    filteredStore.dispatch({ type: "ui/sessionListVisible", visible: false });

    await filteredController.refreshSessions({ mode: "full" });
    assert.equal(detailCalls.includes("s-other-q"), false, "owner-filtered hidden input_required session must not be fetched");
    assert.equal(filteredStore.getState().sessions.hasWaitingSession, false, "hidden owner's question must not light waiting dot");

    // Part 2: With 400 input_required sessions and sessionListVisible=false, getSession calls stay strictly bounded.
    const bulkCalls = [];
    const now = 50_000;
    const bulkCatalog = [
        { sessionId: "s-active", title: "Active", status: "idle", updatedAt: now + 1000 },
        ...Array.from({ length: 400 }, (_, i) => ({
            sessionId: `s-ir-${String(i).padStart(3, "0")}`,
            title: `Waiting ${i}`,
            status: "input_required",
            updatedAt: now - i,
        })),
    ];
    const bulkTransport = {
        async start() {},
        async stop() {},
        async listSessions() { return bulkCatalog; },
        async getSession(id) {
            bulkCalls.push(id);
            const row = bulkCatalog.find((s) => s.sessionId === id);
            return row ? { ...row, pendingQuestion: null } : null;
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const bulkStore = createStore(appReducer, createInitialState({ mode: "remote" }));
    const bulkController = new PilotSwarmUiController({ store: bulkStore, transport: bulkTransport });
    bulkStore.dispatch({ type: "sessions/loaded", sessions: bulkCatalog });
    bulkStore.dispatch({ type: "sessions/selected", sessionId: "s-active" });
    bulkStore.dispatch({ type: "ui/sessionListVisible", visible: false });

    await bulkController.refreshSessions({ mode: "full" });
    const bgCalls = bulkCalls.filter((id) => id !== "s-active");
    assert.ok(bgCalls.length > 0 && bgCalls.length <= 10, `expected bounded background getSession calls (1..10), got ${bgCalls.length}`);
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

test("PromptComposer shrinks a restored 3-row soft-wrapped draft back to 1 row, skips 0px collapse on 1-row backspace, and invalidates on theme/font/scale change (B3/N3)", async () => {
    const fs = await import("node:fs");
    const vm = await import("node:vm");
    const webAppSource = fs.readFileSync(new URL("../../react/src/web-app.js", import.meta.url), "utf8");
    const start = webAppSource.indexOf("    const fontStyleKey = `${promptState.themeId");
    const end = webAppSource.indexOf("    React.useLayoutEffect(() => {", start);
    assert.ok(start > 0 && end > start, "PromptComposer height measurement block exists");

    let zeroCollapses = 0;
    let computedLineHeight = 20;
    let rawHeightPx = 72;
    const node = {
        clientWidth: 260,
        value: "A very long draft without newlines that soft-wrapped across three lines in the narrow mobile composer.",
        placeholder: "Message…",
        get clientHeight() { return rawHeightPx; },
        get scrollHeight() {
            // At height="0px", browser reports intrinsic content height: 70px when long, 32px when short/empty.
            if (rawHeightPx === 0) return this.value.length > 30 ? 70 : 32;
            return Math.max(rawHeightPx, this.value.length > 30 ? 70 : 32);
        },
        style: {
            set height(v) {
                if (v === "0px") {
                    zeroCollapses += 1;
                    rawHeightPx = 0;
                } else {
                    rawHeightPx = parseInt(v, 10) || 0;
                }
            },
            get height() { return `${rawHeightPx}px`; },
        },
    };

    const promptState = { themeId: "dark", codeFont: "default", touchScale: false };
    const refs = [];
    const ctx = {
        React: {
            useRef: (init) => { const r = { current: init }; refs.push(r); return r; },
            useCallback: (fn) => fn,
        },
        inputRef: { current: node },
        promptState,
        window: {
            getComputedStyle: () => ({
                lineHeight: `${computedLineHeight}px`,
                fontSize: "16px",
                paddingTop: "6px",
                paddingBottom: "6px",
                borderTopWidth: "1px",
                borderBottomWidth: "1px",
            }),
        },
    };
    vm.createContext(ctx);
    vm.runInContext(
        `${webAppSource.slice(start, end)}\nglobalThis.growInput = growInput;\nglobalThis.fontStyleKeyRef = fontStyleKeyRef;`,
        ctx,
    );

    // Step 1: Restored 3-row soft-wrapped draft (72px) is measured first.
    ctx.growInput(true);
    assert.equal(rawHeightPx, 72, "3-row wrapped draft measures to 72px");

    // Step 2 (B3): User replaces draft with "short" (no newlines) -> MUST shrink back to 1 row (34px), NOT stay stuck at 72px!
    node.value = "short";
    ctx.growInput(true);
    assert.equal(rawHeightPx, 34, "shortening wrapped draft to 'short' must shrink back to 1 row");

    // Step 3: Backspacing on 1-row text ("short" -> "shor") skips 0px collapse (zero forced reflows).
    const collapsesBefore = zeroCollapses;
    node.value = "shor";
    ctx.growInput(true);
    assert.equal(zeroCollapses, collapsesBefore, "single-row backspace skips 0px collapse");

    // Step 4 (N3): Clearing input caches empty height; changing theme/font/touchScale invalidates the cache.
    node.value = "";
    ctx.growInput(true);
    const collapsesAfterEmpty = zeroCollapses;
    ctx.growInput(true);
    assert.equal(zeroCollapses, collapsesAfterEmpty, "repeated empty measure hits cache");

    computedLineHeight = 26;
    ctx.fontStyleKeyRef.current = "win95|system|1";
    ctx.growInput(true);
    assert.equal(zeroCollapses, collapsesAfterEmpty + 1, "changing theme/font/touchScale invalidates empty height cache");
});

test("Graphite selected rows and Clay toolbar hover maintain perceptible surface and border contrast without clobbering badges or state hierarchy", async () => {
    const fs = await import("node:fs");
    const { getTheme } = await import("../src/themes/index.js");
    const css = fs.readFileSync(new URL("../../../web/src/index.css", import.meta.url), "utf8");

    const hexToRgb = (hex) => {
        const clean = hex.replace(/^#/, "");
        return [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16));
    };
    const luminance = ([r, g, b]) => {
        const [rs, gs, bs] = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
    };
    const contrast = (a, b) => {
        const la = luminance(hexToRgb(a));
        const lb = luminance(hexToRgb(b));
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const channelDelta = (a, b) => {
        const ra = hexToRgb(a);
        const rb = hexToRgb(b);
        return Math.max(...ra.map((v, idx) => Math.abs(v - rb[idx])));
    };

    const graphite = getTheme("graphite");
    assert.ok(
        channelDelta(graphite.page.modalSelectedBackground, graphite.page.modalBackground) >= 20,
        `Graphite modalSelectedBackground (${graphite.page.modalSelectedBackground}) must step clearly above modalBackground (${graphite.page.modalBackground})`,
    );
    assert.ok(
        channelDelta(graphite.page.modalSelectedBorder, graphite.page.modalBorder) >= 60,
        `Graphite modalSelectedBorder (${graphite.page.modalSelectedBorder}) must step clearly above modalBorder (${graphite.page.modalBorder})`,
    );
    // T-B1: span background clear must be scoped to .ps-modal-list-button, never .ps-list-button (preserves .ps-session-status-dot & .ps-owner-avatar).
    assert.doesNotMatch(
        css,
        /:root\[data-ps-theme="graphite"\]\s+\.ps-list-button\.is-selected\s+\.ps-line\s+span/,
        "Graphite span background clear must not match session rows (.ps-session-status-dot / .ps-owner-avatar)",
    );
    assert.match(
        css,
        /:root\[data-ps-theme="graphite"\]\s+\.ps-modal-list-button\.is-selected\s+\.ps-modal-list-line\s*>\s*span/,
        "Graphite modal picker rows clear inner highlight span background",
    );
    // T-B3 & T-N1: selected session row draws 4-sided inset ring (#787878) with border-color: transparent and keeps >= 4.5:1 muted text contrast (#a3a3a3 on #353535).
    const sessionSelMatch = css.match(/:root\[data-ps-theme="graphite"\]\s+\.ps-session-pane\s+\.ps-session-list-button\.is-selected\s*\{([^}]*)\}/);
    assert.ok(sessionSelMatch, "Graphite selected session row rule exists");
    assert.match(sessionSelMatch[1], /border-color:\s*transparent/);
    assert.match(sessionSelMatch[1], /box-shadow:\s*inset\s+0\s+0\s+0\s+1px\s+#787878/i);
    const sessionBg = sessionSelMatch[1].match(/background:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(sessionBg && contrast("#a3a3a3", sessionBg) >= 4.5, `Graphite muted text #a3a3a3 on selected session row ${sessionBg} must hold >= 4.5:1`);
    const sessionSelHoverBg = css.match(/:root\[data-ps-theme="graphite"\]\s+\.ps-session-pane\s+\.ps-session-list-button\.is-selected:hover\s*\{[^}]*background:\s*(#[0-9a-f]{6})/is)?.[1];
    assert.ok(sessionSelHoverBg && contrast("#a3a3a3", sessionSelHoverBg) >= 4.5, `Graphite muted text #a3a3a3 on selected-hover ${sessionSelHoverBg} must hold >= 4.5:1`);

    // T-B2 & T-N2: Clay Kiln Espresso & Sand header + mobile toolbar + dialog CTA contrast checks.
    const clayHbtnFg = css.match(/--clay-v-hbtn-fg:\s*(#[0-9a-f]{6})/i)?.[1];
    const clayHbtnHoverBg = css.match(/--clay-v-hbtn-hover-bg:\s*(#[0-9a-f]{6})/i)?.[1];
    const clayHbtnActiveBg = css.match(/--clay-v-hbtn-active-bg:\s*(#[0-9a-f]{6})/i)?.[1];
    const clayHbtnActiveFg = css.match(/--clay-v-hbtn-active-fg:\s*(#[0-9a-f]{6})/i)?.[1];
    const clayHbtnActiveHoverBg = css.match(/--clay-v-hbtn-active-hover-bg:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(clayHbtnFg && clayHbtnHoverBg && clayHbtnActiveBg && clayHbtnActiveFg && clayHbtnActiveHoverBg, "Clay Kiln Espresso & Sand header button tokens exist");
    assert.ok(contrast(clayHbtnFg, "#2d241f") >= 7, "Clay header resting button fg holds >= 7:1 on #2d241f");
    assert.ok(contrast(clayHbtnFg, clayHbtnHoverBg) >= 6, "Clay header hover button fg holds >= 6:1");
    assert.ok(contrast(clayHbtnActiveFg, clayHbtnActiveBg) >= 9, "Clay header active button holds >= 9:1");
    assert.ok(contrast(clayHbtnActiveFg, clayHbtnActiveHoverBg) >= 8, "Clay header active:hover holds >= 8:1");
    assert.ok(luminance(hexToRgb(clayHbtnActiveBg)) > luminance(hexToRgb(clayHbtnActiveHoverBg)), "Clay header active:hover steps darker than active");
    const clayCtaBg = css.match(/--clay-d-cta-bg:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(clayCtaBg && contrast("#ffffff", clayCtaBg) >= 4.5, `Clay dialog primary CTA ${clayCtaBg} holds >= 4.5:1 with #ffffff`);
    const clayInputBorder = css.match(/--clay-d-input-border:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(clayInputBorder && contrast(clayInputBorder, "#f6f2eb") >= 3 && contrast(clayInputBorder, "#ffffff") >= 3, "Clay dialog input border holds >= 3:1 against dialog and white field");
    const clayCloseRule = css.match(/\/\* Header close buttons[\s\S]*?\{([^}]*)\}/)?.[1] || "";
    assert.ok(!/min-(?:width|height)\s*:\s*\d/i.test(clayCloseRule), "Clay close button rule must not override 44x44 phone touch target");

    // Font size & line-height parity across Clay and Graphite vs other themes:
    assert.ok(!/:root\[data-ps-theme="(?:clay|graphite)"\]\s+\.ps-chat-panel\s+\.ps-line\s*\{[^}]*(?:font-size:\s*1\.04em|line-height:\s*1\.(?:55|6))/is.test(css), "Clay and Graphite must not inflate .ps-chat-panel .ps-line font-size or line-height");
    const geistFaces = [...css.matchAll(/@font-face\s*\{[^}]*font-family:\s*"PS Geist Mono"[^}]*\}/g)];
    assert.equal(geistFaces.length, 4, "all 4 PS Geist Mono @font-face declarations exist");
    for (const [face] of geistFaces) {
        assert.match(face, /size-adjust:\s*94%/, "PS Geist Mono @font-face normalizes optical glyph size via size-adjust: 94%");
    }
    assert.ok(!/data-ps-theme="clay-[1-4]"/.test(css), "temporary clay-1..4 CSS variants removed after shipping Sage & Bisque as canonical Clay");

    // Option C seamless flush pane splits: non-beveled themes drop outer padding, rounded pane corners, and active-pane focus rings while preserving beveled retro themes.
    assert.match(css, /:root:not\(:where\(\[data-ps-theme="win95"\],\s*\[data-ps-theme="ms-dos"\],\s*\[data-ps-theme="doom"\],\s*\[data-ps-theme="winamp"\]\)\)\s+\.portal-main\s*\{\s*padding:\s*0;/);
    assert.match(css, /:root:not\(:where\(\[data-ps-theme="win95"\],\s*\[data-ps-theme="ms-dos"\],\s*\[data-ps-theme="doom"\],\s*\[data-ps-theme="winamp"\]\)\)\s+:is\(\.ps-panel:not\(\.ps-chat-focus-pane\),\s*\.ps-artifact-pane\)\s*\{[^}]*border-width:\s*0;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/s);
    assert.ok(!/:root\[data-ps-theme="clay"\]\s+\.ps-panel\s*\{[^}]*border-radius:/s.test(css), "Clay .ps-panel has no rounded corners that expose page background");
    const moaCss = fs.readFileSync(new URL("../../../web/src/moa/moa.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(moaCss, /:root\[data-ps-theme="clay"\]\s+\.ps-mobile-focus-header\s*\{[^}]*background:\s*var\(--clay-v-header-bg\);[^}]*border-bottom:\s*var\(--clay-v-header-border\);/s, "Clay mobile MoA/Zen header uses themed glazed-pine banner and terracotta rule");
});

test("Holistic B1 & N1: answered questions retire on equal-version catalog/detail transitions, stubborn rows do not starve clear #5, and 15s overlap skips idle group fetches", async () => {
    const T0 = 1_700_000_000_000;
    // 1. Versioned (v7 -> v8 at equal timestamp) and unversioned (T0 -> T0+1000 at equal list/detail timestamp)
    // across both sessions/deltaLoaded and sessions/loaded retire pendingQuestion cleanly.
    for (const actionType of ["sessions/deltaLoaded", "sessions/loaded"]) {
        let state = createInitialState({ mode: "remote" });
        state = appReducer(state, {
            type: "sessions/loaded",
            sessions: [
                { sessionId: "s-ver", title: "Ver", status: "input_required", statusVersion: 7, updatedAt: T0, pendingQuestion: { question: "Q1?" } },
                { sessionId: "s-ts", title: "Ts", status: "input_required", updatedAt: T0, pendingQuestion: { question: "Q2?" } },
            ],
        });
        assert.equal(state.sessions.hasWaitingSession, true);

        state = appReducer(state, {
            type: actionType,
            sessions: [
                { sessionId: "s-ver", title: "Ver", status: "running", statusVersion: 8, updatedAt: T0 },
                { sessionId: "s-ts", title: "Ts", status: "running", updatedAt: T0 + 1_000 },
            ],
        });
        assert.equal(state.sessions.byId["s-ver"].pendingQuestion, null, `${actionType}: newer statusVersion retires pendingQuestion`);
        assert.equal(state.sessions.byId["s-ts"].pendingQuestion, null, `${actionType}: newer unversioned updatedAt retires pendingQuestion`);
        assert.equal(state.sessions.hasWaitingSession, false);
    }

    // 2. Four stubborn stale-detail rows ahead of a 5th clearable row + 15s watermark overlap on delta ticks.
    let groupCalls = 0;
    const detailCalls = [];
    const catalogRows = [
        { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 20_000 },
        ...[1, 2, 3, 4].map((i) => ({ sessionId: `stub-${i}`, title: `Stub ${i}`, status: "idle", statusVersion: 1, updatedAt: T0 + 1_000 })),
        { sessionId: "clear-5", title: "Clear 5", status: "idle", statusVersion: 1, updatedAt: T0 + 1_000 },
    ];
    const transport = {
        async start() {},
        async stop() {},
        async listSessionsPage({ updatedAfter } = {}) {
            // Simulate real 15s watermark overlap: always returns the newest unchanged row!
            if (updatedAfter) return { sessions: [catalogRows[0]], hasMore: false };
            return { sessions: catalogRows, hasMore: false };
        },
        async listSessionGroups() {
            groupCalls += 1;
            return [{ groupId: "g1", name: "Folder" }];
        },
        async getSession(id) {
            detailCalls.push(id);
            if (id.startsWith("stub-")) {
                // Stale pre-question server read (v1 <= v2): cannot clear, must not loop forever or starve clear-5!
                return { sessionId: id, title: id, status: "running", statusVersion: 1, updatedAt: T0 + 1_000 };
            }
            if (id === "clear-5") {
                return { sessionId: id, title: "Clear 5", status: "running", statusVersion: 3, updatedAt: T0 + 6_000 };
            }
            return catalogRows[0];
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "ui/sessionListVisible", visible: false });
    const controller = new PilotSwarmUiController({ store, transport });
    await controller.refreshSessions({ mode: "full" });
    assert.equal(groupCalls, 1);

    // Seed all 5 background sessions with pendingQuestion at v2, T0+5000, then unversioned live running patch (unproven transition).
    for (const id of ["stub-1", "stub-2", "stub-3", "stub-4", "clear-5"]) {
        store.dispatch({
            type: "sessions/merged",
            session: { sessionId: id, status: "input_required", statusVersion: 2, updatedAt: T0 + 5_000, pendingQuestion: { question: `Ask ${id}?` } },
        });
        store.dispatch({
            type: "sessions/merged",
            session: { sessionId: id, status: "running", updatedAt: T0 + 5_000 },
        });
    }
    assert.equal(store.getState().sessions.byId["clear-5"].pendingQuestion?.question, "Ask clear-5?");

    // Delta tick 1: overlap-only catalog response skips listSessionGroups, checks 4 rows.
    detailCalls.length = 0;
    await controller.refreshSessions({ mode: "delta" });
    assert.equal(groupCalls, 1, "15s watermark overlap with unchanged row must skip listSessionGroups");

    // Delta tick 2: round-robin reaches clear-5 and clears its question!
    await controller.refreshSessions({ mode: "delta" });
    assert.equal(store.getState().sessions.byId["clear-5"].pendingQuestion, null, "5th clearable row is not starved by 4 stubborn rows");

    // Delta tick 3 finishes 2nd retry for the remaining stubborn row, then tick 4 issues 0 redundant stub-* calls!
    await controller.refreshSessions({ mode: "delta" });
    detailCalls.length = 0;
    await controller.refreshSessions({ mode: "delta" });
    assert.deepEqual(detailCalls.filter((id) => id.startsWith("stub-")), [], "stubborn stale rows back off until their catalog stamp changes");
});

test("Holistic B2: stale, null, error, version-only, gone/recreated, and visible-oscillation transitions never suppress real background questions", async () => {
    const T0 = 1_700_000_000_000;
    const responses = new Map();
    const calls = [];
    let catalog = [
        { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 1_000 },
        { sessionId: "fail-1", title: "F1", status: "input_required", statusVersion: 2, updatedAt: T0 + 2_000 },
        { sessionId: "fail-2", title: "F2", status: "input_required", statusVersion: 2, updatedAt: T0 + 2_000 },
        { sessionId: "stale-3", title: "S3", status: "input_required", statusVersion: 12, updatedAt: T0 + 3_000 },
        { sessionId: "null-4", title: "N4", status: "input_required", statusVersion: 5, updatedAt: T0 + 4_000 },
        { sessionId: "valid-5", title: "V5", status: "input_required", statusVersion: 3, updatedAt: T0 + 5_000 },
    ];
    responses.set("fail-1", () => { throw new Error("transient 502"); });
    responses.set("fail-2", () => { throw new Error("transient 502"); });
    // Stale v11 when catalog is already at v12!
    responses.set("stale-3", () => ({ sessionId: "stale-3", title: "S3", status: "input_required", statusVersion: 11, updatedAt: T0 + 2_500 }));
    responses.set("null-4", () => null);
    responses.set("valid-5", () => ({
        sessionId: "valid-5", title: "V5", status: "input_required", statusVersion: 3, updatedAt: T0 + 5_000,
        pendingQuestion: { question: "Fifth row question?" },
    }));

    const transport = {
        async start() {},
        async stop() {},
        async listSessionsPage() { return { sessions: catalog, hasMore: false }; },
        async getSession(id) {
            calls.push(id);
            const fn = responses.get(id);
            return fn ? fn() : { sessionId: id, title: id, status: "idle", statusVersion: 1, updatedAt: T0 + 1_000 };
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    store.dispatch({ type: "ui/sessionListVisible", visible: false });
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/selected", sessionId: "active" });

    // Tick 1: first 4 candidates fail / return stale v11 / return null. None may be marked settled!
    await controller.refreshSessions({ mode: "full" });
    assert.equal(store.getState().sessions.hasWaitingSession, false);

    // Fix server responses for stale-3 (now v12 with question) and null-4 (now v5 without question).
    // Tick 2: round-robin reaches valid-5 AND retries un-settled stale-3 / null-4!
    responses.set("stale-3", () => ({
        sessionId: "stale-3", title: "S3", status: "input_required", statusVersion: 12, updatedAt: T0 + 3_000,
        pendingQuestion: { question: "Recovered from stale v11?" },
    }));
    responses.set("null-4", () => ({
        sessionId: "null-4", title: "N4", status: "input_required", statusVersion: 5, updatedAt: T0 + 4_000,
    }));
    await controller.refreshSessions({ mode: "full" });
    await controller.refreshSessions({ mode: "full" });
    assert.equal(store.getState().sessions.byId["valid-5"].pendingQuestion?.question, "Fifth row question?");
    assert.equal(store.getState().sessions.byId["stale-3"].pendingQuestion?.question, "Recovered from stale v11?");

    // Version-only bump on null-4 at the EXACT same updatedAt (v5 -> v6 at T0+4000) must re-check and hydrate!
    catalog = catalog.map((s) => (s.sessionId === "null-4" ? { ...s, statusVersion: 6 } : s));
    responses.set("null-4", () => ({
        sessionId: "null-4", title: "N4", status: "input_required", statusVersion: 6, updatedAt: T0 + 4_000,
        pendingQuestion: { question: "Same-ms version bump?" },
    }));
    responses.set("fail-1", () => ({ sessionId: "fail-1", title: "F1", status: "input_required", statusVersion: 2, updatedAt: T0 + 2_000 }));
    responses.set("fail-2", () => ({ sessionId: "fail-2", title: "F2", status: "input_required", statusVersion: 2, updatedAt: T0 + 2_000 }));
    await controller.refreshSessions({ mode: "full" });
    assert.equal(store.getState().sessions.byId["null-4"].pendingQuestion?.question, "Same-ms version bump?");

    // Same-ID removal + recreation (fail-1 had no question at v2; gone -> recreated at v2 with question):
    controller.handleSessionGone("fail-1");
    responses.set("fail-1", () => ({
        sessionId: "fail-1", title: "F1", status: "input_required", statusVersion: 2, updatedAt: T0 + 2_000,
        pendingQuestion: { question: "Recreated question?" },
    }));
    await controller.refreshSessions({ mode: "full" });
    assert.equal(store.getState().sessions.byId["fail-1"].pendingQuestion?.question, "Recreated question?");
});

test("Holistic B3 & N3: browser wake preserves forceRefresh=true across interrupted 4401 renewal, and 401 cancels pending reconnect timer", async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const docTarget = new EventTarget();
    docTarget.visibilityState = "visible";
    const winTarget = new EventTarget();
    globalThis.document = docTarget;
    globalThis.window = winTarget;

    try {
        const forceRefreshArgs = [];
        const sockets = [];
        class FakeWS extends EventTarget {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url, protocols) {
                super();
                this.url = url;
                this.protocols = protocols;
                this.readyState = FakeWS.CONNECTING;
                sockets.push(this);
            }
            send() {}
            close() { this.readyState = FakeWS.CLOSED; }
        }

        let tokenMode = "ok-1";
        let unauthCalls = 0;
        const client = new ApiClient({
            apiUrl: "http://example.invalid",
            WebSocketImpl: FakeWS,
            getAccessToken: async ({ forceRefresh } = {}) => {
                forceRefreshArgs.push(Boolean(forceRefresh));
                if (tokenMode === "network-err") {
                    const err = new Error("offline");
                    err.code = "SIGN_IN_NETWORK";
                    throw err;
                }
                if (tokenMode === "401") {
                    const err = new Error("unauthorized");
                    err.status = 401;
                    throw err;
                }
                // Percent-dot JWT shape so canRenew(token) === true (`eyJ...`).
                return `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsIm1vZGUiOiI${forceRefresh ? "m" : "u"}${forceRefreshArgs.length}In0.sig`;
            },
            onUnauthorized: () => { unauthCalls += 1; },
        });

        await client.start();
        const unsub = client.subscribeSession("s-1", () => {});
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(sockets.length, 1);
        sockets[0].readyState = FakeWS.OPEN;
        sockets[0].dispatchEvent(new Event("open"));
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(forceRefreshArgs, [false]);

        // Server rejects socket with 4401 -> triggers ensureSocket(true), which hits SIGN_IN_NETWORK!
        tokenMode = "network-err";
        sockets[0].readyState = FakeWS.CLOSED;
        const close4401 = new Event("close");
        close4401.code = 4401;
        sockets[0].dispatchEvent(close4401);
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(forceRefreshArgs, [false, true], "4401 triggers forced token refresh");
        assert.ok(client.reconnectTimer !== null, "SIGN_IN_NETWORK schedules delayed forced retry");

        // Before the timer fires, network comes back ("online" wake event): MUST preserve forceRefresh=true!
        tokenMode = "ok-2";
        winTarget.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(forceRefreshArgs, [false, true, true], "browser wake must preserve forceRefresh=true from interrupted renewal");
        assert.equal(sockets.length, 2);
        sockets[1].readyState = FakeWS.OPEN;
        sockets[1].dispatchEvent(new Event("open"));
        await new Promise((r) => setTimeout(r, 10));

        // Ordinary network drop after recovery must revert to forceRefresh=false, and 401 must clear timers & pause wake!
        tokenMode = "401";
        sockets[1].readyState = FakeWS.CLOSED;
        const close1006 = new Event("close");
        close1006.code = 1006;
        sockets[1].dispatchEvent(close1006);
        assert.ok(client.reconnectTimer !== null);
        winTarget.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(forceRefreshArgs[3], false, "ordinary wake reconnect uses forceRefresh=false");
        assert.equal(client.authPaused, true, "401 sets authPaused=true");
        assert.equal(client.reconnectTimer, null, "401 clears pending reconnectTimer");
        assert.equal(unauthCalls, 1);

        // Further wake events while authPaused=true do NOT call getAccessToken!
        const lenBefore = forceRefreshArgs.length;
        winTarget.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(forceRefreshArgs.length, lenBefore, "wake while authPaused=true issues zero token calls");

        unsub();
        await client.stop();
    } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
    }
});

test("Holistic B4: 1,000-call run merges in linear single pass, preserves === identity on tail stream, and invalidates on middle-call update", () => {
    const baseState = createInitialState({ mode: "remote" });
    const sessionId = "s-1000";
    const calls = Array.from({ length: 1000 }, (_, i) => ({
        id: `call-${i}`,
        kind: "chat-call",
        role: "activity",
        category: "Tool",
        title: `tool-${i}`,
        text: `tool-${i}`,
        status: "Done",
        body: "ok",
        createdAt: 1_000 + i,
    }));
    const buildState = (chatList) => ({
        ...baseState,
        sessions: {
            ...baseState.sessions,
            activeSessionId: sessionId,
            byId: { [sessionId]: { sessionId, title: "Long Run", status: "running", updatedAt: 5_000 } },
        },
        history: {
            bySessionId: new Map([[sessionId, { events: [], chat: chatList }]]),
        },
    });

    const b1 = selectTranscriptBlocks(buildState([...calls, { id: "m1", role: "assistant", content: "A", streaming: true, createdAt: 9_000 }]));
    const b2 = selectTranscriptBlocks(buildState([...calls, { id: "m1", role: "assistant", content: "AB", streaming: true, createdAt: 9_000 }]));
    const run1 = b1.find((b) => b.type === "chatCallGroup");
    const run2 = b2.find((b) => b.type === "chatCallGroup");
    assert.equal(run1.calls.length, 1000);
    assert.strictEqual(run1, run2, "1,000-call completed run keeps === identity across tail streaming");

    // Mutate middle call #500 -> merged run must invalidate and reflect updated middle call!
    const updatedCalls = calls.slice();
    updatedCalls[500] = { ...updatedCalls[500], status: "Failed", error: "boom" };
    const b3 = selectTranscriptBlocks(buildState([...updatedCalls, { id: "m1", role: "assistant", content: "ABC", streaming: true, createdAt: 9_000 }]));
    const run3 = b3.find((b) => b.type === "chatCallGroup");
    assert.notStrictEqual(run3, run2, "middle-call update invalidates run memo");
    assert.equal(run3.calls.length, 1000);
    assert.match(run3.calls[500].body, /boom/);
});

test("Holistic R2-1: live input_required_started event at 3,000ms survives delayed 2,000ms catalog/detail responses and retires on 4,000ms answer", async () => {
    const T0 = 1_700_000_000_000;
    for (const versioned of [true, false]) {
        let detailPayload = {
            sessionId: "s-live",
            title: "Live",
            status: "running",
            ...(versioned ? { statusVersion: 8 } : {}),
            updatedAt: T0 + 2_000,
        };
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async start() {},
                async stop() {},
                async getSession() { return detailPayload; },
                async getSessionEvents() { return []; },
                subscribeSession: () => () => {},
            },
        });

        // 1. Known running row at v7 / 1,000ms.
        store.dispatch({
            type: "sessions/loaded",
            sessions: [{
                sessionId: "s-live",
                title: "Live",
                status: "running",
                ...(versioned ? { statusVersion: 7 } : {}),
                updatedAt: T0 + 1_000,
            }],
        });

        // 2. Live input_required_started event arrives at 3,000ms (askedAt only; no statusVersion or updatedAt on patch).
        store.dispatch({
            type: "sessions/merged",
            session: {
                sessionId: "s-live",
                status: "input_required",
                pendingQuestion: { question: "Approve live?", askedAt: T0 + 3_000 },
            },
        });
        assert.equal(store.getState().sessions.byId["s-live"].pendingQuestion?.question, "Approve live?");
        assert.equal(store.getState().sessions.hasWaitingSession, true);

        // 3. Delayed pre-event catalog full/delta AND detail at v8 / 2,000ms arrive WITHOUT pendingQuestion: MUST NOT erase!
        for (const actionType of ["sessions/deltaLoaded", "sessions/loaded"]) {
            store.dispatch({
                type: actionType,
                sessions: [{
                    sessionId: "s-live",
                    title: "Live",
                    status: "running",
                    ...(versioned ? { statusVersion: 8 } : {}),
                    updatedAt: T0 + 2_000,
                }],
            });
            assert.equal(store.getState().sessions.byId["s-live"].pendingQuestion?.question, "Approve live?", `${actionType} (${versioned ? "ver" : "unver"}) must keep newer live question`);
        }
        await controller.syncSessionDetail("s-live");
        assert.equal(store.getState().sessions.byId["s-live"].pendingQuestion?.question, "Approve live?", `detail (${versioned ? "ver" : "unver"}) must keep newer live question`);

        // 4. Genuinely newer running update at 4,000ms (> askedAt 3,000ms) retires the question!
        store.dispatch({
            type: "sessions/deltaLoaded",
            sessions: [{
                sessionId: "s-live",
                title: "Live",
                status: "running",
                ...(versioned ? { statusVersion: 10 } : {}),
                updatedAt: T0 + 4_000,
            }],
        });
        assert.equal(store.getState().sessions.byId["s-live"].pendingQuestion, null);
        assert.equal(store.getState().sessions.hasWaitingSession, false);
    }
});

test("Holistic R2-2 & R2-3: equal-version older/conflicting details do not negatively cache, shouldSyncSessionDetail tracks version, and deferred old responses cannot overwrite recreated sessions", async () => {
    const T0 = 1_700_000_000_000;

    // Part A (R2-2): equal-version older timestamp (v12, 2000ms) and conflicting status (v12, 3000ms, running) must NOT suppress question hydration!
    for (const firstDetail of [
        { sessionId: "s-r2", title: "R2", status: "input_required", statusVersion: 12, updatedAt: T0 + 2_000 },
        { sessionId: "s-r2", title: "R2", status: "running", statusVersion: 12, updatedAt: T0 + 3_000 },
        { sessionId: "s-r2", title: "R2", status: "running", statusVersion: 12, updatedAt: T0 + 2_000 },
    ]) {
        let callNum = 0;
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        store.dispatch({ type: "ui/sessionListVisible", visible: false });
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async start() {},
                async stop() {},
                async listSessionsPage() {
                    return {
                        sessions: [
                            { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 9_000 },
                            { sessionId: "s-r2", title: "R2", status: "input_required", statusVersion: 12, updatedAt: T0 + 3_000 },
                        ],
                        hasMore: false,
                    };
                },
                async getSession(id) {
                    if (id !== "s-r2") return { sessionId: id, title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 9_000 };
                    callNum += 1;
                    if (callNum === 1) return firstDetail;
                    return {
                        sessionId: "s-r2",
                        title: "R2",
                        status: "input_required",
                        statusVersion: 12,
                        updatedAt: T0 + 3_000,
                        pendingQuestion: { question: "Hydrated on scan 2?" },
                    };
                },
                async getSessionEvents() { return []; },
                subscribeSession: () => () => {},
            },
        });
        await controller.refreshSessions({ mode: "full" });
        // Before scan 2, opening drawer must still say shouldSyncSessionDetail("s-r2") === true!
        assert.equal(controller.shouldSyncSessionDetail("s-r2"), true, "rejected first detail must not mark visible detail fresh");
        await controller.refreshSessions({ mode: "full" });
        assert.equal(callNum, 2, "rejected first detail must retry on scan 2");
        assert.equal(store.getState().sessions.byId["s-r2"].pendingQuestion?.question, "Hydrated on scan 2?");
    }

    // Version-only bump at same ms triggers visible shouldSyncSessionDetail:
    {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async getSession(id) {
                    return { sessionId: id, title: "Ver", status: "idle", statusVersion: 5, updatedAt: T0 + 4_000 };
                },
            },
        });
        store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s-v", title: "Ver", status: "idle", statusVersion: 5, updatedAt: T0 + 4_000 }] });
        await controller.syncSessionDetail("s-v");
        assert.equal(controller.shouldSyncSessionDetail("s-v"), false);
        store.dispatch({ type: "sessions/deltaLoaded", sessions: [{ sessionId: "s-v", title: "Ver", status: "idle", statusVersion: 6, updatedAt: T0 + 4_000 }] });
        assert.equal(controller.shouldSyncSessionDetail("s-v"), true, "same-ms version bump requires visible detail sync");
    }

    // Part B (R2-3): deferred old detail response across removal + same-ID recreation must NOT overwrite title, evict on late 404, or suppress new question!
    {
        let deferredResolve;
        let deferred404Reject;
        let phase = "defer-success";
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        store.dispatch({ type: "ui/sessionListVisible", visible: false });
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async start() {},
                async stop() {},
                async getSession(id) {
                    if (id === "s-recreate") {
                        if (phase === "defer-success") {
                            return new Promise((res) => { deferredResolve = res; });
                        }
                        if (phase === "defer-404") {
                            return new Promise((_, rej) => { deferred404Reject = rej; });
                        }
                        return {
                            sessionId: "s-recreate",
                            title: "New Incarnation",
                            status: "input_required",
                            statusVersion: 1,
                            updatedAt: T0 + 1_000,
                            pendingQuestion: { question: "New incarnation question?" },
                        };
                    }
                    return null;
                },
            },
        });

        store.dispatch({
            type: "sessions/loaded",
            sessions: [
                { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 9_000 },
                { sessionId: "s-recreate", title: "Old Incarnation", status: "input_required", statusVersion: 1, updatedAt: T0 + 1_000 },
            ],
        });
        store.dispatch({ type: "sessions/selected", sessionId: "active" });

        // Start hidden scan #1 (in-flight on Old Incarnation).
        const inFlightScan = controller.syncPendingQuestionDetails();
        await new Promise((r) => setTimeout(r, 5));

        // Remove and recreate s-recreate with identical ID, version, and timestamp (no remaining goneIds tombstone after full load!).
        controller.handleSessionGone("s-recreate");
        store.dispatch({
            type: "sessions/loaded",
            sessions: [
                { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 9_000 },
                { sessionId: "s-recreate", title: "New Incarnation", status: "input_required", statusVersion: 1, updatedAt: T0 + 1_000 },
            ],
        });

        // Resolve stale Old Incarnation detail (no question, old title) -> MUST be discarded!
        deferredResolve({ sessionId: "s-recreate", title: "Old Incarnation", status: "input_required", statusVersion: 1, updatedAt: T0 + 1_000 });
        await inFlightScan;
        assert.equal(store.getState().sessions.byId["s-recreate"].title, "New Incarnation", "stale incarnation response must not overwrite recreated row");

        // Also test late 404 from an older incarnation -> must NOT evict recreated row!
        phase = "defer-404";
        const inFlight404 = controller.syncSessionDetail("s-recreate");
        await new Promise((r) => setTimeout(r, 5));
        store.dispatch({ type: "sessions/gone", sessionId: "s-recreate" });
        store.dispatch({
            type: "sessions/deltaLoaded",
            sessions: [{ sessionId: "s-recreate", title: "New Incarnation", status: "input_required", statusVersion: 1, updatedAt: T0 + 1_000 }],
        });
        const err404 = new Error("Not found");
        err404.status = 404;
        deferred404Reject(err404);
        await inFlight404;
        assert.ok(store.getState().sessions.byId["s-recreate"], "late 404 from prior incarnation must not evict recreated row");

        // Next hidden scan reads New Incarnation's question!
        phase = "live-new";
        await controller.syncPendingQuestionDetails();
        assert.equal(store.getState().sessions.byId["s-recreate"].pendingQuestion?.question, "New incarnation question?");
    }
});

test("Holistic R2-4: new subscription before wake preserves forceRefresh=true, and subscriptions during 401/4403 authPaused do not bypass pause", async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const docTarget = new EventTarget();
    docTarget.visibilityState = "visible";
    const winTarget = new EventTarget();
    globalThis.document = docTarget;
    globalThis.window = winTarget;

    try {
        const forceArgs = [];
        const sockets = [];
        class FakeWS extends EventTarget {
            static CONNECTING = 0;
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url, protocols) {
                super();
                this.url = url;
                this.protocols = protocols;
                this.readyState = FakeWS.CONNECTING;
                sockets.push(this);
            }
            send() {}
            close() { this.readyState = FakeWS.CLOSED; }
        }

        let mode = "ok";
        const client = new ApiClient({
            apiUrl: "http://example.invalid",
            WebSocketImpl: FakeWS,
            getAccessToken: async ({ forceRefresh } = {}) => {
                forceArgs.push(Boolean(forceRefresh));
                if (mode === "net") {
                    const e = new Error("offline");
                    e.code = "SIGN_IN_NETWORK";
                    throw e;
                }
                if (mode === "401") {
                    const e = new Error("unauth");
                    e.status = 401;
                    throw e;
                }
                return `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsIm4iOiI${forceArgs.length}In0.sig`;
            },
            onUnauthorized() {},
            onForbidden() {},
        });

        await client.start();
        const u1 = client.subscribeSession("s-1", () => {});
        await new Promise((r) => setTimeout(r, 10));
        sockets[0].readyState = FakeWS.OPEN;
        sockets[0].dispatchEvent(new Event("open"));
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(forceArgs, [false]);

        // 4401 -> forced renewal hits SIGN_IN_NETWORK -> pending forced retry.
        mode = "net";
        sockets[0].readyState = FakeWS.CLOSED;
        sockets[0].dispatchEvent(Object.assign(new Event("close"), { code: 4401 }));
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(forceArgs, [false, true]);

        // User switches sessions BEFORE online wake -> announceSubscription calls ensureSocket()!
        // Must inherit pending reconnectForceRefresh=true instead of starting an unforced token read!
        mode = "ok";
        const u2 = client.subscribeSession("s-2", () => {});
        winTarget.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(forceArgs[2], true, "new subscription during pending forced retry must preserve forceRefresh=true");
        sockets[1].readyState = FakeWS.OPEN;
        sockets[1].dispatchEvent(new Event("open"));
        await new Promise((r) => setTimeout(r, 10));

        // 4403 pause -> new subscription while authPaused=true must NOT enter token acquisition!
        sockets[1].readyState = FakeWS.CLOSED;
        sockets[1].dispatchEvent(Object.assign(new Event("close"), { code: 4403, reason: "Forbidden" }));
        assert.equal(client.authPaused, true);
        const before4403Sub = forceArgs.length;
        const u3 = client.subscribeSession("s-3", () => {});
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(forceArgs.length, before4403Sub, "subscribeSession during 4403 authPaused must not request token");

        // Resume + 401 pause -> new subscription during 401 authPaused must also NOT request token!
        mode = "401";
        client.resumeSocket();
        winTarget.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(client.authPaused, true);
        const before401Sub = forceArgs.length;
        const u4 = client.subscribeSession("s-4", () => {});
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(forceArgs.length, before401Sub, "subscribeSession during 401 authPaused must not request token");

        u1(); u2(); u3(); u4();
        await client.stop();
    } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
    }
});

test("Holistic R3-1..R3-4: confirmed equal-value questions, repeated-text iterations, stale question mutations, absent/parent lifetimes, and second-4401 budget", async () => {
    const T0 = 1_700_000_000_000;

    // 1. R3-1: All 4 confirmation paths (catalog equal, catalog + choices, detail equal, detail + choices) upgrade origin to v9
    // so running v10 at the SAME 3,000ms retires the question!
    for (const mode of ["catalog-equal", "catalog-choices", "detail-equal", "detail-choices"]) {
        let currentDetail = null;
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: { async getSession() { return currentDetail; } },
        });
        store.dispatch({
            type: "sessions/loaded",
            sessions: [{ sessionId: "s-c", title: "C", status: "running", statusVersion: 7, updatedAt: T0 + 1_000 }],
        });
        // Live question at 3,000ms.
        const liveQ = { question: "Confirm?", askedAt: T0 + 3_000, allowFreeform: true };
        store.dispatch({
            type: "sessions/merged",
            session: { sessionId: "s-c", status: "input_required", pendingQuestion: liveQ },
        });
        const confirmedQ = mode.endsWith("choices")
            ? { ...liveQ, choices: ["Yes", "No"] }
            : { ...liveQ };
        if (mode.startsWith("catalog")) {
            store.dispatch({
                type: "sessions/deltaLoaded",
                sessions: [{ sessionId: "s-c", title: "C", status: "input_required", statusVersion: 9, updatedAt: T0 + 3_000, pendingQuestion: confirmedQ }],
            });
        } else {
            currentDetail = { sessionId: "s-c", title: "C", status: "input_required", statusVersion: 9, updatedAt: T0 + 3_000, pendingQuestion: confirmedQ };
            await controller.syncSessionDetail("s-c");
        }
        // Answered at v10, SAME timestamp 3,000ms!
        store.dispatch({
            type: "sessions/deltaLoaded",
            sessions: [{ sessionId: "s-c", title: "C", status: "running", statusVersion: 10, updatedAt: T0 + 3_000 }],
        });
        assert.equal(store.getState().sessions.byId["s-c"].pendingQuestion, null, `R3-1 (${mode}): confirmed v9 question retires on running v10 at same timestamp`);
    }

    // R3-1 reverse case: repeated identical question text in iteration 2 at 3,000ms must NOT inherit iteration 1's v7@1,000ms origin!
    {
        let state = createInitialState({ mode: "remote" });
        state = appReducer(state, {
            type: "sessions/loaded",
            sessions: [{
                sessionId: "s-rep", title: "Rep", status: "input_required", statusVersion: 7, updatedAt: T0 + 1_000,
                pendingQuestion: { question: "Retry?", iteration: 1, askedAt: T0 + 1_000 },
            }],
        });
        // Iteration 2 live question with identical text at 3,000ms:
        state = appReducer(state, {
            type: "sessions/merged",
            session: {
                sessionId: "s-rep", status: "input_required",
                pendingQuestion: { question: "Retry?", iteration: 2, askedAt: T0 + 3_000 },
            },
        });
        // Delayed running v8 at 2,000ms arrives -> must NOT erase iteration 2!
        state = appReducer(state, {
            type: "sessions/deltaLoaded",
            sessions: [{ sessionId: "s-rep", title: "Rep", status: "running", statusVersion: 8, updatedAt: T0 + 2_000 }],
        });
        assert.equal(state.sessions.byId["s-rep"].pendingQuestion?.iteration, 2, "R3-1: repeated question text in iteration 2 must survive pre-iteration-2 snapshot");
    }

    // 2. R3-2: Stale detail with obsolete positive question text OR explicit pendingQuestion: null OR wrong sessionId must not mutate!
    {
        let seq = 0;
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        store.dispatch({ type: "ui/sessionListVisible", visible: false });
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async getSession(id) {
                    if (id !== "s-q2") return null;
                    seq += 1;
                    if (seq === 1) {
                        // Older v12@2000ms carrying obsolete question text!
                        return { sessionId: "s-q2", title: "Q2", status: "input_required", statusVersion: 12, updatedAt: T0 + 2_000, pendingQuestion: { question: "OBSOLETE" } };
                    }
                    if (seq === 2) {
                        // Current v12@3000ms carrying real question!
                        return { sessionId: "s-q2", title: "Q2", status: "input_required", statusVersion: 12, updatedAt: T0 + 3_000, pendingQuestion: { question: "CURRENT" } };
                    }
                    if (seq === 3) {
                        // Stale v11 carrying explicit pendingQuestion: null!
                        return { sessionId: "s-q2", title: "Q2", status: "running", statusVersion: 11, updatedAt: T0 + 1_000, pendingQuestion: null };
                    }
                    // Mismatched sessionId!
                    return { sessionId: "wrong-id", title: "Wrong", status: "idle", statusVersion: 99, updatedAt: T0 + 9_000, pendingQuestion: null };
                },
            },
        });
        store.dispatch({
            type: "sessions/loaded",
            sessions: [
                { sessionId: "active", title: "Active", status: "idle", statusVersion: 1, updatedAt: T0 + 9_000 },
                { sessionId: "s-q2", title: "Q2", status: "input_required", statusVersion: 12, updatedAt: T0 + 3_000 },
            ],
        });
        store.dispatch({ type: "sessions/selected", sessionId: "active" });

        await controller.syncPendingQuestionDetails();
        assert.equal(store.getState().sessions.byId["s-q2"].pendingQuestion, undefined, "R3-2: stale v12@2000ms obsolete question must not populate v12@3000ms row");

        await controller.syncPendingQuestionDetails();
        assert.equal(store.getState().sessions.byId["s-q2"].pendingQuestion?.question, "CURRENT", "R3-2: second scan hydrates real question");

        await controller.syncSessionDetail("s-q2");
        assert.equal(store.getState().sessions.byId["s-q2"].pendingQuestion?.question, "CURRENT", "R3-2: stale explicit pendingQuestion: null must not clear live question");

        await controller.syncSessionDetail("s-q2");
        assert.equal(store.getState().sessions.byId["s-q2"].pendingQuestion?.question, "CURRENT", "R3-2: mismatched sessionId response is ignored");
    }

    // 3. R3-3: Absent -> present deferred success/404 discarded, and sessions/gone child eviction preserves parent incarnation!
    {
        let resAbsent, rejAbsent404, resParent;
        let step = "absent-ok";
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async getSession(id) {
                    if (id === "s-abs" && step === "absent-ok") return new Promise((r) => { resAbsent = r; });
                    if (id === "s-abs" && step === "absent-404") return new Promise((_, rj) => { rejAbsent404 = rj; });
                    if (id === "p-surv" && step === "parent-read") return new Promise((r) => { resParent = r; });
                    return null;
                },
            },
        });

        // Start detail read while s-abs is absent, then establish s-abs via catalog before resolving old read!
        const p1 = controller.syncSessionDetail("s-abs");
        const p2Step = async () => {
            step = "absent-404";
            return controller.syncSessionDetail("s-abs");
        };
        const p2 = p2Step();
        await new Promise((r) => setTimeout(r, 5));
        store.dispatch({
            type: "sessions/loaded",
            sessions: [
                { sessionId: "p-surv", title: "Parent", status: "idle", statusVersion: 1, updatedAt: T0 + 2_000 },
                { sessionId: "c-gone", parentSessionId: "p-surv", title: "Child", status: "running", statusVersion: 1, updatedAt: T0 + 2_000 },
                { sessionId: "s-abs", title: "Established Row", status: "idle", statusVersion: 2, updatedAt: T0 + 2_000 },
            ],
        });
        resAbsent({ sessionId: "s-abs", title: "Stale Pre-Row", status: "idle", statusVersion: 2, updatedAt: T0 + 2_000 });
        const e404 = new Error("Not found");
        e404.status = 404;
        rejAbsent404(e404);
        await p1;
        await p2;
        assert.equal(store.getState().sessions.byId["s-abs"]?.title, "Established Row", "R3-3: absent->present discards stale success and late 404");

        // Start in-flight detail read on surviving parent p-surv, evict running child c-gone (clones p-surv in applyActiveDescendantCounts!),
        // and verify p-surv's in-flight detail read STILL SUCCEEDS!
        step = "parent-read";
        const pParent = controller.syncSessionDetail("p-surv");
        await new Promise((r) => setTimeout(r, 5));
        store.dispatch({ type: "sessions/gone", sessionId: "c-gone" });
        resParent({ sessionId: "p-surv", title: "Parent Updated", status: "idle", statusVersion: 2, updatedAt: T0 + 3_000 });
        const parentOutcome = await pParent;
        assert.equal(parentOutcome.accepted, true, "R3-3: child sessions/gone must preserve surviving parent incarnation");
        assert.equal(store.getState().sessions.byId["p-surv"].title, "Parent Updated");
    }

    // 4. R3-4: Subscription-before-wake opens forced replacement socket; if that replacement ALSO receives 4401,
    // canRefresh must be false (using effectiveForce), pausing immediately with 1 onUnauthorized and 0 extra token reads!
    {
        const prevDoc = globalThis.document;
        const prevWin = globalThis.window;
        const docTarget = new EventTarget();
        docTarget.visibilityState = "visible";
        const winTarget = new EventTarget();
        globalThis.document = docTarget;
        globalThis.window = winTarget;
        try {
            const forceArgs = [];
            const sockets = [];
            let unauthCount = 0;
            class FakeWS extends EventTarget {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSED = 3;
                constructor() { super(); this.readyState = FakeWS.CONNECTING; sockets.push(this); }
                send() {}
                close() { this.readyState = FakeWS.CLOSED; }
            }
            let mode = "ok";
            const client = new ApiClient({
                apiUrl: "http://example.invalid",
                WebSocketImpl: FakeWS,
                getAccessToken: async ({ forceRefresh } = {}) => {
                    forceArgs.push(Boolean(forceRefresh));
                    if (mode === "net") { const e = new Error("net"); e.code = "SIGN_IN_NETWORK"; throw e; }
                    return `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsIm4iOiI${forceArgs.length}In0.sig`;
                },
                onUnauthorized() { unauthCount += 1; },
            });
            await client.start();
            const u1 = client.subscribeSession("s-1", () => {});
            await new Promise((r) => setTimeout(r, 10));
            sockets[0].readyState = FakeWS.OPEN;
            sockets[0].dispatchEvent(new Event("open"));
            await new Promise((r) => setTimeout(r, 10));

            // First 4401 -> forced renewal hits SIGN_IN_NETWORK.
            mode = "net";
            sockets[0].readyState = FakeWS.CLOSED;
            sockets[0].dispatchEvent(Object.assign(new Event("close"), { code: 4401 }));
            await new Promise((r) => setTimeout(r, 10));

            // New subscription BEFORE wake opens replacement socket (forced!).
            mode = "ok";
            const u2 = client.subscribeSession("s-2", () => {});
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(sockets.length, 2);
            assert.deepEqual(forceArgs, [false, true, true]);
            sockets[1].readyState = FakeWS.OPEN;
            sockets[1].dispatchEvent(new Event("open"));
            await new Promise((r) => setTimeout(r, 10));

            // Replacement socket ALSO gets 4401 -> must NOT retry a 2nd forced renewal; must pause & notify once!
            sockets[1].readyState = FakeWS.CLOSED;
            sockets[1].dispatchEvent(Object.assign(new Event("close"), { code: 4401 }));
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(forceArgs.length, 3, "R3-4: replacement socket opened via subscription must not spend a second forced renewal on 4401");
            assert.equal(client.authPaused, true);
            assert.equal(unauthCount, 1);

            u1(); u2();
            await client.stop();
        } finally {
            globalThis.document = prevDoc;
            globalThis.window = prevWin;
        }
    }
});

test("Holistic R4-1 & R4-2: rejected stale details preserve wait/result/error/cron fields, and unconfirmed live questions resist pre-question explicit null or earlier-iteration snapshots", async () => {
    const T0 = 1_700_000_000_000;

    // 1. R4-1: Rejected older detail read must NOT synthesize null deletions of waitReason, result, error, or cron fields,
    // while an authoritative newer detail read STILL clears obsolete fields (positive control).
    const r41Cases = [
        {
            name: "waiting",
            row: { sessionId: "s-w", title: "W", status: "waiting", statusVersion: 12, updatedAt: T0 + 3_000, waitReason: "timer 60s" },
            check: (s) => assert.equal(s.waitReason, "timer 60s", "R4-1: waitReason preserved"),
        },
        {
            name: "completed",
            row: { sessionId: "s-c", title: "C", status: "completed", statusVersion: 12, updatedAt: T0 + 3_000, result: "Done!" },
            check: (s) => assert.equal(s.result, "Done!", "R4-1: result preserved"),
        },
        {
            name: "failed",
            row: { sessionId: "s-f", title: "F", status: "failed", statusVersion: 12, updatedAt: T0 + 3_000, error: "Boom" },
            check: (s) => assert.equal(s.error, "Boom", "R4-1: error preserved"),
        },
        {
            name: "cron",
            row: { sessionId: "s-cr", title: "CR", status: "waiting", statusVersion: 12, updatedAt: T0 + 3_000, cronActive: true, cronReason: "poll", cronKind: "interval", cronInterval: 60 },
            check: (s) => {
                assert.equal(s.cronReason, "poll", "R4-1: cronReason preserved");
                assert.equal(s.cronKind, "interval", "R4-1: cronKind preserved");
                assert.equal(s.cronInterval, 60, "R4-1: cronInterval preserved");
            },
        },
    ];
    for (const tc of r41Cases) {
        let detailToReturn = { sessionId: tc.row.sessionId, title: tc.row.title, status: "running", statusVersion: 11, updatedAt: T0 + 2_000 };
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: { async getSession() { return detailToReturn; } },
        });
        store.dispatch({ type: "sessions/loaded", sessions: [tc.row] });
        const staleOutcome = await controller.syncSessionDetail(tc.row.sessionId);
        assert.equal(staleOutcome.accepted, false, `R4-1 (${tc.name}): stale detail rejected`);
        tc.check(store.getState().sessions.byId[tc.row.sessionId]);

        // Positive control on waiting row: authoritative newer v13 running detail DOES clear waitReason!
        if (tc.name === "waiting") {
            detailToReturn = { sessionId: tc.row.sessionId, title: tc.row.title, status: "running", statusVersion: 13, updatedAt: T0 + 4_000 };
            const freshOutcome = await controller.syncSessionDetail(tc.row.sessionId);
            assert.equal(freshOutcome.accepted, true);
            assert.equal(store.getState().sessions.byId[tc.row.sessionId].waitReason, null, "R4-1 positive control: newer detail clears obsolete waitReason");
        }
    }

    // Missing sessionId on detail response is rejected cleanly without polluting freshness caches!
    {
        let calls = 0;
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async getSession() {
                    calls += 1;
                    if (calls === 1) return { title: "No ID", status: "idle", statusVersion: 5, updatedAt: T0 + 1_000 };
                    return { sessionId: "s-noid", title: "Has ID", status: "idle", statusVersion: 5, updatedAt: T0 + 1_000 };
                },
            },
        });
        store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s-noid", title: "Init", status: "idle", statusVersion: 5, updatedAt: T0 + 1_000 }] });
        const first = await controller.syncSessionDetail("s-noid");
        assert.equal(first.accepted, false, "missing sessionId must be rejected");
        assert.equal(controller.shouldSyncSessionDetail("s-noid"), true, "missing sessionId must not populate freshness cache");
        const second = await controller.syncSessionDetail("s-noid");
        assert.equal(second.accepted, true);
        assert.equal(controller.shouldSyncSessionDetail("s-noid"), false, "valid sessionId populates freshness cache");
        assert.equal(store.getState().sessions.byId["s-noid"].title, "Has ID");
    }

    // 2. R4-2: Unconfirmed live question (iteration 2 at 3,000ms on running v7@1,000ms) resists delayed v8@2,000ms
    // across BOTH catalog and detail merges for: omitted question, explicit pendingQuestion: null, and older iteration 1!
    for (const delivery of ["detail", "catalog"]) {
        for (const payloadKind of ["omitted", "explicit-null", "older-iter1"]) {
            let detailResp = null;
            const store = createStore(appReducer, createInitialState({ mode: "remote" }));
            const controller = new PilotSwarmUiController({
                store,
                transport: { async getSession() { return detailResp; } },
            });
            store.dispatch({
                type: "sessions/loaded",
                sessions: [{ sessionId: "s-live", title: "Live", status: "running", statusVersion: 7, updatedAt: T0 + 1_000 }],
            });
            store.dispatch({
                type: "sessions/merged",
                session: {
                    sessionId: "s-live",
                    status: "input_required",
                    pendingQuestion: { question: "Iter 2?", iteration: 2, askedAt: T0 + 3_000, allowFreeform: true },
                },
            });

            const delayedSnap = payloadKind === "omitted"
                ? { sessionId: "s-live", title: "Live", status: "running", statusVersion: 8, updatedAt: T0 + 2_000 }
                : payloadKind === "explicit-null"
                    ? { sessionId: "s-live", title: "Live", status: "running", statusVersion: 8, updatedAt: T0 + 2_000, pendingQuestion: null }
                    : { sessionId: "s-live", title: "Live", status: "input_required", statusVersion: 8, updatedAt: T0 + 2_000, pendingQuestion: { question: "Iter 1?", iteration: 1, askedAt: T0 + 1_000 } };

            if (delivery === "detail") {
                detailResp = delayedSnap;
                await controller.syncSessionDetail("s-live");
            } else {
                store.dispatch({ type: "sessions/deltaLoaded", sessions: [delayedSnap] });
            }

            const afterDelayed = store.getState().sessions.byId["s-live"];
            assert.equal(afterDelayed.status, "input_required", `R4-2 (${delivery}/${payloadKind}): status stays input_required`);
            assert.equal(afterDelayed.pendingQuestion?.question, "Iter 2?", `R4-2 (${delivery}/${payloadKind}): live iteration 2 question survives`);
            assert.equal(afterDelayed.pendingQuestion?.iteration, 2);

            // Valid confirmation at v9@3,000ms, followed by answer at v10@3,000ms (or later v9@4,000ms)!
            store.dispatch({
                type: "sessions/deltaLoaded",
                sessions: [{ sessionId: "s-live", title: "Live", status: "input_required", statusVersion: 9, updatedAt: T0 + 3_000, pendingQuestion: { question: "Iter 2?", iteration: 2 } }],
            });
            store.dispatch({
                type: "sessions/deltaLoaded",
                sessions: [{ sessionId: "s-live", title: "Live", status: "running", statusVersion: 10, updatedAt: T0 + 3_000, pendingQuestion: null }],
            });
            assert.equal(store.getState().sessions.byId["s-live"].pendingQuestion, null, `R4-2 (${delivery}/${payloadKind}): confirmed question retires on v10`);
        }
    }
});

test("UX & Adversarial Swarm fixes: 23-theme MoA/Zen status >= 4.5:1, splitter >= 3.0:1, Option C artifact/admin/Dawn resets, and Clay <=920px dialog & input rules", async () => {
    const { listThemes } = await import("../src/themes/index.js");
    const { themeControlBorder } = await import("../src/themes/control-border.js");
    const fs = await import("node:fs");
    const indexCss = fs.readFileSync(new URL("../../../web/src/index.css", import.meta.url), "utf8");
    const moaCss = fs.readFileSync(new URL("../../../web/src/moa/moa.css", import.meta.url), "utf8");

    const hexToRgb = (hex) => {
        const h = String(hex).trim().replace(/^#/, "");
        if (h.length === 3) return [0, 1, 2].map((i) => parseInt(h[i] + h[i], 16));
        return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    };
    const mixRgb = (a, weightA, b) => a.map((c, i) => c * weightA + b[i] * (1 - weightA));
    const lum = (rgb) => {
        const lin = rgb.map((v) => {
            const s = v / 255;
            return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const ratio = (rgb1, rgb2) => {
        const l1 = lum(rgb1);
        const l2 = lum(rgb2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const themes = listThemes();
    assert.equal(themes.length, 23, "all 23 registered themes audited");
    const beveled = new Set(["win95", "ms-dos", "doom", "winamp"]);

    // 1. Verify MoA desktop (85% surface + 15% fg) and Mobile Zen (84% surface + 16% fg) status ink >= 4.5:1 across all 23 themes.
    assert.equal(
        moaCss.includes(":is(.ps-moa-panel > header, .ps-mobile-focus-header) :is(.ps-mobile-session-status, .ps-mobile-queue) {\n  color: var(--ps-muted);"),
        false,
        "generic --ps-muted override removed from MoA/Zen status & queue",
    );
    const clayZenBg = indexCss.match(/--clay-v-header-bg:[^;]*?(#[0-9a-f]{6})\s*0%/i)?.[1] || "#2d241f";
    const clayZenFg = indexCss.match(/--clay-v-header-muted:\s*(#[0-9a-f]{6})/i)?.[1] || "#cbbdb0";
    const themeStatusOverrides = {
        clay: { moaBg: hexToRgb("#e4dcd0"), moaFg: hexToRgb("#52443b"), zenBg: hexToRgb(clayZenBg), zenFg: hexToRgb(clayZenFg) },
        graphite: { moaBg: hexToRgb("#181818"), moaFg: hexToRgb("#a3a3a3"), zenBg: hexToRgb("#181818"), zenFg: hexToRgb("#a3a3a3") },
        rust: { moaBg: hexToRgb("#2a2522"), moaFg: hexToRgb("#b8aba0"), zenBg: hexToRgb("#2a2522"), zenFg: hexToRgb("#b8aba0") },
        "horizon-dawn": { moaBg: hexToRgb("#152941"), moaFg: hexToRgb("#a9bfd8"), zenBg: hexToRgb("#132842"), zenFg: hexToRgb("#a9bfd8") },
        duroxide: { moaBg: hexToRgb("#252222"), zenBg: hexToRgb("#252222") },
        hearth: { moaBg: hexToRgb("#2b1e15"), zenBg: hexToRgb("#2b1e15") },
        "github-light": { moaBg: hexToRgb("#eaeef2"), zenBg: hexToRgb("#eaeef2") },
    };
    for (const theme of themes) {
        const surface = hexToRgb(theme.palette.surface || theme.palette.background);
        const fg = hexToRgb(theme.palette.foreground);
        if (beveled.has(theme.id)) {
            const mobileChrome = mixRgb(surface, 0.94, fg);
            const deskRest = mixRgb(surface, 0.85, fg);
            assert.ok(ratio(mobileChrome, fg) >= 4.5, `${theme.id}: retro mobile status contrast >= 4.5:1`);
            assert.ok(ratio(deskRest, fg) >= 4.5, `${theme.id}: retro desktop resting status contrast >= 4.5:1`);
            continue;
        }
        const ov = themeStatusOverrides[theme.id] || {};
        const moaBg = ov.moaBg || mixRgb(surface, 0.85, fg);
        const moaFg = ov.moaFg || fg;
        const zenBg = ov.zenBg || mixRgb(surface, 0.84, fg);
        const zenFg = ov.zenFg || fg;
        assert.ok(ratio(moaBg, moaFg) >= 4.5, `${theme.id}: MoA status contrast ${ratio(moaBg, moaFg).toFixed(2)} >= 4.5:1`);
        assert.ok(ratio(zenBg, zenFg) >= 4.5, `${theme.id}: Mobile Zen status contrast ${ratio(zenBg, zenFg).toFixed(2)} >= 4.5:1`);

        // 2. Verify resting control-border splitter contrast >= 3.0:1 against surface across all 19 non-beveled themes.
        const ctrlHex = themeControlBorder(theme) || theme.palette.border || theme.palette.gray;
        const ctrlRatio = ratio(surface, hexToRgb(ctrlHex));
        assert.ok(ctrlRatio >= 3.0, `${theme.id}: --ps-control-border (${ctrlHex}) vs surface contrast ${ctrlRatio.toFixed(2)} >= 3.0:1`);
    }

    // 3. Verify CSS rules cover .ps-artifact-pane, .ps-admin-console, Horizon Dawn focus frame, splitters, and Clay <=920px dialogs/inputs.
    assert.match(indexCss, /:is\(\.ps-panel:not\(\.ps-chat-focus-pane\), \.ps-artifact-pane\)/);
    assert.match(indexCss, /\.ps-admin-console\s*\{\s*margin:\s*0;\s*border-width:\s*0;/);
    assert.match(indexCss, /:root\[data-ps-theme="horizon-dawn"\] \.ps-workspace-grid \.ps-panel\.is-focused:not\(\.ps-chat-focus-pane\)/);
    assert.match(indexCss, /\.ps-workspace-grid :is\(\.ps-column-resizer, \.ps-row-resizer\)\s*\{\s*background:\s*var\(--ps-control-border/);
    assert.match(indexCss, /\.ps-workspace-grid :is\(\.ps-column-resizer, \.ps-row-resizer\)::before\s*\{\s*content:\s*none;/);
    assert.match(moaCss, /@container moa-panel \(min-width: 640\.02px\)\s*\{\s*\.ps-moa-workspace:not\(\.is-mobile\) \.ps-moa-panel > header\s*\{\s*flex-wrap:\s*nowrap;/);
    assert.match(moaCss, /var\(--ps-control-border, var\(--ps-border\)\) 1px, var\(--ps-control-border, var\(--ps-border\)\) 2px/);
    assert.match(indexCss, /:root\[data-ps-theme="clay"\] \.ps-modal:not\(\.is-sheet\) > \.ps-modal-header,\s*\n\s*:root\[data-ps-theme="clay"\] :is\(\.ps-share-modal, \.ps-link-modal\) > \.ps-share-modal-head/);
    for (const sel of [".ps-agent-picker-search", ".ps-admin-add__field input", ".ps-modal :is(.ps-wh-input, .ps-wh-select, .ps-wh-textarea)", ".ps-link-input", ".ps-sandbox-field :is(input, select, textarea)"]) {
        assert.ok(indexCss.includes(sel), `Clay >=3:1 dialog input border rule covers ${sel}`);
    }
    assert.ok(!/\.ps-chat-panel\s+\.ps-panel-bottom-sticky\s*\{\s*box-shadow:\s*0\s+-10px/s.test(indexCss), "no unconditional upward drop-shadow smudge on .ps-panel-bottom-sticky");
    assert.match(indexCss, /:root\[data-ps-theme="clay"\]\s+\.ps-panel-bottom-sticky:not\(:empty\)\s*\{\s*background:\s*#f3eee6;\s*border-top-color:\s*var\(--clay-v-panel-border\);/, "Clay keeps the visible bottom LLM status strip in warm travertine when active and transparent when empty");
});

test("Inline queue/steer receipts (○ -> ✓ -> ↪ -> ✓✓), statusSeq ephemeral timers, and Clay Kiln Espresso & Sand palette", async () => {
    const fs = await import("node:fs");
    const { getTheme } = await import("../src/themes/index.js");
    const { describeChatMessageHeader, selectOutboxOverlayBlocks } = await import("../src/selectors.js");

    // 1. Receipt state progression: ○ (pending) -> single green ✓ (queued/durable) -> ↪ (steering) -> double green ✓✓ (sent)
    const pendingHdr = describeChatMessageHeader({ role: "user", pendingPhase: "pending", createdAt: 1_000 });
    assert.equal(pendingHdr.glyph, "○");
    assert.equal(pendingHdr.glyphColor, "gray");
    assert.match(pendingHdr.glyphTitle, /Queued locally/);

    const queuedHdr = describeChatMessageHeader({ role: "user", pendingPhase: "queued", createdAt: 1_000 });
    assert.equal(queuedHdr.glyph, "✓");
    assert.equal(queuedHdr.glyphColor, "green");
    assert.match(queuedHdr.glyphTitle, /Durable/);

    const steeringHdr = describeChatMessageHeader({ role: "user", pendingPhase: "steering", createdAt: 1_000 });
    assert.equal(steeringHdr.glyph, "↪");
    assert.equal(steeringHdr.glyphColor, "cyan");

    const sentHdr = describeChatMessageHeader({ role: "user", createdAt: 1_000 });
    assert.equal(sentHdr.glyph, "✓✓");
    assert.equal(sentHdr.glyphColor, "green");
    assert.match(sentHdr.glyphTitle, /Delivered to LLM/);

    // 2. selectOutboxOverlayBlocks sets canSteer (queued + acceptsTurnControl + steering enabled) and canCancel (pending/queued).
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport: {} });
    store.dispatch({
        type: "sessions/loaded",
        sessions: [{ sessionId: "s-1", title: "Chat", status: "running", acceptsTurnControl: true, updatedAt: 1_000 }],
    });
    store.dispatch({ type: "sessions/selected", sessionId: "s-1" });
    store.dispatch({ type: "turnControl/steering", enabled: true });
    controller.setSessionOutboxItems("s-1", [
        controller.buildOutboxItem("first local", "pending"),
        controller.buildOutboxItem("second durable", "queued"),
    ]);
    let state = store.getState();
    const outbox = selectOutboxOverlayBlocks(state, 80);
    assert.equal(outbox.blocks.length, 2);
    assert.equal(outbox.blocks[0].canSteer, false, "pending item cannot steer until durable");
    assert.equal(outbox.blocks[0].canCancel, true, "pending item can cancel");
    assert.equal(outbox.blocks[1].canSteer, true, "durable queued item can steer while running");
    assert.equal(outbox.blocks[1].canCancel, true, "durable queued item can cancel");

    // 3. ui/status increments statusSeq on identical repeated messages so ephemeral 3.2s timers re-arm.
    const seq0 = state.ui.statusSeq || 0;
    state = appReducer(state, { type: "ui/status", text: "Steer accepted" });
    const seq1 = state.ui.statusSeq;
    state = appReducer(state, { type: "ui/status", text: "Steer accepted" });
    const seq2 = state.ui.statusSeq;
    assert.ok(seq1 > seq0 && seq2 > seq1, "repeated ui/status text bumps statusSeq");

    // 4. Clay theme uses Kiln Espresso & Sand (zero green chrome; green reserved strictly for semantic success).
    const clay = getTheme("clay");
    assert.equal(clay.palette.surface, "#fcfaf6");
    assert.equal(clay.page.modalSelectedBorder, "#8c4627");
    assert.equal(clay.palette.promptCursorBackground, "#8c4627");
    assert.equal(clay.palette.green, "#266d42");
    const indexCss = fs.readFileSync(new URL("../../../web/src/index.css", import.meta.url), "utf8");
    const appJsx = fs.readFileSync(new URL("../../../web/src/App.jsx", import.meta.url), "utf8");
    const webAppJs = fs.readFileSync(new URL("../../react/src/web-app.js", import.meta.url), "utf8");
    const adminProvidersJs = fs.readFileSync(new URL("../../react/src/admin-model-providers.js", import.meta.url), "utf8");
    assert.match(adminProvidersJs, /providers\.error\s*\|\|\s*\(providers\.mutation\?\.error\s*&&\s*!sheetOpen\)/, "extracted AdminModelProvidersSection preserves sheetOpen mutation error suppression");
    assert.match(indexCss, /:root\[data-ps-theme="clay"\]\s+\.ps-chat-panel\s+\.ps-queued-item\.is-pending\s*\{\s*border-style:\s*dashed;/, "only .is-pending is dashed in Clay");
    assert.doesNotMatch(indexCss, /\.ps-queued-item\.is-queued\s*\{[^}]*dashed/, "durable .is-queued is solid, never dashed");
    assert.match(webAppJs, /data-testid":\s*"jump-to-latest"/, "ScrollLinesPanel renders jump-to-latest button");
    assert.match(webAppJs, /ps-control-steer-glyph/, "TurnControlItem renders Option B steer receipt glyph");
    assert.match(appJsx, /EPHEMERAL_MOBILE_STATUS_MS\s*=\s*3_200/, "App.jsx auto-dismisses routine mobile status confirmations after 3.2s");

    // 5. Final Opus 5.6 review guards:
    // - canSteer turns false while a steer request is already sending (one steer at a time)
    const sendingState = {
        ...state,
        turnControl: {
            bySessionId: {
                s1: { steer: { requestId: "req-1", kind: "steer", text: "in flight", phase: "sending" } },
            },
        },
    };
    assert.equal(selectOutboxOverlayBlocks(sendingState, 80).blocks[1].canSteer, false, "canSteer pauses while another steer is in flight");
    // - nested action buttons inside .ps-queued-item are not swallowed by row Enter/Space handler
    assert.match(webAppJs, /if\s*\(event\.target\s*!==\s*event\.currentTarget\)\s*return;/, "OutboxStrip row keydown ignores nested button targets");
    // - useScrollSync only advances prevScrollTop on downward movement when ignoring non-upward events
    assert.match(webAppJs, /if\s*\(node\.scrollTop\s*>\s*prevTop\)\s*userScrollRef\.current\.prevScrollTop\s*=\s*node\.scrollTop;/, "slow sub-pixel upward scroll accumulates to unpin");
    // - non-beveled .ps-session-list rule sets padding-top + padding-inline without clobbering padding-bottom (--ps-list-tail)
    assert.doesNotMatch(indexCss, /\.ps-session-pane\s*>\s*\.ps-panel-body\s*>\s*\.ps-session-list\s*\{[^}]*\bpadding\s*:/, "non-beveled session-list rule preserves padding-bottom tail");
    // - isStickyPortalStatus keeps unconfirmed/HTTP 4xx-5xx/not delivered/not deleted/not supported sticky
    const stickyReMatch = appJsx.match(/export function isStickyPortalStatus\(text\)\s*\{\s*if \(!text\) return false;\s*return (\/.+\/i)\.test\(text\);/);
    assert.ok(stickyReMatch, "isStickyPortalStatus regex present");
    const stickyRe = eval(stickyReMatch[1]);
    for (const msg of [
        "Steer unconfirmed: HTTP 503. Retry sends it again",
        "The Workflow was not deleted: HTTP 409",
        "Not delivered: Session queue was full (full)",
        "Service Unavailable",
        "Steer is not supported by this transport",
    ]) {
        assert.equal(stickyRe.test(msg), true, `expected sticky status for: ${msg}`);
    }
    for (const msg of ["Steer accepted", "Copied session ID", "Cancelled queued message"]) {
        assert.equal(stickyRe.test(msg), false, `expected ephemeral status for: ${msg}`);
    }
});

test("a detail with a version against a list row without one: refused when older, taken at the same time and when newer", async () => {
    const T0 = 1_700_000_000_000;
    for (const [order, updatedAt, taken] of [["older", T0 - 1, false], ["equal", T0, true], ["newer", T0 + 1, true]]) {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({ store, transport: {
            async start() {},
            async stop() {},
            getSession: async (sessionId) => ({ sessionId, status: "error", error: "upstream 502 (retry 1/3 in 15s)", statusVersion: 10, updatedAt }),
            getSessionEvents: async () => [],
            subscribeSession: () => () => {},
        } });
        store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s-row", title: "Row", status: "idle", updatedAt: T0 }] });
        const { accepted } = await controller.syncSessionDetail("s-row");
        const { status, error } = store.getState().sessions.byId["s-row"];
        assert.deepEqual({ accepted, status, error }, taken
            ? { accepted: true, status: "error", error: "upstream 502 (retry 1/3 in 15s)" }
            : { accepted: false, status: "idle", error: undefined }, order);
    }
});

test("a detail of the same time without the question keeps a live question; a newer one retires it", async () => {
    const T0 = 1_700_000_000_000;
    for (const [order, updatedAt, kept] of [["equal", T0 + 2, true], ["newer", T0 + 3, false]]) {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({ store, transport: {
            async start() {},
            async stop() {},
            getSession: async (sessionId) => ({ sessionId, status: "running", statusVersion: 10, updatedAt }),
            getSessionEvents: async () => [],
            subscribeSession: () => () => {},
        } });
        store.dispatch({ type: "sessions/loaded", sessions: [{ sessionId: "s-ask", title: "Ask", status: "running", updatedAt: T0 }] });
        // The question comes live at T0 + 1; then the list row says so at T0 + 2, without a version.
        store.dispatch({ type: "sessions/merged", session: { sessionId: "s-ask", status: "input_required", pendingQuestion: { question: "Which one?", askedAt: T0 + 1, iteration: 4 } } });
        store.dispatch({ type: "sessions/merged", session: { sessionId: "s-ask", status: "input_required", updatedAt: T0 + 2 } });
        await controller.syncSessionDetail("s-ask");
        const { status, pendingQuestion } = store.getState().sessions.byId["s-ask"];
        assert.deepEqual([status, pendingQuestion?.question], kept ? ["input_required", "Which one?"] : ["running", undefined], order);
    }
});
