// Issue 194: a redraw resets a canvas slot's live state, so cold loads,
// re-selections, and fallback live redraws must ignore ticks recorded before
// the slot's latest draw while preserving live plane ticks that race ahead of
// delayed durable draw events.
import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
} from "../src/index.js";
import { selectCanvasView } from "../src/selectors.js";

function createController(transport = {}) {
    let state = createInitialState();
    state = appReducer(state, {
        type: "sessions/loaded",
        sessions: [{ sessionId: "s1", title: "Canvas session", status: "running" }],
    });
    state = appReducer(state, { type: "sessions/selected", sessionId: "s1" });
    const store = createStore(appReducer, state);
    return new PilotSwarmUiController({
        store,
        transport: {
            listSessions: async () => [],
            subscribeSession: () => () => {},
            getCurrentUserProfile: async () => ({ provider: "t", subject: "u", profileSettings: {} }),
            ...transport,
        },
    });
}

function drawEvent({ seq, slot = 1, rev, sizeBytes = 120, name, note = "" }) {
    return {
        seq,
        sessionId: "s1",
        eventType: "session.canvas_updated",
        createdAt: new Date().toISOString(),
        data: {
            slot,
            rev,
            sizeBytes,
            ...(name !== undefined ? { name } : {}),
            ...(note ? { note } : {}),
        },
    };
}

function dataEvent({ seq, slot = 1, dataRev, payload, planeSeq, patch, transient = false, note = "" }) {
    return {
        ...(seq !== undefined ? { seq } : {}),
        sessionId: "s1",
        eventType: "session.canvas_data",
        ...(transient ? { transient: true } : {}),
        createdAt: new Date().toISOString(),
        data: {
            slot,
            dataRev,
            payload,
            sizeBytes: JSON.stringify(payload).length,
            ...(planeSeq !== undefined ? { planeSeq } : {}),
            ...(patch !== undefined ? { patch } : {}),
            ...(note ? { note } : {}),
        },
    };
}

test("fresh cold load ignores a data tick recorded before the slot's latest redraw", async () => {
    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return [
                    drawEvent({ seq: 10, slot: 1, rev: 1 }),
                    drawEvent({ seq: 12, slot: 1, rev: 2 }),
                ];
            }
            return [
                dataEvent({ seq: 11, slot: 1, dataRev: 1, planeSeq: 2, payload: { rows: 7 } }),
            ];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    const view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.equal(view.dataPayload, null, "pre-redraw tick must not replay into rev 2");
    assert.equal(view.latestDataRev, 0, "pre-redraw tick must not advance latestDataRev");

    c.dispatch({ type: "canvas/viewed", sessionId: "s1", slot: 1, rev: 2 });
    assert.equal(selectCanvasView(c.getState()).unseen, false, "viewing rev 2 clears unseen with no phantom tick badge");
});

test("fresh cold load replays a tick recorded after the redraw and ignores pre-redraw ticks", async () => {
    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return [
                    drawEvent({ seq: 10, slot: 1, rev: 1 }),
                    drawEvent({ seq: 12, slot: 1, rev: 2 }),
                ];
            }
            return [
                dataEvent({ seq: 11, slot: 1, dataRev: 1, payload: { rows: 7 } }),
                dataEvent({ seq: 13, slot: 1, dataRev: 2, payload: { rows: 9 } }),
            ];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    let view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.equal(view.latestDataRev, 2);
    assert.deepEqual(view.dataPayload, { rows: 9 });

    // A subsequent live redraw without a plane doc ping resets the durable payload.
    c.applyCanvasUpdate("s1", drawEvent({ seq: 14, slot: 1, rev: 3 }));
    view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 3);
    assert.equal(view.dataPayload, null, "redrawing to rev 3 clears rev 2's durable payload");
});

test("multi-slot cold load resets only the redrawn slot and keeps an untouched slot's tick", async () => {
    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return [
                    drawEvent({ seq: 10, slot: 1, rev: 1 }),
                    drawEvent({ seq: 12, slot: 2, rev: 1 }),
                    drawEvent({ seq: 14, slot: 1, rev: 2 }),
                ];
            }
            return [
                dataEvent({ seq: 11, slot: 1, dataRev: 1, payload: { rows: 7 } }),
                dataEvent({ seq: 13, slot: 2, dataRev: 1, payload: { chart: "bar" } }),
            ];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    const bySession = c.getState().canvas.bySessionId;
    assert.equal(bySession.s1?.latestRev, 2);
    assert.equal(bySession.s1?.dataPayload ?? null, null, "slot 1 tick predates slot 1 redraw");
    assert.equal(bySession.s1?.latestDataRev || 0, 0);

    assert.equal(bySession["s1#2"]?.latestRev, 1);
    assert.equal(bySession["s1#2"]?.latestDataRev, 1);
    assert.deepEqual(bySession["s1#2"]?.dataPayload, { chart: "bar" }, "slot 2 tick is after slot 2 draw");
});

test("re-selection clears stale cached durable dataPayload after a redraw while switched away", async () => {
    let phase = 1;
    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return phase === 1
                    ? [drawEvent({ seq: 10, slot: 1, rev: 1, name: "Old Page", note: "v1", sizeBytes: 100 })]
                    : [
                        drawEvent({ seq: 10, slot: 1, rev: 1, name: "Old Page", note: "v1", sizeBytes: 100 }),
                        drawEvent({ seq: 12, slot: 1, rev: 2, name: "New Page", note: "v2", sizeBytes: 420 }),
                    ];
            }
            return [dataEvent({ seq: 11, slot: 1, dataRev: 1, payload: { rows: 7 } })];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    assert.deepEqual(selectCanvasView(c.getState()).dataPayload, { rows: 7 });

    // User switches away; slot 1 redraws without a tick; user returns.
    phase = 2;
    c.dispatch({ type: "canvas/snapshotInvalidate", sessionId: "s1" });
    await c.ensureCanvasSnapshot("s1");

    const view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.equal(view.dataPayload, null, "cached rev 1 payload must be cleared on re-selection");
    assert.equal(view.dataPatch, null);
    assert.equal(view.name, "New Page");
    assert.equal(view.note, "v2");
    assert.equal(view.sizeBytes, 420);
});

test("re-selection clears stale live-plane dataPayload even after canvas/seed bumped latestRev", async () => {
    let phase = 1;
    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return phase === 1
                    ? [drawEvent({ seq: 10, slot: 1, rev: 1, name: "Old Page", note: "v1", sizeBytes: 100 })]
                    : [drawEvent({ seq: 12, slot: 1, rev: 2, name: "Seeded Page", note: "v2", sizeBytes: 300 })];
            }
            return [dataEvent({ seq: 11, slot: 1, dataRev: 1, planeSeq: 2, payload: { rows: 7 } })];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    // Live plane tick arrived while watching rev 1 (transient, no durable eventSeq).
    c.applyCanvasDataEvent("s1", dataEvent({
        slot: 1, dataRev: 2, planeSeq: 2, transient: true,
        payload: { rows: 7 }, patch: { rows: 7 },
    }));
    assert.deepEqual(selectCanvasView(c.getState()).dataPayload, { rows: 7 });

    // Background sessions-list refresh seeds latestRev: 2 before user switches back.
    c.dispatch({
        type: "canvas/seed",
        entries: [{ sessionId: "s1", slot: 1, latestRev: 2, name: "Seeded Page", sizeBytes: 300 }],
    });

    phase = 2;
    c.dispatch({ type: "canvas/snapshotInvalidate", sessionId: "s1" });
    await c.ensureCanvasSnapshot("s1");

    const view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.equal(view.dataPayload, null, "stale plane payload from rev 1 must be cleared on re-selection");
    assert.equal(view.dataPatch, null);
    assert.equal(view.name, "Seeded Page");
    assert.equal(view.note, "v2");
    assert.equal(view.sizeBytes, 300);
});

test("live fallback redraw clears stale durable payload and rejects late pre-redraw durable ticks", () => {
    const c = createController({});
    c.applyCanvasUpdate("s1", drawEvent({ seq: 10, slot: 1, rev: 1 }));
    c.applyCanvasDataEvent("s1", dataEvent({ seq: 11, slot: 1, dataRev: 1, payload: { rows: 7 } }));
    assert.deepEqual(selectCanvasView(c.getState()).dataPayload, { rows: 7 });

    // Redraw arrives without canvas/planeDocument.
    c.applyCanvasUpdate("s1", drawEvent({ seq: 12, slot: 1, rev: 2 }));
    assert.equal(selectCanvasView(c.getState()).dataPayload, null);

    // A delayed durable tick recorded before rev 2 must be ignored.
    c.applyCanvasDataEvent("s1", dataEvent({ seq: 11, slot: 1, dataRev: 2, payload: { stale: true } }));
    assert.equal(selectCanvasView(c.getState()).dataPayload, null);

    // A fresh durable tick recorded after rev 2 applies normally.
    c.applyCanvasDataEvent("s1", dataEvent({ seq: 13, slot: 1, dataRev: 3, payload: { rows: 9 } }));
    assert.deepEqual(selectCanvasView(c.getState()).dataPayload, { rows: 9 });
});

test("live plane race guard: delayed durable canvas_updated keeps a fresh plane tick delivered after planeDocument", () => {
    const c = createController({});
    c.applyCanvasUpdate("s1", drawEvent({ seq: 10, slot: 1, rev: 1 }));
    c.applyCanvasDataEvent("s1", dataEvent({ seq: 11, slot: 1, dataRev: 1, planeSeq: 2, payload: { old: 1 } }));

    // Fast plane delivers rev 2's doc reset and immediate fresh tick before durable canvas_updated arrives.
    c.dispatch({ type: "canvas/planeDocument", sessionId: "s1", slot: 1, planeSeq: 3 });
    c.applyCanvasDataEvent("s1", dataEvent({
        slot: 1, dataRev: 4, planeSeq: 4, transient: true, payload: { fresh: true },
    }));

    // Delayed durable canvas_updated for rev 2 arrives later.
    c.applyCanvasUpdate("s1", drawEvent({ seq: 12, slot: 1, rev: 2 }));
    const view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.deepEqual(view.dataPayload, { fresh: true }, "delayed durable draw must not erase the fresh plane tick");
});

test("re-selection mid-fetch race guard: a live plane tick arriving while ensureCanvasSnapshot awaits survives", async () => {
    let phase = 1;
    let releaseDataFetch;
    const dataFetchStarted = new Promise((resolve) => {
        releaseDataFetch = resolve;
    });
    let allowDataFetch;
    const dataFetchGate = new Promise((resolve) => {
        allowDataFetch = resolve;
    });

    const c = createController({
        getSessionEventsBefore: async (_sid, _before, _limit, types) => {
            if (types[0] === "session.canvas_updated") {
                return phase === 1
                    ? [drawEvent({ seq: 10, slot: 1, rev: 1 })]
                    : [drawEvent({ seq: 12, slot: 1, rev: 2 })];
            }
            if (phase === 2) {
                releaseDataFetch();
                await dataFetchGate;
            }
            return [dataEvent({ seq: 11, slot: 1, dataRev: 1, planeSeq: 2, payload: { old: 1 } })];
        },
    });

    await c.ensureCanvasSnapshot("s1");
    c.applyCanvasDataEvent("s1", dataEvent({
        slot: 1, dataRev: 2, planeSeq: 2, transient: true, payload: { old: 1 },
    }));

    phase = 2;
    c.dispatch({ type: "canvas/snapshotInvalidate", sessionId: "s1" });
    const pending = c.ensureCanvasSnapshot("s1");
    await dataFetchStarted;

    // While ensureCanvasSnapshot is awaiting dataRows, a live plane tick arrives for rev 2.
    c.dispatch({ type: "canvas/planeDocument", sessionId: "s1", slot: 1, planeSeq: 3 });
    c.applyCanvasDataEvent("s1", dataEvent({
        slot: 1, dataRev: 4, planeSeq: 4, transient: true, payload: { live: 1 },
    }));

    allowDataFetch();
    await pending;

    const view = selectCanvasView(c.getState());
    assert.equal(view.latestRev, 2);
    assert.deepEqual(view.dataPayload, { live: 1 }, "in-flight snapshot completion must not wipe a newly arrived live tick");
});
