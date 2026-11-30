import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
} from "../src/index.js";

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

test("cold boot renders page 1 + deep-linked session before page 2 finishes and preserves listingSeen until full load", async () => {
    const page2Gate = deferred();
    const pageCalls = [];
    const loadedHistories = [];

    const page1Sessions = [
        { sessionId: "s-1", title: "Session 1", status: "idle", updatedAt: 10_000 },
        { sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 9_000 },
    ];
    const page2Sessions = [
        { sessionId: "s-3", title: "Session 3", status: "idle", updatedAt: 8_000 },
        { sessionId: "s-deep", title: "Deep Linked", status: "idle", updatedAt: 7_000 },
    ];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionsPage({ cursor, systemFilter }) {
            pageCalls.push({ cursor, systemFilter });
            if (systemFilter === "only") {
                return { sessions: [], hasMore: false, nextCursor: null };
            }
            if (!cursor) {
                return {
                    sessions: page1Sessions,
                    hasMore: true,
                    nextCursor: { updatedAt: 9_000, sessionId: "s-2" },
                };
            }
            await page2Gate.promise;
            return { sessions: page2Sessions, hasMore: false, nextCursor: null };
        },
        async getSession(id) {
            if (id === "s-deep") return { sessionId: "s-deep", title: "Deep Linked", status: "idle", updatedAt: 7_000 };
            return null;
        },
        async getSessionEvents(id) {
            loadedHistories.push(id);
            return [];
        },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/navigationIntent", sessionId: "s-deep" });

    // refreshSessions returns once page 1 + deep-linked session are seeded and loaded,
    // WITHOUT blocking on page 2!
    await controller.refreshSessions();

    const midState = store.getState();
    assert.equal(midState.sessions.activeSessionId, "s-deep", "deep-linked session should be active immediately");
    assert.ok(midState.sessions.byId["s-1"], "page 1 session seeded");
    assert.ok(midState.sessions.byId["s-deep"], "deep-linked session seeded");
    assert.equal(midState.sessions.listingSeen, false, "listingSeen must stay false until all pages complete");
    assert.ok(loadedHistories.includes("s-deep"), "deep-linked session history started loading immediately");

    // Release page 2 and await background drain.
    page2Gate.resolve();
    await controller._catalogBackfillPromise;

    const finalState = store.getState();
    assert.equal(finalState.sessions.listingSeen, true, "listingSeen flips true once all pages complete");
    assert.ok(finalState.sessions.byId["s-3"], "page 2 session merged");
});

test("incremental updatedAfter delta sync upserts changes, prunes deletedAt rows, and runs full reconciliation on tick 6", async () => {
    const calls = [];
    let tickMode = "init";
    const transport = {
        async start() {},
        async stop() {},
        async listSessionsPage(opts) {
            calls.push(opts);
            if (opts.systemFilter === "only") {
                return { sessions: [], hasMore: false, nextCursor: null };
            }
            if (opts.updatedAfter != null) {
                if (tickMode === "delta-update-and-delete") {
                    return {
                        sessions: [
                            { sessionId: "s-1", title: "Session 1 Updated", status: "running", updatedAt: 25_000 },
                            { sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 24_000, deletedAt: 24_000 },
                            { sessionId: "s-new", title: "Session New", status: "idle", updatedAt: 26_000 },
                        ],
                        hasMore: false,
                        nextCursor: null,
                    };
                }
                return { sessions: [], hasMore: false, nextCursor: null };
            }
            // Full catalog fetch
            if (tickMode === "full-reconcile-revoked") {
                return {
                    sessions: [
                        { sessionId: "s-1", title: "Session 1 Updated", status: "idle", updatedAt: 25_000 },
                    ],
                    hasMore: false,
                    nextCursor: null,
                };
            }
            return {
                sessions: [
                    { sessionId: "s-1", title: "Session 1", status: "idle", updatedAt: 20_000 },
                    { sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 19_000 },
                ],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession() { return null; },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });

    // Initial full load.
    await controller.refreshSessions();
    assert.equal(store.getState().sessions.listingSeen, true);
    assert.ok(store.getState().sessions.byId["s-1"]);
    assert.ok(store.getState().sessions.byId["s-2"]);

    // Delta poll (ticks 1..5): sends updatedAfter (15s overlap) + includeDeleted: true
    // and also refreshes session groups in parallel.
    calls.length = 0;
    tickMode = "delta-update-and-delete";
    await controller.pollCatalogTick();
    assert.ok(calls.length >= 2);
    assert.ok(calls.every((c) => c.includeDeleted === true && Number.isFinite(c.updatedAfter) && c.updatedAfter === 5_000));

    const afterDelta = store.getState();
    assert.equal(afterDelta.sessions.byId["s-1"]?.title, "Session 1 Updated");
    assert.equal(afterDelta.sessions.byId["s-2"], undefined, "deletedAt row must be evicted on delta sync");
    assert.ok(afterDelta.sessions.byId["s-new"], "new row must be added on delta sync");

    // Ticks 2..5 stay incremental; tick 6 performs full reconciliation (no updatedAfter) to drop revoked shares.
    tickMode = "delta-quiet";
    for (let t = 2; t <= 5; t += 1) {
        calls.length = 0;
        await controller.pollCatalogTick();
        assert.ok(calls.every((c) => Number.isFinite(c.updatedAfter)), `tick ${t} must be delta`);
    }

    calls.length = 0;
    tickMode = "full-reconcile-revoked";
    await controller.pollCatalogTick(); // tick 6
    assert.ok(calls.every((c) => c.updatedAfter == null), "tick 6 must run full reconciliation without updatedAfter");
    assert.equal(store.getState().sessions.byId["s-new"], undefined, "revoked share absent from full catalog must be pruned on tick 6");
});

test("visibility pause skips hidden catalog polls and steady-state idle poll skips redundant getSession/getSessionEvents", async () => {
    let pageFetches = 0;
    let detailFetches = [];
    let eventFetches = [];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionsPage({ systemFilter, updatedAfter }) {
            pageFetches += 1;
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (updatedAfter != null) return { sessions: [], hasMore: false, nextCursor: null };
            return {
                sessions: [
                    { sessionId: "s-idle-1", title: "Idle 1", status: "idle", updatedAt: 50_000 },
                    { sessionId: "s-idle-2", title: "Idle 2", status: "idle", updatedAt: 49_000 },
                    { sessionId: "s-running", title: "Running", status: "running", updatedAt: 48_000 },
                ],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession(id) {
            detailFetches.push(id);
            return { sessionId: id, title: id, status: id === "s-running" ? "running" : "idle", updatedAt: 50_000 };
        },
        async getSessionEvents(id) {
            eventFetches.push(id);
            return [];
        },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    await controller.refreshSessions();

    // Select s-idle-1 explicitly, mark its history loaded, detail-sync idle rows, and attach live WS.
    store.dispatch({ type: "sessions/selected", sessionId: "s-idle-1" });
    store.dispatch({
        type: "history/set",
        sessionId: "s-idle-1",
        history: { chat: [], activity: [], events: [], lastSeq: 0 },
    });
    await controller.syncSessionDetail("s-idle-1");
    await controller.syncSessionDetail("s-idle-2");
    controller.attachActiveSession("s-idle-1");
    await Promise.resolve();
    detailFetches = [];
    eventFetches = [];

    // Steady-state delta poll while visible:
    // - s-idle-1 is idle + unchanged updatedAt + WS subscribed -> skip getSession and skip getSessionEvents!
    // - s-idle-2 is idle + unchanged updatedAt -> skip getSession!
    // - s-running is running -> DO fetch detail!
    await controller.pollCatalogTick();
    assert.deepEqual(eventFetches, [], "live WS-subscribed session must not re-poll getSessionEvents on steady-state tick");
    assert.ok(!detailFetches.includes("s-idle-1"), "unchanged idle active session must skip getSession");
    assert.ok(!detailFetches.includes("s-idle-2"), "unchanged idle sidebar row must skip getSession");
    assert.ok(detailFetches.includes("s-running"), "running sidebar row must still refresh detail");

    // Simulate hidden browser tab: pollCatalogTick must skip completely.
    const prevDocument = globalThis.document;
    try {
        globalThis.document = { visibilityState: "hidden" };
        const before = pageFetches;
        await controller.pollCatalogTick();
        assert.equal(pageFetches, before, "hidden tab must skip catalog poll completely");
    } finally {
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    }
});

test("transport without listSessionsPage falls back cleanly to listSessions()", async () => {
    let legacyCalls = 0;
    const transport = {
        async listSessions() {
            legacyCalls += 1;
            return [{ sessionId: "legacy-1", title: "Legacy", status: "idle", updatedAt: 1000 }];
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };
    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    await controller.refreshSessions();
    assert.equal(legacyCalls, 1);
    assert.ok(store.getState().sessions.byId["legacy-1"]);
});

test("C-A1: in-flight cold-boot backfill survives competing pollCatalogTick and user refreshSessions calls", async () => {
    const page2Gate = deferred();
    let page2Calls = 0;
    let groupCalls = 0;

    const page1Sessions = [
        { sessionId: "s-1", title: "Session 1", status: "idle", updatedAt: 10_000 },
        { sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 9_000 },
    ];
    const page2Sessions = [
        { sessionId: "s-3", title: "Session 3", status: "idle", updatedAt: 8_000 },
        { sessionId: "s-4", title: "Session 4", status: "idle", updatedAt: 7_000 },
    ];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionGroups() {
            groupCalls += 1;
            return [{ groupId: "g-1", title: "Folder 1" }];
        },
        async listSessionsPage({ cursor, systemFilter }) {
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (!cursor) {
                return {
                    sessions: page1Sessions,
                    hasMore: true,
                    nextCursor: { updatedAt: 9_000, sessionId: "s-2" },
                };
            }
            page2Calls += 1;
            await page2Gate.promise;
            return { sessions: page2Sessions, hasMore: false, nextCursor: null };
        },
        async getSession() { return null; },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });

    // 1. Cold boot returns after page 1 while page 2 is held.
    await controller.refreshSessions();
    assert.equal(store.getState().sessions.listingSeen, false);
    assert.ok(controller._catalogBackfillPromise, "backfill should be in flight");

    // 2. While page 2 is still in flight, a periodic tick and a user auto-refresh
    //    arrive, plus a brand-new session is merged locally.
    await controller.pollCatalogTick();
    store.dispatch({
        type: "sessions/merged",
        session: { sessionId: "s-created-mid-boot", title: "Created Mid Boot", status: "running", updatedAt: 11_000 },
    });
    await controller.refreshSessions({ mode: "auto" });

    // Backfill must NOT have been cancelled or restarted.
    assert.equal(page2Calls, 1, "background backfill must not be restarted by competing refreshes");
    assert.ok(controller._catalogBackfillPromise, "original backfill must remain in flight");

    // 3. Release page 2 and await backfill completion.
    const backfill = controller._catalogBackfillPromise;
    page2Gate.resolve();
    await backfill;

    const finalState = store.getState();
    assert.equal(controller._catalogBackfillPromise, null, "backfill handle cleared on completion");
    assert.equal(finalState.sessions.listingSeen, true, "listingSeen must flip true deterministically");
    assert.ok(finalState.sessions.byId["s-3"], "page 2 session s-3 must be present");
    assert.ok(finalState.sessions.byId["s-4"], "page 2 session s-4 must be present");
    assert.ok(finalState.sessions.byId["s-created-mid-boot"], "session created mid-backfill must be preserved");
    assert.ok(groupCalls >= 1);
});

test("I-A2: initialPageSeed followed by full sessions/loaded yields identical orderById to direct sessions/loaded", () => {
    const allSessions = Array.from({ length: 8 }, (_, idx) => ({
        sessionId: `s-${idx}`,
        title: `Session ${idx}`,
        status: "idle",
        createdAt: (idx + 1) * 1000,
        updatedAt: (idx + 1) * 1000,
    }));
    // Page 1 is the newest 4 sessions (s-7..s-4); full load has s-7..s-0.
    const descSessions = [...allSessions].reverse();
    const page1 = descSessions.slice(0, 4);

    const directState = appReducer(createInitialState({ mode: "remote" }), {
        type: "sessions/loaded",
        sessions: descSessions,
    });

    let seededState = createInitialState({ mode: "remote" });
    seededState = appReducer(seededState, {
        type: "sessions/initialPageSeed",
        sessions: page1,
    });
    assert.equal(seededState.sessions.listingSeen, false);
    assert.equal(seededState.sessions.orderProvisional, true);

    seededState = appReducer(seededState, {
        type: "sessions/loaded",
        sessions: descSessions,
    });
    assert.equal(seededState.sessions.listingSeen, true);
    assert.equal(seededState.sessions.orderProvisional, false);
    assert.deepEqual(
        seededState.sessions.orderById,
        directState.sessions.orderById,
        "orderById after initialPageSeed -> sessions/loaded must match direct sessions/loaded",
    );
});

test("delta ticks refresh session groups and tick 6 full reconcile forces active session detail sync (M-A9)", async () => {
    let groupFetches = 0;
    let detailFetches = [];
    let currentGroups = [{ groupId: "g-1", title: "Alpha" }];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionGroups() {
            groupFetches += 1;
            return currentGroups;
        },
        async listSessionsPage({ systemFilter, updatedAfter }) {
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (updatedAfter != null) return { sessions: [], hasMore: false, nextCursor: null };
            return {
                sessions: [
                    { sessionId: "s-active", title: "Active Idle", status: "idle", updatedAt: 50_000 },
                    { sessionId: "s-other", title: "Other Idle", status: "idle", updatedAt: 49_000 },
                ],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession(id) {
            detailFetches.push(id);
            return { sessionId: id, title: id, status: "idle", updatedAt: id === "s-active" ? 50_000 : 49_000 };
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    await controller.refreshSessions();
    store.dispatch({ type: "sessions/selected", sessionId: "s-active" });
    store.dispatch({
        type: "history/set",
        sessionId: "s-active",
        history: { chat: [], activity: [], events: [], lastSeq: 0 },
    });
    await controller.syncSessionDetail("s-active");
    await controller.syncSessionDetail("s-other");
    controller.attachActiveSession("s-active");
    await Promise.resolve();

    // Delta tick 1: updates folder list in parallel and skips idle detail sync.
    groupFetches = 0;
    detailFetches = [];
    currentGroups = [{ groupId: "g-1", title: "Alpha" }, { groupId: "g-2", title: "Beta" }];
    await controller.pollCatalogTick();
    assert.equal(groupFetches, 1, "delta tick must refresh session groups");
    assert.ok(store.getState().sessions.byId["group:g-2"], "new folder must appear on delta tick");
    assert.ok(!detailFetches.includes("s-active"), "delta tick skips unchanged idle active detail");

    // Ticks 2..5 stay delta; tick 6 runs full reconciliation and forces active detail sync.
    for (let t = 2; t <= 5; t += 1) {
        await controller.pollCatalogTick();
    }
    detailFetches = [];
    await controller.pollCatalogTick(); // tick 6 (mode === "full")
    assert.ok(detailFetches.includes("s-active"), "tick 6 full reconcile must force selected session detail sync");
    assert.ok(!detailFetches.includes("s-other"), "tick 6 still skips unchanged idle non-active sidebar rows");
});

test("C-A1-R2: mode:'full' during backfill clears handle so pollCatalogTick resumes delta polling, and visibilitychange skips while backfill is in flight", async () => {
    // Part (a): explicit refreshSessions({ mode: "full" }) while backfill holds page 2.
    {
        const page2Gate = deferred();
        const pageCalls = [];
        const transport = {
            async start() {},
            async stop() {},
            async listSessionGroups() { return []; },
            async listSessionsPage({ cursor, systemFilter, updatedAfter }) {
                pageCalls.push({ cursor, systemFilter, updatedAfter });
                if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
                if (updatedAfter != null) return { sessions: [], hasMore: false, nextCursor: null };
                if (!cursor) {
                    return {
                        sessions: [{ sessionId: "s-1", title: "Session 1", status: "idle", updatedAt: 20_000 }],
                        hasMore: true,
                        nextCursor: { updatedAt: 20_000, sessionId: "s-1" },
                    };
                }
                await page2Gate.promise;
                return {
                    sessions: [{ sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 19_000 }],
                    hasMore: false,
                    nextCursor: null,
                };
            },
            async getSession() { return null; },
            async getSessionEvents() { return []; },
            subscribeSession: () => () => {},
        };

        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({ store, transport });

        await controller.refreshSessions();
        assert.ok(controller._catalogBackfillPromise, "backfill should be in flight after page 1");
        const backfill = controller._catalogBackfillPromise;

        const fullPromise = controller.refreshSessions({ mode: "full" });
        page2Gate.resolve();
        await fullPromise;
        await backfill;
        await new Promise((r) => setTimeout(r, 0));

        assert.equal(store.getState().sessions.listingSeen, true, "listingSeen must be true after full refresh");
        assert.equal(controller._catalogBackfillPromise, null, "backfill handle must be null after full refresh + settle");
        assert.equal(controller._backfillGoneIds, null, "backfillGoneIds must be null after full refresh + settle");

        pageCalls.length = 0;
        await controller.pollCatalogTick();
        assert.ok(pageCalls.length > 0, "pollCatalogTick must issue requests after full refresh supersedes backfill");
        assert.ok(
            pageCalls.every((c) => Number.isFinite(c.updatedAfter)),
            "subsequent pollCatalogTick must issue delta requests with updatedAfter",
        );
    }

    // Part (b): visibilitychange while backfill is in flight must not cancel the backfill.
    {
        const page2Gate = deferred();
        let page1Calls = 0;
        let page2Calls = 0;
        const listeners = new Map();
        const prevDocument = globalThis.document;
        const fakeDocument = {
            visibilityState: "hidden",
            addEventListener(event, fn) { listeners.set(event, fn); },
            removeEventListener(event, fn) { if (listeners.get(event) === fn) listeners.delete(event); },
        };
        globalThis.document = fakeDocument;

        const transport = {
            async start() {},
            async stop() {},
            async listSessionGroups() { return []; },
            async listSessionsPage({ cursor, systemFilter, updatedAfter }) {
                if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
                if (updatedAfter != null) return { sessions: [], hasMore: false, nextCursor: null };
                if (!cursor) {
                    page1Calls += 1;
                    return {
                        sessions: [{ sessionId: "s-1", title: "Session 1", status: "idle", updatedAt: 20_000 }],
                        hasMore: true,
                        nextCursor: { updatedAt: 20_000, sessionId: "s-1" },
                    };
                }
                page2Calls += 1;
                await page2Gate.promise;
                return {
                    sessions: [{ sessionId: "s-2", title: "Session 2", status: "idle", updatedAt: 19_000 }],
                    hasMore: false,
                    nextCursor: null,
                };
            },
            async getSession() { return null; },
            async getSessionEvents() { return []; },
            subscribeSession: () => () => {},
        };

        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({ store, transport });
        try {
            await controller.start();
            assert.equal(store.getState().sessions.listingSeen, false);
            assert.ok(controller._catalogBackfillPromise, "backfill should be in flight after start()");
            assert.equal(page1Calls, 1);
            assert.equal(page2Calls, 1);

            const backfill = controller._catalogBackfillPromise;
            const onVisChange = listeners.get("visibilitychange");
            assert.equal(typeof onVisChange, "function", "visibilitychange listener should be registered");

            // User switches to the tab while backfill is still draining page 2.
            fakeDocument.visibilityState = "visible";
            onVisChange();
            await new Promise((r) => setTimeout(r, 0));

            assert.equal(page1Calls, 1, "visibilitychange must not fire a competing full refresh during backfill");
            assert.equal(controller._catalogBackfillPromise, backfill, "visibilitychange must not cancel the in-flight backfill");

            page2Gate.resolve();
            await backfill;

            const finalState = store.getState();
            assert.equal(controller._catalogBackfillPromise, null, "backfill handle cleared after completion");
            assert.equal(finalState.sessions.listingSeen, true, "listingSeen flipped true by original backfill");
            assert.ok(finalState.sessions.byId["s-2"], "page 2 session delivered by original backfill");
        } finally {
            await controller.stop();
            if (prevDocument === undefined) delete globalThis.document;
            else globalThis.document = prevDocument;
        }
    }
});

test("M-R2-1: backfill preserves fresher store rows over stale page-1 snapshots while keeping catalogHighWaterMs anchored to raw catalog pages", async () => {
    const page2Gate = deferred();
    const deltaCalls = [];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionGroups() { return []; },
        async listSessionsPage({ cursor, systemFilter, updatedAfter }) {
            if (updatedAfter != null) {
                deltaCalls.push({ systemFilter, updatedAfter });
                return { sessions: [], hasMore: false, nextCursor: null };
            }
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (!cursor) {
                return {
                    sessions: [
                        { sessionId: "s-1", title: "Stale Page-1 Title", status: "idle", updatedAt: 20_000, viewerGroupId: "g-1" },
                    ],
                    hasMore: true,
                    nextCursor: { updatedAt: 20_000, sessionId: "s-1" },
                };
            }
            await page2Gate.promise;
            return {
                sessions: [
                    { sessionId: "s-2", title: "Page-2 Session", status: "idle", updatedAt: 18_000 },
                ],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession() { return null; },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });

    await controller.refreshSessions();
    assert.ok(controller._catalogBackfillPromise);

    // While page 2 is still draining, a fresher live update arrives for s-1.
    store.dispatch({
        type: "sessions/merged",
        session: {
            sessionId: "s-1",
            title: "Fresher Live Title",
            status: "running",
            updatedAt: 40_000,
        },
    });

    const backfill = controller._catalogBackfillPromise;
    page2Gate.resolve();
    await backfill;

    const finalState = store.getState();
    assert.equal(finalState.sessions.byId["s-1"]?.title, "Fresher Live Title", "backfill must not regress title to stale page-1 snapshot");
    assert.equal(finalState.sessions.byId["s-1"]?.status, "running", "backfill must not regress status to stale page-1 snapshot");
    assert.equal(finalState.sessions.byId["s-1"]?.updatedAt, 40_000, "backfill must retain fresher updatedAt");
    assert.equal(finalState.sessions.byId["s-1"]?.groupId, "g-1", "catalog-only fields from page-1 row must still be retained");
    assert.equal(controller.catalogHighWaterMs, 20_000, "high-water must stay anchored to raw catalog pages, not store overlay");

    await controller.pollCatalogTick();
    assert.ok(deltaCalls.length > 0);
    assert.ok(deltaCalls.every((c) => c.updatedAfter === 5_000), "next delta tick should use updatedAfter = 20_000 - 15_000");
});

test("I-R3-1: live store update at t=50_000 during backfill drain does not jump catalogHighWaterMs past page-1 max updatedAt=10_000", async () => {
    const page2Gate = deferred();
    const deltaCalls = [];
    const serverAfterDrain = [
        { sessionId: "s-1", title: "Active Fresh", status: "running", updatedAt: 50_000 },
        { sessionId: "s-moved", title: "Moved Ahead Of Page-1 Cursor", status: "idle", updatedAt: 25_000 },
        { sessionId: "s-2", title: "Page-2 Row", status: "idle", updatedAt: 9_000 },
    ];

    const transport = {
        async start() {},
        async stop() {},
        async listSessionGroups() { return []; },
        async listSessionsPage({ cursor, systemFilter, updatedAfter }) {
            if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
            if (updatedAfter != null) {
                deltaCalls.push(updatedAfter);
                return {
                    sessions: serverAfterDrain.filter((row) => row.updatedAt > updatedAfter),
                    hasMore: false,
                    nextCursor: null,
                };
            }
            if (!cursor) {
                return {
                    sessions: [
                        { sessionId: "s-1", title: "Active Page-1", status: "idle", updatedAt: 10_000 },
                    ],
                    hasMore: true,
                    nextCursor: { updatedAt: 10_000, sessionId: "s-1" },
                };
            }
            await page2Gate.promise;
            return {
                sessions: [serverAfterDrain[2]],
                hasMore: false,
                nextCursor: null,
            };
        },
        async getSession(id) {
            if (id === "s-deep") {
                return { sessionId: "s-deep", title: "Deep Seeded", status: "idle", updatedAt: 45_000 };
            }
            return null;
        },
        async getSessionEvents() { return []; },
        subscribeSession: () => () => {},
    };

    const store = createStore(appReducer, createInitialState({ mode: "remote" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/navigationIntent", sessionId: "s-deep" });

    await controller.refreshSessions();
    assert.ok(controller._catalogBackfillPromise);

    // Active session updates locally at t = 50_000 while page 2 is still draining,
    // and s-moved updated on the server at t = 25_000 (ahead of the page-1 cursor).
    store.dispatch({
        type: "sessions/merged",
        session: {
            sessionId: "s-1",
            title: "Active Fresh",
            status: "running",
            updatedAt: 50_000,
        },
    });

    const backfill = controller._catalogBackfillPromise;
    page2Gate.resolve();
    await backfill;

    assert.equal(controller.catalogHighWaterMs, 10_000, "catalogHighWaterMs must stay at raw catalog page max (10_000), ignoring live store update (50_000) and deep-link seed (45_000)");
    assert.equal(store.getState().sessions.byId["s-1"]?.updatedAt, 50_000, "store row must still keep fresher live update");

    await controller.pollCatalogTick();
    assert.ok(deltaCalls.length > 0, "delta poll must run after backfill completes");
    assert.ok(
        deltaCalls.every((ts) => ts === Math.max(1, 10_000 - 15_000)),
        `next delta poll must anchor updatedAfter to 10_000 (expected ${Math.max(1, 10_000 - 15_000)}, got ${deltaCalls.join(",")})`,
    );
    assert.ok(
        store.getState().sessions.byId["s-moved"],
        "session that moved ahead of page-1 keyset cursor during drain must be delivered on the next delta poll",
    );
});

test("cold boot rejects broken repeating or cursorless paged streams synchronously without applying partial state", async () => {
    // 1. Empty page 1 repeating the same cursor forever.
    {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async listSessionsPage(opts) {
                    return {
                        sessions: [],
                        hasMore: true,
                        nextCursor: { updatedAt: 1, sessionId: `${opts.systemFilter}-same-cursor` },
                    };
                },
                async getSessionEvents() { return []; },
                subscribeSession: () => () => {},
            },
        });
        await assert.rejects(
            () => controller.refreshSessions(),
            /repeated its next cursor/,
        );
        assert.equal(store.getState().sessions.listingSeen, false);
        assert.deepEqual(store.getState().sessions.byId, {});
    }

    // 2. Page 1 reporting hasMore: true with missing nextCursor.
    {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async listSessionsPage() {
                    return {
                        sessions: [{ sessionId: "s-1", title: "One", status: "idle", updatedAt: 10 }],
                        hasMore: true,
                        nextCursor: null,
                    };
                },
                async getSessionEvents() { return []; },
                subscribeSession: () => () => {},
            },
        });
        await assert.rejects(
            () => controller.refreshSessions(),
            /without a next cursor/,
        );
        assert.equal(store.getState().sessions.listingSeen, false);
        assert.deepEqual(store.getState().sessions.byId, {});
    }

    // 3. Positive slow-path control: page 1 filtered to 0 rows with a valid
    //    cursor drains page 2 synchronously and sets listingSeen = true.
    {
        const store = createStore(appReducer, createInitialState({ mode: "remote" }));
        const controller = new PilotSwarmUiController({
            store,
            transport: {
                async listSessionsPage({ cursor, systemFilter }) {
                    if (systemFilter === "only") return { sessions: [], hasMore: false, nextCursor: null };
                    if (!cursor) {
                        return {
                            sessions: [],
                            hasMore: true,
                            nextCursor: { updatedAt: 50, sessionId: "filtered-head" },
                        };
                    }
                    return {
                        sessions: [{ sessionId: "s-page-2", title: "Page Two", status: "idle", updatedAt: 40 }],
                        hasMore: false,
                        nextCursor: null,
                    };
                },
                async getSessionEvents() { return []; },
                subscribeSession: () => () => {},
            },
        });
        await controller.refreshSessions();
        assert.equal(store.getState().sessions.listingSeen, true);
        assert.ok(store.getState().sessions.byId["s-page-2"]);
    }
});
