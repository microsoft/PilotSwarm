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

    // Background session answers and returns to running: server wire detail
    // omits pendingQuestion and advances updatedAt/statusVersion, so base
    // buildSessionMergePatch clears the stale pendingQuestion naturally.
    detailCalls.length = 0;
    catalog = catalog.map((s) => (s.sessionId === "s-bg-q" ? { ...s, status: "running", updatedAt: 30_000 } : s));
    detailsById["s-bg-q"] = {
        sessionId: "s-bg-q",
        title: "BG Question",
        status: "running",
        statusVersion: 2,
        updatedAt: 31_000,
    };
    await controller.refreshSessions({ mode: "full" });
    assert.equal(detailCalls.includes("s-bg-q"), true, "answered background session syncs detail to clear stale pendingQuestion");
    assert.equal(detailCalls.includes("s-bg-run"), false, "unrelated running session still skipped");
    assert.equal(store.getState().sessions.hasWaitingSession, false, "hasWaitingSession clears once newer running detail omits pendingQuestion");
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
    assert.match(css, /\.portal-header-kicker\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*max-width:\s*44%;/s);
    assert.match(css, /\.portal-header-name,\s*\.portal-header-identity\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    assert.match(css, /\.portal-header-email\s*\{\s*display:\s*none;\s*\}/s);
    assert.match(css, /\.portal-header-user\s+\.portal-header-version\s*\{\s*display:\s*none;\s*\}/s);
    assert.match(css, /:root\[data-ps-theme="horizon-dawn"\]\s+\.portal-header\s*\{[^}]*min-height:\s*49px;/s);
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

    // T-B2 & T-N2: Clay toolbar monotonic brightness ladder: header (#efede4) > hover (#dfd8c7) > active (#d6ceba) > active:hover (#cbc2ac).
    const clayHoverBg = css.match(/:root\[data-ps-theme="clay"\]\s+\.ps-toolbar-button:hover:not\(:disabled\)\s*\{[^}]*background:\s*(#[0-9a-f]{6})/is)?.[1];
    const clayActiveBg = css.match(/:root\[data-ps-theme="clay"\]\s+\.ps-toolbar-button\.is-active\s*\{[^}]*background:\s*(#[0-9a-f]{6})/is)?.[1];
    const clayActiveHoverBg = css.match(/:root\[data-ps-theme="clay"\]\s+\.ps-toolbar-button\.is-active:hover:not\(:disabled\)\s*\{[^}]*background:\s*(#[0-9a-f]{6})/is)?.[1];
    assert.ok(clayHoverBg && clayActiveBg && clayActiveHoverBg, "Clay toolbar hover, active, and active:hover backgrounds exist");
    assert.ok(luminance(hexToRgb("#efede4")) > luminance(hexToRgb(clayHoverBg)), "Clay hover is darker than #efede4 header");
    assert.ok(channelDelta("#efede4", clayHoverBg) >= 20, "Clay hover steps >= 20 RGB levels from #efede4 header");
    assert.ok(luminance(hexToRgb(clayHoverBg)) > luminance(hexToRgb(clayActiveBg)), "Clay active is darker than plain hover");
    assert.ok(luminance(hexToRgb(clayActiveBg)) > luminance(hexToRgb(clayActiveHoverBg)), "Clay active:hover is darker than active");
});

