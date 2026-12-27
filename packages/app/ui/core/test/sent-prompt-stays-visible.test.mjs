// A sent prompt must always be on screen: in the pending strip or in the
// transcript. It leaves the strip only when the transcript shows it, or when it
// is cancelled. Some tests first run a control case that also worked before.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmUiController } from "../src/controller.js";
import { appReducer } from "../src/reducer.js";
import { createInitialState } from "../src/state.js";
import { createStore } from "../src/store.js";
import { applyNativeTaskSnapshot } from "../src/native-tasks.js";
import { selectLiveActivityLines, selectOutboxOverlayBlocks } from "../src/selectors.js";

const SID = "s1";
const TEXT = "a prompt that takes a while to type";
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

/** The browser's per-tab store, as the portal provides it. */
function fakeSentPrompts(rows = new Map()) {
    const key = (...parts) => JSON.stringify(parts);
    return {
        rows,
        list: (owner, sessionId) => [...rows.entries()]
            .filter(([k]) => k.startsWith(key(owner, sessionId).slice(0, -1)))
            .map(([, item]) => structuredClone(item)),
        put: (owner, sessionId, item) => { rows.set(key(owner, sessionId, item.id), structuredClone(item)); },
        remove: (owner, sessionId, id) => { rows.delete(key(owner, sessionId, id)); },
    };
}

function setup({ server = [], socketOpen = true, sentPrompts, principal, transport = {} } = {}) {
    let clock = Date.now() - 60_000;
    let live, resubscribe, ids;
    let rowTime = Date.now();
    const sends = [], reads = [];
    const row = () => ({ sessionId: SID, title: "T", status: "running", updatedAt: rowTime });
    const store = createStore(appReducer, createInitialState({ mode: "local" }));
    const controller = new PilotSwarmUiController({ store, sentPrompts, transport: {
        getSession: async () => row(),
        listSessions: async () => [row()],
        getSessionEvents: async (_id, after, limit) => {
            reads.push(after);
            const rows = server.filter((e) => e.seq > (after || 0));
            return after ? rows.slice(0, limit) : rows.slice(-limit);
        },
        getSessionEventsBefore: async (_id, seq, limit, types) => server
            .filter((e) => e.seq < seq && (!types || types.includes(e.eventType))).slice(-limit),
        // What the browser transport reports: the socket's readyState is OPEN.
        isSessionStreamConnected: () => socketOpen,
        subscribeSession: (_id, handler, onResubscribe) => { live = handler; resubscribe = onResubscribe; return () => {}; },
        sendMessage: async (_id, text, options) => { ids = options.clientMessageIds; sends.push({ text, ids }); return { queued: true }; },
        stop: async () => {},
        ...transport,
    } });
    if (principal) store.dispatch({ type: "auth/context", principal, authorization: null });
    store.dispatch({ type: "sessions/loaded", sessions: [row()] });
    // Store an event on the server; `push` also delivers it on the live stream.
    const record = (seq, eventType, data = {}) => {
        const event = { seq, sessionId: SID, eventType, createdAt: new Date(clock += 1000).toISOString(), data };
        server.push(event);
        return event;
    };
    const push = async (...args) => { live(record(...args)); await settle(); };
    const history = () => store.getState().history.bySessionId.get(SID);
    const view = () => {
        const state = store.getState();
        return {
            strip: selectOutboxOverlayBlocks(state).blocks.map((b) => b.phase),
            inChat: (history()?.chat || []).filter((m) => m.role === "user" && m.text.includes(TEXT)).length,
            status: selectLiveActivityLines(state).flat().map((run) => run.text).join(""),
        };
    };
    const send = async () => {
        record(1001, "assistant.message", { content: "previous answer" });
        record(1002, "session.turn_completed", { iteration: 1 });
        await controller.loadSession(SID);
        controller.setPrompt(TEXT);
        await controller.sendPrompt();
        await push(1003, "session.hydrated", { version: 1 });
        assert.deepEqual(view().strip, ["queued"]);
    };
    return {
        controller, store, server, sends, reads, record, push, view, send, history,
        receipt: () => ({ content: TEXT, clientMessageIds: ids }),
        reconnect: () => resubscribe(),
        rowChanged: () => { rowTime += 1000; },
        loadedSeqs: () => history().events.map((e) => e.seq),
    };
}

function mockTimers(t) {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
}

function assertVisible(t, view) {
    t.diagnostic(JSON.stringify(view));
    assert.ok(view.inChat > 0 || view.strip.length > 0, "the sent prompt is in neither the pending strip nor the transcript");
}

// ── A: the 10-second receipt re-check ───────────────────────────────────────

test("A: after the 10 s receipt re-check the prompt is in the transcript", async (t) => {
    mockTimers(t);
    for (const [name, delivered, socketOpen] of [
        ["control: live event delivered", true, true],
        ["control: live event missing, socket closed (the catalog poll syncs)", false, false],
        ["live event missing, socket still OPEN", false, true],
    ]) {
        const h = setup({ socketOpen });
        await h.send();
        if (delivered) await h.push(1004, "user.message", h.receipt());
        else h.record(1004, "user.message", h.receipt());
        mock.timers.tick(10_000);
        await settle();
        await h.controller.refreshSessions();
        await settle();
        t.diagnostic(`${name}: ${JSON.stringify(h.view())}`);
        assert.deepEqual([h.view().strip, h.view().inChat], [[], 1], name);
    }
});

test("A: the re-check clears a prompt only by its own message id, never by equal text", async (t) => {
    mockTimers(t);
    const h = setup();
    await h.send();
    const first = h.receipt();
    h.controller.setPrompt("yes");
    await h.controller.sendPrompt();
    await settle();
    assert.equal(h.view().strip.length, 2);
    h.record(1004, "user.message", first);
    h.record(1005, "user.message", { content: "yes", clientMessageIds: ["sent-from-another-tab"] });
    mock.timers.tick(10_000);
    await settle();
    assert.equal(h.view().inChat, 1);
    assert.deepEqual(h.controller.getSessionOutbox(SID).map((item) => [item.text, item.phase]), [["yes", "queued"]]);
});

test("A: the re-check reads up to the receipt, so the events before it are loaded too", async (t) => {
    mockTimers(t);
    const h = setup();
    await h.send();
    for (let seq = 1004; seq < 1454; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    h.record(1454, "user.message", h.receipt());
    h.record(1455, "assistant.turn_start");
    mock.timers.tick(10_000);
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    const seqs = h.loadedSeqs();
    assert.equal(seqs.at(-1), 1455);
    assert.deepEqual(seqs, h.server.map((e) => e.seq).slice(-seqs.length), "the loaded window has no hole");
});

test("A: the re-check shows the prompt although the events before it cannot be read yet", async (t) => {
    mockTimers(t);
    const server = [], g = gate(server);
    const h = setup({ server, transport: { getSessionEvents: g.getSessionEvents } });
    await h.send();
    h.record(1004, "session.info", { message: "before the prompt" });
    h.record(1005, "user.message", h.receipt());
    g.mode = "fail";
    mock.timers.tick(10_000);
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    g.mode = "open";
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), server.map((e) => e.seq), "the poll fills the hole before the prompt");
});

test("A: a skipped prompt below the last event is shown although the next read fails", async (t) => {
    mockTimers(t);
    const server = [], g = gate(server);
    const h = setup({ server, transport: { getSessionEvents: g.getSessionEvents } });
    await h.send();
    h.record(1004, "user.message", h.receipt());
    await h.push(1005, "assistant.turn_start");
    g.mode = "fail";
    mock.timers.tick(10_000);
    await settle();
    g.mode = "open";
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), [1001, 1002, 1003, 1004, 1005]);
});

test("A: a re-check answered after stop() changes nothing", async (t) => {
    mockTimers(t);
    const server = [];
    let answer;
    const h = setup({ server, transport: { getSessionEventsBefore: (_id, _seq, _limit, types) => (
        types?.includes("user.message") ? new Promise((resolve, reject) => { answer = { resolve, reject }; }) : Promise.resolve([])) } });
    await h.send();
    const receipt = h.record(1004, "user.message", h.receipt());
    mock.timers.tick(10_000);
    await settle();
    await h.controller.stop();
    h.reads.length = 0;
    const before = h.store.getState();
    answer.resolve([receipt]);
    await settle();
    mock.timers.tick(60_000);
    await settle();
    assert.equal(h.store.getState(), before);
    assert.deepEqual([h.reads, h.sends.length], [[], 1]);
});

// ── A: a stream that is open but silent ─────────────────────────────────────

test("the catalog poll reads the events of a changed session when its open stream is silent, once per change", async (t) => {
    const h = setup();
    await h.send();
    await h.push(1004, "user.message", h.receipt());
    // Control: a stream that delivered lately.
    h.rowChanged();
    h.reads.length = 0;
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual(h.reads, []);
    const heard = Date.now();
    t.mock.method(Date, "now", () => heard + 11_000);
    h.record(1005, "assistant.message", { content: "the answer the stream never delivered" });
    h.rowChanged();
    h.reads.length = 0;
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual(h.reads, [1004]);
    assert.ok(h.history().chat.some((m) => m.text.includes("the answer the stream never delivered")));
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual(h.reads, [1004], "an unchanged session is not read again");
});

// ── B: older history loads while the session is live ────────────────────────

function heldPages() {
    const reads = [];
    return {
        before: (_id, _seq, limit) => new Promise((resolve) => { reads.push({ limit, resolve }); }),
        // The older-history page is the read of 300 rows.
        release: (rows) => reads.find((read) => read.limit === 300).resolve(rows),
    };
}

test("B: the prompt's event arrives while an older-history page loads", async (t) => {
    const pages = heldPages();
    const h = setup({ transport: { getSessionEventsBefore: pages.before } });
    for (let seq = 1; seq <= 1000; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    await h.send();
    const oldest = h.loadedSeqs()[0];
    const load = h.controller.expandSessionHistory(SID);
    await settle();
    await h.push(1004, "user.message", h.receipt());
    assert.equal(h.view().inChat, 1);
    pages.release(h.server.filter((e) => e.seq < oldest).slice(-300));
    await load;
    assert.equal(h.history().lastSeq, 1004);
    assert.equal(h.loadedSeqs()[0], oldest - 300, "the older page is shown");
    // The next live event moves the cursor past the gap, so a later sync cannot repair it.
    await h.push(1005, "assistant.turn_start");
    await h.controller.syncSessionEvents(SID);
    assertVisible(t, h.view());
    assert.equal(h.view().inChat, 1);
    const seqs = h.loadedSeqs();
    assert.deepEqual(seqs, h.server.map((e) => e.seq).slice(-seqs.length), "the loaded window has no hole");
    assert.equal(h.history().hasOlderEvents, true);
});

test("B: an empty older page keeps the events that arrived during its read", async () => {
    const pages = heldPages();
    const h = setup({ transport: { getSessionEventsBefore: pages.before } });
    for (let seq = 1; seq <= 1000; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    await h.send();
    const load = h.controller.expandSessionHistory(SID);
    await settle();
    await h.push(1004, "user.message", h.receipt());
    pages.release([]);
    await load;
    assert.equal(h.view().inChat, 1);
    assert.equal(h.history().lastSeq, 1004);
    assert.equal(h.history().hasOlderEvents, false);
});

test("B: a page of a window that was replaced during its read is dropped", async () => {
    const pages = heldPages();
    const h = setup({ transport: { getSessionEventsBefore: pages.before } });
    for (let seq = 1; seq <= 1000; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    await h.send();
    const oldest = h.loadedSeqs()[0];
    const load = h.controller.expandSessionHistory(SID);
    await settle();
    // The session moved on by more than a catch-up page: the window is loaded again.
    for (let seq = 1004; seq < 3004; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    await h.controller.ensureSessionHistory(SID, { force: true });
    const replaced = h.loadedSeqs();
    pages.release(h.server.filter((e) => e.seq < oldest).slice(-300));
    await load;
    assert.deepEqual(h.loadedSeqs(), replaced);
    assert.equal(h.history().hasOlderEvents, true);
});

test("B: without a paged read, the larger window keeps the events that arrived during its read", async () => {
    const server = [];
    let release;
    const h = setup({ server, transport: {
        getSessionEventsBefore: undefined,
        getSessionEvents: async (_id, after, limit) => {
            const rows = server.filter((e) => e.seq > (after || 0));
            if (limit > 300 && !after) await new Promise((resolve) => { release = resolve; });
            return after ? rows.slice(0, limit) : rows.slice(-limit);
        },
    } });
    for (let seq = 1; seq <= 1000; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    await h.send();
    const load = h.controller.expandSessionHistory(SID);
    await settle();
    await h.push(1004, "user.message", h.receipt());
    release();
    await load;
    assert.equal(h.view().inChat, 1);
    assert.equal(h.history().lastSeq, 1004);
});

// ── Reconnect: a live event overtakes the catch-up read ─────────────────────

for (const path of ["sync after a reconnect", "catch-up when the session is opened again"]) {
    test(`a later live event arrives before the missed prompt is read (${path})`, async (t) => {
        const server = [];
        let release, held = false;
        const h = setup({ server, transport: {
            getSessionEvents: async (_id, after, limit) => {
                const rows = server.filter((e) => e.seq > (after || 0)).slice(0, limit);
                if (held) { held = false; await new Promise((resolve) => { release = resolve; }); }
                return rows;
            },
        } });
        await h.send();
        // Recorded while the socket was down: the stream never delivers it.
        h.record(1004, "user.message", h.receipt());
        held = true;
        let reopened;
        if (path.startsWith("sync")) h.reconnect();
        else reopened = h.controller.ensureSessionHistory(SID, { force: true });
        await settle();
        await h.push(1005, "assistant.turn_start");
        release();
        await reopened;
        await settle();
        assertVisible(t, h.view());
        assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
        assert.deepEqual(h.loadedSeqs(), [1001, 1002, 1003, 1004, 1005]);
        assert.equal(h.history().lastSeq, 1005);
    });
}

/** A transport whose next forward read is held or fails, over the server's events. */
function gate(server) {
    const g = { mode: "open", held: [] };
    g.getSessionEvents = async (_id, after, limit) => {
        const rows = after ? server.filter((e) => e.seq > after).slice(0, limit) : server.slice(-limit);
        if (g.mode === "fail") throw new Error("network");
        if (g.mode === "hold") { g.mode = "open"; await new Promise((resolve) => { g.held.push(resolve); }); }
        return rows;
    };
    return g;
}

test("the reconnect read fails and a later live event arrives: the re-check still shows the prompt", async (t) => {
    mockTimers(t);
    const server = [], g = gate(server);
    const h = setup({ server, transport: { getSessionEvents: g.getSessionEvents } });
    await h.send();
    h.record(1004, "user.message", h.receipt());
    g.mode = "fail";
    h.reconnect();
    await settle();
    await h.push(1005, "assistant.turn_start");
    assert.deepEqual(h.view().strip, ["queued"]);
    g.mode = "open";
    mock.timers.tick(10_000);
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), [1001, 1002, 1003, 1004, 1005]);
});

test("a prompt the open stream skipped without a reconnect is shown by the re-check", async (t) => {
    mockTimers(t);
    const h = setup();
    await h.send();
    h.record(1004, "user.message", h.receipt());
    await h.push(1005, "assistant.turn_start");
    mock.timers.tick(10_000);
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), [1001, 1002, 1003, 1004, 1005]);
});

test("the catalog poll repeats a reconnect read that failed", async () => {
    const server = [], g = gate(server);
    const h = setup({ server, transport: { getSessionEvents: g.getSessionEvents } });
    await h.send();
    h.record(1004, "user.message", h.receipt());
    g.mode = "fail";
    h.reconnect();
    await settle();
    await h.push(1005, "assistant.turn_start");
    g.mode = "open";
    await h.controller.refreshSessions({ mode: "full" });
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), [1001, 1002, 1003, 1004, 1005]);
});

test("a live event that overtakes a read of several pages leaves no hole", async () => {
    const server = [], g = gate(server);
    const h = setup({ server, transport: { getSessionEvents: g.getSessionEvents } });
    await h.send();
    for (let seq = 1004; seq < 1204; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    h.record(1204, "user.message", h.receipt());
    h.record(1205, "assistant.turn_start");
    g.mode = "hold";
    h.reconnect();
    await settle();
    await h.push(1206, "session.info", { message: "live" });
    g.held[0]();
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), server.map((e) => e.seq));
});

test("inserting an event keeps chat messages whose events left the raw window", async () => {
    const h = setup();
    await h.controller.loadSession(SID);
    await h.push(1, "user.message", { content: "the opening question" });
    for (let seq = 2; seq <= 310; seq++) await h.push(seq, "session.info", { message: `m${seq}` });
    assert.ok(!h.loadedSeqs().includes(1), "the raw event left the window");
    h.record(311, "user.message", { content: "missed" });
    await h.push(312, "session.info", { message: "m312" });
    h.controller.mergeSessionEvents(SID, h.server.filter((e) => e.seq === 311));
    assert.deepEqual(h.history().chat.filter((m) => m.role === "user").map((m) => m.text), ["the opening question", "missed"]);
});

test("an inserted final answer replaces its live preview and keeps the preview of another message", async () => {
    const h = setup();
    await h.send();
    const tick = (messageId, text) => h.controller.mergeSessionEvent(SID, { transient: true, eventType: "assistant.live_tick",
        data: { phase: "live", messageId, text, streamId: "turn-1" } });
    tick("m1", "draft one");
    await h.push(1005, "assistant.message", { messageId: "m2", content: "answer two" });
    tick("m3", "draft three");
    h.controller.mergeSessionEvents(SID, [h.record(1004, "assistant.message", { messageId: "m1", content: "answer one" })]);
    const shown = () => h.history().chat.filter((m) => ["m1", "m2", "m3"].includes(m.messageId)).map((m) => [m.messageId, m.text, m.liveTurn === true]);
    const expected = [["m1", "answer one", false], ["m2", "answer two", false], ["m3", "draft three", true]];
    assert.deepEqual(shown(), expected);
    tick("m1", "draft one, late");
    assert.deepEqual(shown(), expected, "a late preview does not come back");
});

test("an inserted turn end removes the previews last updated before it, and only those", async () => {
    const at = (h, seq) => h.server.find((e) => e.seq === seq).createdAt;
    const later = (time, ms) => new Date(Date.parse(time) + ms).toISOString();
    for (const newerPreview of [false, true]) {
        const h = setup();
        await h.send();
        const tick = (messageId, streamId, liveUpdatedAt) => h.controller.mergeSessionEvent(SID, { transient: true,
            eventType: "assistant.live_tick", liveUpdatedAt, data: { phase: "live", messageId, text: messageId, streamId } });
        const previews = () => h.history().chat.filter((m) => m.liveTurn).map((m) => m.messageId);
        tick("stopped-draft", "turn-1", at(h, 1003));
        const stopped = h.record(1004, "session.turn_stopped", {});
        // The newer turn's preview arrives before any durable event of that turn.
        if (newerPreview) tick("new-draft", "turn-2", later(stopped.createdAt, 100));
        else await h.push(1005, "user.message", { content: "next" });
        await h.push(1006, "session.info", { message: "x" });
        h.controller.mergeSessionEvents(SID, [stopped]);
        assert.deepEqual(previews(), newerPreview ? ["new-draft"] : []);
        tick("stopped-draft", "turn-1", later(stopped.createdAt, 200));
        assert.deepEqual(previews(), newerPreview ? ["new-draft"] : [], "the ended stream does not come back");
    }
});

test("the first prompt of a new session is reachable when more than one page of events was missed", async (t) => {
    mockTimers(t);
    for (const total of [251, 1000]) {
        const h = setup();
        await h.controller.loadSession(SID);
        h.controller.setPrompt(TEXT);
        await h.controller.sendPrompt();
        await settle();
        h.record(1, "user.message", h.receipt());
        for (let seq = 2; seq <= total; seq++) h.record(seq, "session.info", { message: `m${seq}` });
        mock.timers.tick(10_000);
        await settle();
        assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
        const seqs = h.loadedSeqs();
        assert.deepEqual(seqs, h.server.map((e) => e.seq).slice(-seqs.length), `no hole in ${total} events`);
        assert.equal(h.history().hasOlderEvents, seqs[0] > 1, "older events can be reached by scrolling up");
    }
});

test("a reconnect after more than one page of a new session's events leaves the older ones reachable", async () => {
    const h = setup();
    await h.controller.loadSession(SID);
    for (let seq = 1; seq <= 251; seq++) h.record(seq, "session.info", { message: `m${seq}` });
    h.reconnect();
    await settle();
    assert.deepEqual([h.loadedSeqs()[0], h.loadedSeqs().at(-1), h.history().hasOlderEvents], [52, 251, true]);
    await h.controller.expandSessionHistory(SID);
    assert.deepEqual(h.loadedSeqs(), h.server.map((e) => e.seq));
});

test("the first prompt of a new session survives the same overtaking", async () => {
    const server = [];
    let release, held = false;
    const h = setup({ server, transport: {
        getSessionEvents: async (_id, after, limit) => {
            const rows = server.filter((e) => e.seq > (after || 0)).slice(0, limit);
            if (held) { held = false; await new Promise((resolve) => { release = resolve; }); }
            return rows;
        },
    } });
    await h.controller.loadSession(SID);
    h.controller.setPrompt(TEXT);
    await h.controller.sendPrompt();
    await settle();
    h.record(5, "user.message", h.receipt());
    held = true;
    h.reconnect();
    await settle();
    await h.push(6, "assistant.turn_start");
    release();
    await settle();
    assert.deepEqual([h.view().strip, h.view().inChat], [[], 1]);
    assert.deepEqual(h.loadedSeqs(), [5, 6]);
});

test("an inserted event keeps the live progress of a running native task", async () => {
    const h = setup();
    await h.send();
    await h.push(1006, "tool.execution_start", { toolName: "task", toolCallId: "call1", arguments: { description: "Inspect", agent_type: "swarm-explore" } });
    const startedAt = Date.parse(h.server.at(-1).createdAt);
    h.store.dispatch({ type: "history/set", sessionId: SID, history: applyNativeTaskSnapshot(h.history(), { version: 1, ownerId: "owner1", ownerStartedAt: startedAt, revision: 10, phase: "live",
        tasks: [{ id: "call1", toolCallId: "call1", status: "running", toolCalls: 3, preview: "Reading helpers", startedAt }] }, { sessionId: SID, seq: 12 }) });
    const task = () => h.history().chat.find((item) => item.kind === "native-task-group").tasks[0];
    assert.equal(task().preview, "Reading helpers");
    h.controller.mergeSessionEvents(SID, [h.record(1005, "user.message", h.receipt())]);
    assert.equal(h.view().inChat, 1);
    assert.deepEqual([task().status, task().preview, task().toolCalls], ["running", "Reading helpers", 3]);
});

// ── C: the page restarts ────────────────────────────────────────────────────

const ANN = { provider: "entra", subject: "ann" };
const BOB = { provider: "entra", subject: "bob" };

test("C: the page restarts while the prompt waits for its turn", async (t) => {
    const sentPrompts = fakeSentPrompts();
    const before = setup({ sentPrompts, principal: ANN });
    await before.send();
    const after = setup({ server: before.server, sentPrompts, principal: ANN });
    await after.controller.loadSession(SID);
    await settle();
    assertVisible(t, after.view());
    assert.deepEqual(after.view().strip, ["queued"]);
    assert.deepEqual(after.sends, [], "an accepted prompt is not sent again");
    await after.push(1004, "user.message", before.receipt());
    assert.deepEqual([after.view().strip, after.view().inChat], [[], 1]);
    assert.equal(sentPrompts.rows.size, 0, "a prompt the transcript shows is not kept");
});

test("C: a prompt that ran before the page restarted is only in the transcript", async () => {
    const sentPrompts = fakeSentPrompts();
    const before = setup({ sentPrompts, principal: ANN });
    await before.send();
    assert.equal(sentPrompts.rows.size, 1);
    before.record(1004, "user.message", before.receipt());
    const after = setup({ server: before.server, sentPrompts, principal: ANN });
    await after.controller.loadSession(SID);
    assert.deepEqual([after.view().strip, after.view().inChat], [[], 1]);
    assert.equal(sentPrompts.rows.size, 0);
});

/** A page that ends while the answer to its send is still out. */
async function lostAnswer(sentPrompts) {
    const calls = [];
    const before = setup({ sentPrompts, principal: ANN, transport: {
        sendMessage: (_id, text, options) => { calls.push({ text, ids: options.clientMessageIds }); return new Promise(() => {}); },
    } });
    before.record(1001, "assistant.message", { content: "previous answer" });
    await before.controller.loadSession(SID);
    before.controller.setPrompt(TEXT);
    void before.controller.sendPrompt();
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(sentPrompts.rows.size, 1, "the page kept the prompt");
    return { before, sent: calls[0] };
}

test("C: a send whose answer was lost stays visible, says why, and is never sent again by itself", async (t) => {
    mockTimers(t);
    const sentPrompts = fakeSentPrompts();
    const { before, sent } = await lostAnswer(sentPrompts);
    const after = setup({ server: before.server, sentPrompts, principal: ANN });
    await after.controller.loadSession(SID);
    await after.push(1002, "session.info", { message: "other work of the session" });
    await after.controller.dispatchPendingOutbox(SID);
    mock.timers.tick(60_000);
    await settle();
    // Without a receipt it may still wait on the server, past the ids the server remembers.
    assert.deepEqual([after.view().strip, after.sends], [["pending"], []]);
    assert.match(selectOutboxOverlayBlocks(after.store.getState()).blocks[0].notice, /before the server answered/);
    await after.push(1003, "user.message", { content: TEXT, clientMessageIds: sent.ids });
    assert.deepEqual([after.view().strip, after.view().inChat], [[], 1]);
    assert.equal(sentPrompts.rows.size, 0);
});

test("C: a send whose answer was lost can be cancelled after the reload", async () => {
    const sentPrompts = fakeSentPrompts();
    const { before } = await lostAnswer(sentPrompts);
    const cancelled = [];
    const after = setup({ server: before.server, sentPrompts, principal: ANN, transport: {
        cancelPendingMessage: async (_id, ids) => { cancelled.push(ids); },
    } });
    await after.controller.loadSession(SID);
    const [item] = after.controller.getSessionOutbox(SID);
    await after.controller.cancelOutboxItem(SID, item.id);
    assert.deepEqual([after.view().strip, sentPrompts.rows.size, cancelled], [[], 0, [item.clientMessageIds]]);
});

test("C: a prompt that waited behind the lost send was never sent, so it goes out once", async (t) => {
    mockTimers(t);
    const sentPrompts = fakeSentPrompts();
    const { before } = await lostAnswer(sentPrompts);
    before.controller.setPrompt("the second prompt");
    void before.controller.sendPrompt();
    await settle();
    const second = before.controller.getSessionOutbox(SID)[1];
    const after = setup({ server: before.server, sentPrompts, principal: ANN });
    await after.controller.loadSession(SID);
    assert.deepEqual(after.view().strip, ["pending", "pending"]);
    mock.timers.tick(1_000);
    await settle();
    assert.deepEqual(after.sends, [{ text: "the second prompt", ids: second.clientMessageIds }]);
    assert.deepEqual(after.view().strip, ["pending", "queued"]);
});

test("C: another user of the same tab does not see the prompt", async () => {
    const sentPrompts = fakeSentPrompts();
    const before = setup({ sentPrompts, principal: ANN });
    await before.send();
    const bob = setup({ server: before.server, sentPrompts, principal: BOB });
    await bob.controller.loadSession(SID);
    assert.deepEqual([bob.view().strip, bob.sends], [[], []]);
    const ann = setup({ server: before.server, sentPrompts, principal: ANN });
    await ann.controller.loadSession(SID);
    assert.deepEqual(ann.view().strip, ["queued"]);
});

test("C: a cancelled or refused prompt is not kept", async (t) => {
    mockTimers(t);
    const sentPrompts = fakeSentPrompts();
    const h = setup({ sentPrompts, principal: ANN, transport: { cancelPendingMessage: async () => {} } });
    await h.send();
    const [item] = h.controller.getSessionOutbox(SID);
    await h.controller.cancelOutboxItem(SID, item.id);
    assert.equal(sentPrompts.rows.size, 1, "kept until the server confirms the cancel");
    await h.push(1004, "pending_messages.cancelled", { clientMessageIds: item.clientMessageIds });
    assert.equal(sentPrompts.rows.size, 0);

    const refused = setup({ sentPrompts, principal: ANN, transport: {
        sendMessage: async () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); },
    } });
    await refused.controller.loadSession(SID);
    refused.controller.setPrompt(TEXT);
    await refused.controller.sendPrompt();
    assert.deepEqual(refused.controller.getSessionOutbox(SID).map((i) => i.phase), ["rejected"]);
    assert.equal(sentPrompts.rows.size, 0);
});

test("C: a prompt of a session that is gone is not kept", async () => {
    const sentPrompts = fakeSentPrompts();
    const h = setup({ sentPrompts, principal: ANN });
    await h.send();
    assert.equal(sentPrompts.rows.size, 1);
    h.controller.handleSessionGone(SID);
    assert.equal(sentPrompts.rows.size, 0);
});

test("C: a new page that may not read the session removes its kept prompts", async () => {
    const sentPrompts = fakeSentPrompts();
    const before = setup({ sentPrompts, principal: ANN });
    await before.send();
    assert.equal(sentPrompts.rows.size, 1);
    const refuse = async () => { throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN", status: 403 }); };
    const after = setup({ server: before.server, sentPrompts, principal: ANN, transport: { getSessionEvents: refuse, getSession: refuse } });
    await after.controller.loadSession(SID).catch(() => {});
    assert.equal(sentPrompts.rows.size, 0);
});
