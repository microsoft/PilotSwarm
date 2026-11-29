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

    // Delta poll (ticks 1..5): sends updatedAfter + includeDeleted: true.
    calls.length = 0;
    tickMode = "delta-update-and-delete";
    await controller.pollCatalogTick();
    assert.ok(calls.length >= 2);
    assert.ok(calls.every((c) => c.includeDeleted === true && Number.isFinite(c.updatedAfter) && c.updatedAfter === 18_000));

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
