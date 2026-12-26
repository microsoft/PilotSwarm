// Canvas comments in UI core: the pure model, the reducer slice and the
// controller methods, against a fake transport.
//
//   - Comment state lives per session and slot in UI core, not in the canvas
//     frame, so it survives a cleared canvas and an unmounted frame.
//   - Every merge keeps the newer row revision (`krev`). A deleted thread keeps
//     its deletion revision, so an older snapshot cannot revive it.
//   - Item and batch status come from server answers, never from local guesses.
//   - A new send gets a new batch id. "Send again" on a stale claimed batch
//     reuses its id; on a returned batch it is a new send.
//   - The portal fails closed: without the server's feature advert, no
//     comment controls and no comment requests.
import test from "node:test";
import assert from "node:assert/strict";
import {
    PilotSwarmUiController,
    appReducer,
    createInitialState,
    createStore,
    canvasKey,
    newCanvasCommentId,
    newCanvasCommentBatchId,
    canvasCommentThreadViews,
    canvasCommentOpenCount,
    myCanvasCommentSavedItems,
    canvasCommentRights,
    canvasCommentPageState,
    canvasCommentTidOfKey,
    canvasCommentItemStatus,
    canvasCommentBatchAction,
    selectCanvasComments,
    selectCanvasCommentsAvailable,
} from "../src/index.js";

const KEY = canvasKey("s1", 1);

function person(id, label = id) {
    return { kind: "user", id, label };
}

function thread(tid, { krev = 1, text = "Name the flag.", status = "saved", resolved = false, replies = [], rev = 5,
    canEdit = true, canDelete = true, override, createdAt = "2026-12-08T01:00:00.000Z" } = {}) {
    return {
        v: 1, tid, krev, anchor: { a: tid }, quote: `quote ${tid}`, rev, createdAt,
        author: person("p/me"), text, sent: status === "sent" && !canEdit ? 1 : 0, status, replies, resolved, canEdit, canDelete,
        ...(override ? { override } : {}),
    };
}

function reply(rid, { status = "saved", canEdit = true, canDelete = true, text = "More." } = {}) {
    return { rid, author: person("p/me"), createdAt: "2026-12-08T01:01:00.000Z", rev: 5, text, sent: 0, status, canEdit, canDelete };
}

function reduce(actions, state = createInitialState()) {
    return actions.reduce((s, a) => appReducer(s, a), state);
}

function entryOf(state, slot = 1) {
    return state.canvasComments.bySlotKey[canvasKey("s1", slot)];
}

// ── ids ────────────────────────────────────────────────────────────────────

test("thread and reply ids are 10 base-36 characters: 6 of time, 4 random", () => {
    const at = Date.UTC(2026, 11, 8, 1, 0, 0);
    const id = newCanvasCommentId(at, () => 0.5);
    assert.match(id, /^[0-9a-z]{10}$/);
    assert.equal(id.slice(0, 6), Math.floor(at / 1000).toString(36).padStart(6, "0").slice(-6));
    assert.equal(newCanvasCommentId(at + 1000, () => 0.5) > id, true, "a later id sorts after an earlier one");
    const many = new Set(Array.from({ length: 200 }, () => newCanvasCommentId()));
    assert.equal(many.size, 200);
});

test("batch ids are b- plus 10 characters, new every time", () => {
    const a = newCanvasCommentBatchId();
    const b = newCanvasCommentBatchId();
    assert.match(a, /^b-[0-9a-z]{10}$/);
    assert.notEqual(a, b);
});

test("an item key names its thread", () => {
    assert.equal(canvasCommentTidOfKey("cm/t/lq3k9x2a7f"), "lq3k9x2a7f");
    assert.equal(canvasCommentTidOfKey("cm/mode"), null);
    assert.equal(canvasCommentTidOfKey(""), null);
});

// ── reducer ────────────────────────────────────────────────────────────────

test("state is kept per session and slot, under canvasKey", () => {
    const s = reduce([
        { type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [thread("aaaaaa0001")], mode: { on: true, setRev: 5, krev: 2 },
            me: { canComment: true }, batches: [] },
        { type: "canvasComments/loaded", sessionId: "s1", slot: 2, threads: [thread("aaaaaa0002")] },
    ]);
    assert.deepEqual(Object.keys(s.canvasComments.bySlotKey).sort(), [KEY, canvasKey("s1", 2)].sort());
    const e = entryOf(s);
    assert.ok(e.threads.aaaaaa0001);
    assert.deepEqual(e.mode, { on: true, setRev: 5, krev: 2 });
    assert.deepEqual(e.me, { canComment: true });
    assert.equal(e.loading, false);
    assert.equal(e.error, null);
    assert.deepEqual(entryOf(s, 2).threads.aaaaaa0001, undefined);
});

test("a refused send returns its items: the batch decides their status; an equal-krev answer never replaces the row", () => {
    // The thread row does not change when the queue refuses a send (the batch
    // row is the commit point). The batch's new status makes the items saved
    // again; a late answer for the same krev cannot reorder that.
    const sentBatch = { batch: "b-aaaaaaaaa1", createdAt: "x", items: ["aaaaaa0001", "aaaaaa0001/bbbbbb0001"], status: "queued", stale: false };
    const queued = thread("aaaaaa0001", { krev: 5, status: "queued", canEdit: false, replies: [reply("bbbbbb0001", { status: "queued", canEdit: false, canDelete: false })] });
    let s = reduce([
        { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: queued },
        { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: sentBatch },
        { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: { ...sentBatch, status: "returned" } },
    ]);
    const [t] = canvasCommentThreadViews(entryOf(s));
    assert.equal(t.status, "saved");
    assert.equal(t.canEdit, true);
    assert.equal(t.replies[0].status, "saved");
    assert.equal(t.replies[0].canEdit, true);
    const late = thread("aaaaaa0001", { krev: 5, status: "queued", canEdit: false, text: "a stale copy" });
    const same = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: late });
    assert.equal(same, s, "an equal-krev answer changes nothing");
    assert.equal(canvasCommentThreadViews(entryOf(same))[0].status, "saved");
});

test("a thread update keeps the newer krev; an older or equal one is ignored", () => {
    let s = reduce([{ type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 3, text: "three" }) }]);
    const before = s;
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 2, text: "two" }) });
    assert.equal(s, before, "an older snapshot changes nothing");
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 3, text: "other" }) });
    assert.equal(s, before);
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 4, text: "four" }) });
    assert.equal(entryOf(s).threads.aaaaaa0001.text, "four");
});

test("a deleted thread keeps its deletion krev: an older snapshot or list cannot revive it", () => {
    let s = reduce([
        { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 3 }) },
        { type: "canvasComments/threadRemoved", sessionId: "s1", slot: 1, tid: "aaaaaa0001", krev: 4 },
    ]);
    assert.equal(entryOf(s).threads.aaaaaa0001, undefined);
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 3 }) });
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [thread("aaaaaa0001", { krev: 4 })] });
    assert.equal(entryOf(s).threads.aaaaaa0001, undefined);
    // A removal without a known revision is permanent (ids are never reused).
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0002", { krev: 1 }) });
    s = appReducer(s, { type: "canvasComments/threadRemoved", sessionId: "s1", slot: 1, tid: "aaaaaa0002" });
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0002", { krev: 99 }) });
    assert.equal(entryOf(s).threads.aaaaaa0002, undefined);
});

test("a full re-list drops threads it does not name, but keeps threads a live update brought in meanwhile", () => {
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true,
        threads: [thread("aaaaaa0001"), thread("aaaaaa0002")] }]);
    const since = entryOf(s).seq;
    // The re-list starts here; a live update lands before its answer.
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0003") });
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true, sinceSeq: since,
        threads: [thread("aaaaaa0001")] });
    assert.deepEqual(Object.keys(entryOf(s).threads).sort(), ["aaaaaa0001", "aaaaaa0003"]);
});

test("loading and error states ride on canvasComments/loaded", () => {
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, status: "loading" }]);
    assert.equal(entryOf(s).loading, true);
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, status: "error", error: "boom" });
    assert.equal(entryOf(s).loading, false);
    assert.equal(entryOf(s).error, "boom");
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [] });
    assert.equal(entryOf(s).error, null);
});

test("the mode keeps the newer mode-row krev", () => {
    let s = reduce([{ type: "canvasComments/modeUpdated", sessionId: "s1", slot: 1, mode: { on: true, setRev: 5, krev: 3 } }]);
    s = appReducer(s, { type: "canvasComments/modeUpdated", sessionId: "s1", slot: 1, mode: { on: false, setRev: 9, krev: 2 } });
    assert.deepEqual(entryOf(s).mode, { on: true, setRev: 5, krev: 3 });
    s = appReducer(s, { type: "canvasComments/modeUpdated", sessionId: "s1", slot: 1, mode: { on: false, setRev: 6, krev: 4 } });
    assert.deepEqual(entryOf(s).mode, { on: false, setRev: 6, krev: 4 });
});

test("item status is the server's: saved, queued or sent", () => {
    assert.equal(canvasCommentItemStatus({ status: "queued", sent: 0 }), "queued", "a live batch holds it");
    assert.equal(canvasCommentItemStatus({ status: "sent", sent: 1 }), "sent");
    assert.equal(canvasCommentItemStatus({ status: "saved", sent: 0 }), "saved");
    // Without a status: sent 1 is sent; a live batch the server answered makes it queued.
    assert.equal(canvasCommentItemStatus({ sent: 1 }), "sent");
    assert.equal(canvasCommentItemStatus({ sent: 0 }), "saved");
    const batches = {
        "b-1": { batch: "b-1", items: ["aaaaaa0001"], status: "claimed", stale: false },
        "b-2": { batch: "b-2", items: ["aaaaaa0002"], status: "returned", stale: false },
    };
    assert.equal(canvasCommentItemStatus({ sent: 0 }, { key: "aaaaaa0001", batches }), "queued");
    assert.equal(canvasCommentItemStatus({ sent: 0 }, { key: "aaaaaa0002", batches }), "saved", "a returned batch holds nothing");
    assert.equal(canvasCommentItemStatus(null), "saved");
});

test("queued and sent items are not my saved items and cannot be edited", () => {
    const queued = thread("aaaaaa0001", { status: "queued", canEdit: true });
    const s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        threads: [queued, thread("aaaaaa0002", { replies: [reply("rrrrrr0001", { status: "queued" })] })] }]);
    assert.deepEqual(myCanvasCommentSavedItems(entryOf(s)), [{ tid: "aaaaaa0002", rid: null }]);
    const r = canvasCommentRights(entryOf(s));
    assert.equal(r.canEditItem(queued), false, "even when a stale flag says it may");
    const views = canvasCommentThreadViews(entryOf(s));
    assert.equal(views[0].status, "queued");
    assert.equal(views[1].replies[0].status, "queued");
});

test("the batch action follows the server's status: same id for a stale claim, a new send for a returned batch", () => {
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "claimed", stale: true }), "send-again-same");
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "returned", stale: false }), "send-again-new");
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "claimed", stale: false }), null);
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "queued", stale: false }), null);
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "delivered", stale: false }), null);
    // Claimed is not stale until the server says so: no local clock.
    assert.equal(canvasCommentBatchAction({ batch: "b-1", status: "claimed", createdAt: "2000-01-01T00:00:00Z" }), null);
});

test("batches merge by id and can be removed; a re-list replaces them", () => {
    const b1 = { batch: "b-aaaaaaaaa1", createdAt: "2026-12-08T01:00:00.000Z", items: ["aaaaaa0001"], status: "queued", stale: false };
    let s = reduce([{ type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: b1 }]);
    assert.equal(entryOf(s).batches[b1.batch].status, "queued");
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: { ...b1, status: "returned" } });
    assert.equal(entryOf(s).batches[b1.batch].status, "returned");
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batchId: b1.batch, removed: true });
    assert.equal(entryOf(s).batches[b1.batch], undefined);
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: b1 });
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true, threads: [], batches: [] });
    assert.deepEqual(entryOf(s).batches, {});
});

// ── derived views ──────────────────────────────────────────────────────────

test("thread views: sorted, counted, open state, effective anchor, cleared marker", () => {
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [
        thread("aaaaaa0002", { createdAt: "2026-12-08T01:05:00.000Z", resolved: true, rev: 8 }),
        thread("aaaaaa0001", { replies: [reply("rrrrrr0001")], rev: 5,
            override: { anchor: { a: "moved" }, rev: 9, by: { kind: "agent", id: "a", label: "agent" } } }),
        thread("aaaaaa0003", { createdAt: "2026-12-08T01:06:00.000Z", rev: 6 }),
    ] }]);
    const views = canvasCommentThreadViews(entryOf(s), { clearedRev: 7 });
    assert.deepEqual(views.map((v) => v.tid), ["aaaaaa0001", "aaaaaa0002", "aaaaaa0003"]);
    assert.equal(views[0].count, 2);
    assert.equal(views[0].open, true);
    assert.deepEqual(views[0].effectiveAnchor, { a: "moved" });
    assert.equal(views[0].effectiveRev, 9);
    assert.equal(views[0].cleared, false, "the agent re-anchored it after the clear");
    assert.equal(views[1].open, false);
    assert.equal(views[1].cleared, false);
    assert.equal(views[2].cleared, true, "saw rev 6, the canvas was cleared at rev 7");
    assert.equal(canvasCommentOpenCount(entryOf(s)), 2);
});

test("my saved items are the saved items the server lets me edit", () => {
    const s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [
        thread("aaaaaa0001", { replies: [reply("rrrrrr0001"), reply("rrrrrr0002", { canEdit: false }), reply("rrrrrr0003", { status: "sent", canEdit: false })] }),
        thread("aaaaaa0002", { status: "sent", canEdit: false, replies: [reply("rrrrrr0004")] }),
        thread("aaaaaa0003", { canEdit: false }),
    ] }]);
    assert.deepEqual(myCanvasCommentSavedItems(entryOf(s)), [
        { tid: "aaaaaa0001", rid: null },
        { tid: "aaaaaa0001", rid: "rrrrrr0001" },
        { tid: "aaaaaa0002", rid: "rrrrrr0004" },
    ]);
});

test("rights come from me.canComment and the per-item flags; no me means no rights", () => {
    const t = thread("aaaaaa0001", { replies: [reply("rrrrrr0001", { canEdit: false, canDelete: false })] });
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [t], me: { canComment: true } }]);
    let r = canvasCommentRights(entryOf(s));
    assert.equal(r.canComment, true);
    assert.equal(r.canToggleMode, true);
    assert.equal(r.canResolve, true);
    assert.equal(r.canSend, true);
    assert.equal(r.canEditItem(t), true);
    assert.equal(r.canEditItem(t, t.replies[0]), false);
    assert.equal(r.canDeleteItem(t, t.replies[0]), false);
    s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [t], me: { canComment: false } }]);
    r = canvasCommentRights(entryOf(s));
    assert.equal(r.canComment, false);
    assert.equal(r.canSend, false);
    assert.equal(r.canResolve, false);
    r = canvasCommentRights(undefined);
    assert.equal(r.canComment, false);
    assert.equal(r.canEditItem(t), false);
});

test("the page state carries anchors, quotes, overrides and counts, never text or authors", () => {
    const s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        mode: { on: true, setRev: 5, krev: 1 },
        threads: [thread("aaaaaa0001", { replies: [reply("rrrrrr0001")], override: { anchor: { a: "x" }, rev: 9, by: person("agent") } })] }]);
    const page = canvasCommentPageState(entryOf(s), { gen: 3, docRev: 9, clearedRev: 0 });
    assert.deepEqual(page, {
        gen: 3, docRev: 9, on: true, canWrite: true, clearedRev: 0,
        threads: [{ tid: "aaaaaa0001", anchor: { a: "aaaaaa0001" }, quote: "quote aaaaaa0001", rev: 5,
            override: { anchor: { a: "x" }, rev: 9 }, count: 2, open: true }],
    });
    assert.doesNotMatch(JSON.stringify(page), /Name the flag|p\/me|More\./);
});

test("the feature advert gates everything: no advert, no rights", () => {
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true }, threads: [thread("aaaaaa0001")] }]);
    assert.equal(selectCanvasCommentsAvailable(s), false);
    let view = selectCanvasComments(s, "s1", 1);
    assert.equal(view.available, false);
    assert.equal(view.rights.canComment, false);
    s = appReducer(s, { type: "canvasComments/available", available: true });
    assert.equal(selectCanvasCommentsAvailable(s), true);
    view = selectCanvasComments(s, "s1", 1);
    assert.equal(view.available, true);
    assert.equal(view.rights.canComment, true);
    assert.equal(view.threads.length, 1);
    assert.equal(view.openCount, 1);
    assert.equal(selectCanvasComments(s, "s1", 1), view, "memoized on unchanged state");
});

// ── controller ─────────────────────────────────────────────────────────────

function fakeTransport(handler, extra = {}) {
    const calls = [];
    return {
        calls,
        listSessions: async () => [],
        subscribeSession: () => () => {},
        getCurrentUserProfile: async () => ({ provider: "t", subject: "u", profileSettings: {} }),
        getCanvasCommentsFeature: async () => ({ available: true }),
        canvasComments: async (sessionId, request) => {
            calls.push({ sessionId, request });
            return handler(request, calls.length);
        },
        ...extra,
    };
}

function controllerWith(transport, { available = true } = {}) {
    let state = createInitialState();
    state = appReducer(state, { type: "sessions/loaded", sessions: [{ sessionId: "s1", title: "One", status: "running" }] });
    state = appReducer(state, { type: "sessions/selected", sessionId: "s1" });
    if (available) state = appReducer(state, { type: "canvasComments/available", available: true });
    return new PilotSwarmUiController({ store: createStore(appReducer, state), transport });
}

test("the feature advert is read from the transport, and a missing one fails closed", async () => {
    const yes = controllerWith(fakeTransport(() => ({ ok: true })), { available: false });
    await yes.readCanvasCommentsFeature();
    assert.equal(selectCanvasCommentsAvailable(yes.getState()), true);
    for (const getCanvasCommentsFeature of [undefined, async () => ({ available: false }), async () => true, async () => { throw new Error("x"); }]) {
        const off = controllerWith(fakeTransport(() => ({ ok: true }), { getCanvasCommentsFeature }), { available: false });
        await off.readCanvasCommentsFeature();
        assert.equal(selectCanvasCommentsAvailable(off.getState()), false, "only { available: true } turns it on");
    }
    const no = controllerWith(fakeTransport(() => ({ ok: true }), { getCanvasCommentsFeature: undefined }), { available: false });
    await no.readCanvasCommentsFeature();
    const result = await no.loadCanvasComments("s1", 1);
    assert.equal(result.ok, false);
    assert.equal(no.transport.calls.length, 0, "no request without the advert");
});

test("load pages the list across nextAfter and replaces the slot state", async () => {
    const t = fakeTransport((req) => {
        if (!req.after) return { ok: true, threads: [thread("aaaaaa0001")], nextAfter: "aaaaaa0001", mode: { on: true, setRev: 4, krev: 1 },
            me: { canComment: true }, batches: [{ batch: "b-aaaaaaaaa1", createdAt: "x", items: [], status: "queued", stale: false }] };
        return { ok: true, threads: [thread("aaaaaa0002")], nextAfter: null };
    });
    const c = controllerWith(t);
    const result = await c.loadCanvasComments("s1", 1);
    assert.equal(result.ok, true);
    assert.deepEqual(t.calls.map((x) => x.request), [{ op: "list", slot: 1 }, { op: "list", slot: 1, after: "aaaaaa0001" }]);
    const e = entryOf(c.getState());
    assert.deepEqual(Object.keys(e.threads).sort(), ["aaaaaa0001", "aaaaaa0002"]);
    assert.equal(e.mode.on, true);
    assert.equal(e.me.canComment, true);
    assert.ok(e.batches["b-aaaaaaaaa1"]);
    assert.equal(e.loading, false);
});

test("a failed load keeps earlier threads and records the error", async () => {
    let fail = false;
    const t = fakeTransport(() => {
        if (fail) return { ok: false, code: "FORBIDDEN", error: "no" };
        return { ok: true, threads: [thread("aaaaaa0001")], nextAfter: null };
    });
    const c = controllerWith(t);
    await c.loadCanvasComments("s1", 1);
    fail = true;
    const result = await c.loadCanvasComments("s1", 1);
    assert.equal(result.ok, false);
    assert.ok(entryOf(c.getState()).threads.aaaaaa0001);
    assert.equal(entryOf(c.getState()).error, "no");
});

test("create sends a new 10-character tid, merges the answer, and a retry can reuse the tid", async () => {
    const t = fakeTransport((req) => ({ ok: true, thread: thread(req.tid, { text: req.text }) }));
    const c = controllerWith(t);
    const result = await c.createCanvasComment("s1", 1, { anchor: { a: 1 }, quote: "q", rev: 5, text: "Name it." });
    assert.equal(result.ok, true);
    assert.match(result.tid, /^[0-9a-z]{10}$/);
    const req = t.calls[0].request;
    assert.deepEqual(req, { op: "create", slot: 1, tid: result.tid, anchor: { a: 1 }, quote: "q", rev: 5, text: "Name it." });
    assert.equal(entryOf(c.getState()).threads[result.tid].text, "Name it.");
    await c.createCanvasComment("s1", 1, { tid: result.tid, anchor: { a: 1 }, quote: "q", rev: 5, text: "Name it." });
    assert.equal(t.calls[1].request.tid, result.tid);
});

test("create and reply with send carry a new batch id each time", async () => {
    const t = fakeTransport((req) => ({ ok: true, thread: thread(req.tid, { status: "sent", canEdit: false }),
        batch: { batch: req.send.batch, createdAt: "x", items: [req.tid], status: "queued", stale: false } }));
    const c = controllerWith(t);
    const a = await c.createCanvasComment("s1", 1, { anchor: {}, quote: "q", rev: 5, text: "now", send: true });
    const b = await c.replyCanvasComment("s1", 1, { tid: a.tid, rev: 5, text: "and this", send: true });
    assert.match(a.batch, /^b-[0-9a-z]{10}$/);
    assert.match(b.batch, /^b-[0-9a-z]{10}$/);
    assert.notEqual(a.batch, b.batch);
    assert.deepEqual(t.calls[1].request.send, { batch: b.batch });
    assert.match(t.calls[1].request.rid, /^[0-9a-z]{10}$/);
    assert.ok(entryOf(c.getState()).batches[a.batch]);
});

test("send posts my saved items with a new batch id; a retry after an error is a new send", async () => {
    let n = 0;
    const t = fakeTransport((req) => {
        if (req.op === "list") return { ok: true, me: { canComment: true }, nextAfter: null,
            threads: [thread("aaaaaa0001", { replies: [reply("rrrrrr0001")] }), thread("aaaaaa0002", { canEdit: false })] };
        n += 1;
        if (n === 1) throw new Error("network down");
        return { ok: true, batch: { batch: req.batch, createdAt: "x", items: ["aaaaaa0001"], status: "queued", stale: false },
            threads: [thread("aaaaaa0001", { krev: 2, status: "sent", canEdit: false, replies: [reply("rrrrrr0001", { status: "sent", canEdit: false })] })] };
    });
    const c = controllerWith(t);
    await c.loadCanvasComments("s1", 1);
    const first = await c.sendCanvasComments("s1", 1);
    assert.equal(first.ok, false);
    assert.equal(first.code, "NETWORK");
    const second = await c.sendCanvasComments("s1", 1);
    assert.equal(second.ok, true);
    const sends = t.calls.filter((x) => x.request.op === "send").map((x) => x.request);
    assert.equal(sends.length, 2, "no hidden automatic retry");
    assert.notEqual(sends[0].batch, sends[1].batch, "a new id for a new send");
    assert.deepEqual(sends[1].items, [{ tid: "aaaaaa0001", rid: null }, { tid: "aaaaaa0001", rid: "rrrrrr0001" }]);
    assert.equal(second.batch, sends[1].batch);
    assert.equal(entryOf(c.getState()).threads.aaaaaa0001.status, "sent");
    assert.equal(entryOf(c.getState()).batches[sends[1].batch].status, "queued");
    assert.equal(entryOf(c.getState()).batches[sends[0].batch], undefined, "a failed attempt leaves no batch behind");
});

test("send again on a stale claimed batch reuses its id and items; a returned batch gets a new id", async () => {
    const t = fakeTransport((req) => ({ ok: true, batch: { batch: req.batch, createdAt: "x", items: req.items.map((i) => (i.rid ? `${i.tid}/${i.rid}` : i.tid)), status: "queued", stale: false } }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        threads: [thread("aaaaaa0003")],
        batches: [
            { batch: "b-stale00001", createdAt: "x", items: ["aaaaaa0001", "aaaaaa0002/rrrrrr0001"], status: "claimed", stale: true },
            { batch: "b-returned01", createdAt: "x", items: ["aaaaaa0003"], status: "returned", stale: false },
        ] });
    const same = await c.sendCanvasComments("s1", 1, { batch: "b-stale00001" });
    assert.equal(same.ok, true);
    assert.deepEqual(t.calls[0].request, { op: "send", slot: 1, batch: "b-stale00001",
        items: [{ tid: "aaaaaa0001", rid: null }, { tid: "aaaaaa0002", rid: "rrrrrr0001" }] });
    const fresh = await c.sendCanvasComments("s1", 1, { batch: "b-returned01" });
    assert.equal(fresh.ok, true);
    assert.notEqual(t.calls[1].request.batch, "b-returned01", "a returned batch is a new send");
    assert.match(t.calls[1].request.batch, /^b-[0-9a-z]{10}$/);
    assert.deepEqual(t.calls[1].request.items, [{ tid: "aaaaaa0003", rid: null }]);
    const refused = await c.sendCanvasComments("s1", 1, { batch: "b-unknown001" });
    assert.equal(refused.ok, false);
    assert.equal(t.calls.length, 2);
});

test("a send that queues items of a returned batch drops that batch, as the server does; other returned batches stay", async () => {
    const t = fakeTransport((req) => ({ ok: true, batch: { batch: req.batch, createdAt: "x", items: req.items.map((i) => (i.rid ? `${i.tid}/${i.rid}` : i.tid)), status: "queued", stale: false } }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        threads: [thread("aaaaaa0003"), thread("aaaaaa0004")],
        batches: [
            { batch: "b-returned01", createdAt: "x", items: ["aaaaaa0003"], status: "returned", stale: false },
            { batch: "b-returned02", createdAt: "x", items: ["aaaaaa0004"], status: "returned", stale: false },
        ] });
    const again = await c.sendCanvasComments("s1", 1, { batch: "b-returned01" });
    assert.equal(again.ok, true);
    const batches = entryOf(c.getState()).batches;
    assert.equal(batches["b-returned01"], undefined, "the returned send is done with");
    assert.equal(batches["b-returned02"].status, "returned", "a returned send of other items stays");
    assert.equal(batches[again.batch].status, "queued");
});

test("send with nothing saved does not call the server", async () => {
    const t = fakeTransport(() => ({ ok: true }));
    const c = controllerWith(t);
    const result = await c.sendCanvasComments("s1", 1);
    assert.equal(result.ok, false);
    assert.equal(t.calls.length, 0);
});

test("F-5: a send takes at most 300 saved items, oldest first; the rest stay saved for the next send", async () => {
    const tid = (i) => `t${String(i).padStart(9, "0")}`;
    const at = (i) => new Date(Date.UTC(2026, 11, 8, 0, 0, 0) + i * 1000).toISOString();
    // Listed newest first; one reply on the oldest thread was saved last.
    const threads = Array.from({ length: 305 }, (_, k) => 304 - k).map((i) => thread(tid(i), { createdAt: at(i),
        replies: i === 0 ? [{ ...reply("rrrrrr0001"), createdAt: at(400) }] : [] }));
    const t = fakeTransport((req) => (req.op === "list"
        ? { ok: true, me: { canComment: true }, nextAfter: null, threads }
        : { ok: true, batch: { batch: req.batch, createdAt: "x", items: req.items.map((i) => (i.rid ? `${i.tid}/${i.rid}` : i.tid)), status: "queued", stale: false } }));
    const c = controllerWith(t);
    await c.loadCanvasComments("s1", 1);
    assert.equal(myCanvasCommentSavedItems(entryOf(c.getState())).length, 306);
    const first = await c.sendCanvasComments("s1", 1);
    assert.equal(first.ok, true);
    const sent = t.calls.filter((x) => x.request.op === "send").map((x) => x.request.items);
    assert.equal(sent[0].length, 300);
    assert.deepEqual(sent[0].slice(0, 2), [{ tid: tid(0), rid: null }, { tid: tid(1), rid: null }]);
    assert.deepEqual(sent[0].at(-1), { tid: tid(299), rid: null });
    assert.equal(first.remaining, 6);
    assert.equal(myCanvasCommentSavedItems(entryOf(c.getState())).length, 6, "the rest stay saved");
    const second = await c.sendCanvasComments("s1", 1);
    assert.equal(second.ok, true);
    assert.equal(second.remaining, 0);
    assert.deepEqual(t.calls.filter((x) => x.request.op === "send")[1].request.items.at(-1), { tid: tid(0), rid: "rrrrrr0001" });
});

test("edit, delete and resolve send exactly the contract fields", async () => {
    const t = fakeTransport((req) => {
        if (req.op === "delete" && !req.rid) return { ok: true, krev: 10 };
        return { ok: true, thread: thread("aaaaaa0001", { krev: 5 + t.calls.length }) };
    });
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 4 }) });
    await c.editCanvasComment("s1", 1, { tid: "aaaaaa0001", text: "new", expectRev: 4 });
    await c.editCanvasComment("s1", 1, { tid: "aaaaaa0001", rid: "rrrrrr0001", text: "r", expectRev: 6 });
    await c.resolveCanvasComment("s1", 1, { tid: "aaaaaa0001", resolved: true });
    await c.deleteCanvasComment("s1", 1, { tid: "aaaaaa0001", rid: "rrrrrr0001", expectRev: 7 });
    await c.deleteCanvasComment("s1", 1, { tid: "aaaaaa0001", expectRev: 9 });
    assert.deepEqual(t.calls.map((x) => x.request), [
        { op: "edit", slot: 1, tid: "aaaaaa0001", text: "new", expectRev: 4 },
        { op: "edit", slot: 1, tid: "aaaaaa0001", rid: "rrrrrr0001", text: "r", expectRev: 6 },
        { op: "resolve", slot: 1, tid: "aaaaaa0001", resolved: true },
        { op: "delete", slot: 1, tid: "aaaaaa0001", rid: "rrrrrr0001", expectRev: 7 },
        { op: "delete", slot: 1, tid: "aaaaaa0001", expectRev: 9 },
    ]);
    assert.equal(entryOf(c.getState()).threads.aaaaaa0001, undefined, "a deleted thread leaves the list");
    assert.equal(entryOf(c.getState()).removed.aaaaaa0001, 10, "with its deletion krev");
});

test("a conflict is returned as is and changes nothing", async () => {
    const t = fakeTransport(() => ({ ok: false, code: "CONFLICT", error: "changed", changed: ["cm/t/aaaaaa0001"] }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0001", { krev: 4 }) });
    const before = c.getState();
    const result = await c.editCanvasComment("s1", 1, { tid: "aaaaaa0001", text: "x", expectRev: 3 });
    assert.deepEqual(result, { ok: false, code: "CONFLICT", error: "changed", changed: ["cm/t/aaaaaa0001"] });
    assert.equal(c.getState().canvasComments, before.canvasComments);
});

test("a transport error with a structured body answers that body", async () => {
    const t = fakeTransport(() => { throw Object.assign(new Error("403"), { status: 403, body: { ok: false, code: "FORBIDDEN", error: "origin" } }); });
    const c = controllerWith(t);
    const result = await c.resolveCanvasComment("s1", 1, { tid: "aaaaaa0001", resolved: true });
    assert.deepEqual(result, { ok: false, code: "FORBIDDEN", error: "origin" });
});

test("the mode toggle sends the mode row krev; a conflict reloads the mode", async () => {
    const t = fakeTransport((req) => {
        if (req.op === "mode") return t.calls.length === 1
            ? { ok: true, mode: { on: true, setRev: 7, krev: 3 } }
            : { ok: false, code: "CONFLICT", error: "stale" };
        return { ok: true, threads: [], nextAfter: null, mode: { on: false, setRev: 8, krev: 5 } };
    });
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/modeUpdated", sessionId: "s1", slot: 1, mode: { on: false, setRev: 2, krev: 2 } });
    await c.setCanvasCommentMode("s1", 1, { on: true, rev: 7 });
    assert.deepEqual(t.calls[0].request, { op: "mode", slot: 1, on: true, rev: 7, expectRev: 2 });
    assert.deepEqual(entryOf(c.getState()).mode, { on: true, setRev: 7, krev: 3 });
    const r = await c.setCanvasCommentMode("s1", 1, { on: false, rev: 7 });
    assert.equal(r.code, "CONFLICT");
    assert.deepEqual(t.calls[1].request.expectRev, 3);
    assert.equal(t.calls[2].request.op, "list");
    assert.deepEqual(entryOf(c.getState()).mode, { on: false, setRev: 8, krev: 5 });
});

// ── live events ────────────────────────────────────────────────────────────

function liveEvent(eventType, seq, data) {
    return { seq, sessionId: "s1", eventType, createdAt: new Date().toISOString(), data };
}

async function settle() {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

for (const eventType of ["session.fifo_overflow", "pending_messages.cancelled", "user.message"]) {
    test(`a ${eventType} naming my open batch reconciles it with the event's seq`, async () => {
        const status = eventType === "user.message" ? "delivered" : "returned";
        const t = fakeTransport((req) => ({ ok: true, batch: { batch: req.batch, createdAt: "x", items: ["aaaaaa0001"], status, stale: false },
            threads: [thread("aaaaaa0001", { krev: 9 })] }));
        const c = controllerWith(t);
        c.dispatch({ type: "canvasComments/batchUpdated", sessionId: "s1", slot: 2,
            batch: { batch: "b-aaaaaaaaa1", createdAt: "x", items: ["aaaaaa0001"], status: "queued", stale: false } });
        c.mergeSessionEvent("s1", liveEvent(eventType, 41, { content: "[canvas-comments] {}", clientMessageIds: ["other"] }));
        await settle();
        assert.equal(t.calls.length, 0, "another id is not mine");
        c.mergeSessionEvent("s1", liveEvent(eventType, 42, { content: "[canvas-comments] {}", clientMessageIds: ["cm:1:b-aaaaaaaaa1", "b-aaaaaaaaa1"] }));
        await settle();
        assert.equal(t.calls.length, 0, "a plain id or another slot's queue id is not mine");
        c.mergeSessionEvent("s1", liveEvent(eventType, 43, { content: "[canvas-comments] {}", clientMessageIds: ["cm:2:b-aaaaaaaaa1"] }));
        await settle();
        assert.deepEqual(t.calls.map((x) => x.request), [{ op: "reconcile", slot: 2, batch: "b-aaaaaaaaa1", seq: 43 }]);
        const e = entryOf(c.getState(), 2);
        assert.equal(e.batches["b-aaaaaaaaa1"].status, status, "the status is the server's answer");
        assert.equal(e.threads.aaaaaa0001.krev, 9);
    });
}

test("a returned or delivered batch is not reconciled again; a claimed one is", async () => {
    const t = fakeTransport((req) => ({ ok: true, batch: { batch: req.batch, createdAt: "x", items: [], status: "returned", stale: false } }));
    const c = controllerWith(t);
    for (const [batch, status] of [["b-aaaaaaaaa1", "returned"], ["b-aaaaaaaaa2", "delivered"], ["b-aaaaaaaaa3", "claimed"]]) {
        c.dispatch({ type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1,
            batch: { batch, createdAt: "x", items: [], status, stale: false } });
    }
    c.mergeSessionEvent("s1", liveEvent("session.fifo_overflow", 50, { clientMessageIds: ["cm:1:b-aaaaaaaaa1", "cm:1:b-aaaaaaaaa2", "cm:1:b-aaaaaaaaa3"] }));
    await settle();
    assert.deepEqual(t.calls.map((x) => x.request), [{ op: "reconcile", slot: 1, batch: "b-aaaaaaaaa3", seq: 50 }]);
});

test("a cm/t invalidation gets the thread and merges it; a deletion keeps its krev", async () => {
    const t = fakeTransport((req) => (req.tid === "aaaaaa0001"
        ? { ok: true, thread: thread("aaaaaa0001", { krev: 7, text: "fresh" }) }
        : { ok: false, code: "NOT_FOUND", error: "gone", krev: 12 }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [thread("aaaaaa0001", { krev: 6 }), thread("aaaaaa0002", { krev: 6 })] });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/t/aaaaaa0001", rev: 7, op: "put" } });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/t/aaaaaa0002", rev: 12, op: "delete" } });
    await settle();
    assert.deepEqual(t.calls.map((x) => x.request).sort((a, b) => a.tid.localeCompare(b.tid)),
        [{ op: "get", slot: 1, tid: "aaaaaa0001" }, { op: "get", slot: 1, tid: "aaaaaa0002" }]);
    const e = entryOf(c.getState());
    assert.equal(e.threads.aaaaaa0001.text, "fresh");
    assert.equal(e.threads.aaaaaa0002, undefined);
    assert.equal(e.removed.aaaaaa0002, 12);
});

test("invalidations for an unwatched slot are ignored; a stale invalidation does not call get", async () => {
    const t = fakeTransport(() => ({ ok: true }));
    const c = controllerWith(t);
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 3, key: "cm/t/aaaaaa0001", rev: 2, op: "put" } });
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [thread("aaaaaa0001", { krev: 6 })] });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/t/aaaaaa0001", rev: 6, op: "put" } });
    await settle();
    assert.equal(t.calls.length, 0);
});

test("cm/ events never reach canvas page listeners; app keys still do", () => {
    const c = controllerWith(fakeTransport(() => ({ ok: true })));
    const seen = [];
    c.subscribeCanvasKv("s1", (data) => seen.push(data.key));
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/t/aaaaaa0001", rev: 2, op: "put" } });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/mode", rev: 2, op: "put" } });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "app/x", rev: 2, op: "put", value: 1 } });
    assert.deepEqual(seen, ["app/x"]);
});

test("a cm/mode invalidation reloads the mode for a watched slot", async () => {
    const t = fakeTransport(() => ({ ok: true, threads: [], nextAfter: null, mode: { on: true, setRev: 9, krev: 4 } }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [], mode: { on: false, setRev: 1, krev: 1 } });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/mode", rev: 4, op: "put" } });
    await settle();
    assert.equal(t.calls[0].request.op, "list");
    assert.deepEqual(entryOf(c.getState()).mode, { on: true, setRev: 9, krev: 4 });
});

test("a socket reconnect re-lists every watched slot of the session", async () => {
    let onResubscribe = null;
    const t = fakeTransport(() => ({ ok: true, threads: [], nextAfter: null }), {
        subscribeSession: (_sid, _onEvent, resub) => { onResubscribe = resub; return () => {}; },
        getSessionEvents: async () => [],
    });
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [] });
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 3, threads: [] });
    c.attachActiveSession("s1");
    assert.equal(typeof onResubscribe, "function");
    onResubscribe();
    await settle();
    const lists = t.calls.filter((x) => x.request.op === "list").map((x) => x.request.slot).sort();
    assert.deepEqual(lists, [1, 3]);
});

test("the transient canvas_comments_resync event re-lists every watched slot (T6 wiring)", async () => {
    let onEvent = null;
    const t = fakeTransport(() => ({ ok: true, threads: [], nextAfter: null }), {
        subscribeSession: (_sid, handler) => { onEvent = handler; return () => {}; },
        getSessionEvents: async () => [],
    });
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 2, threads: [] });
    c.attachActiveSession("s1");
    await settle();
    t.calls.length = 0;
    onEvent({ eventType: "session.canvas_comments_resync", sessionId: "s1", transient: true });
    await settle();
    assert.deepEqual(t.calls.map((x) => x.request), [{ op: "list", slot: 2 }]);
});

// ── integrated code review fixes ───────────────────────────────────────────

const BATCH = (status, over = {}) => ({ batch: "b-aaaaaaaaa1", createdAt: "2026-12-08T01:00:00.000Z", items: ["aaaaaa0001"], status, stale: false, ...over });

test("IC-3: a batch never moves back from a settled status, by an update or by a list that started before it", () => {
    let s = reduce([{ type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("claimed") }]);
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("queued") });
    assert.equal(entryOf(s).batches["b-aaaaaaaaa1"].status, "queued");
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("claimed") });
    assert.equal(entryOf(s).batches["b-aaaaaaaaa1"].status, "queued", "claimed does not replace queued");
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("delivered") });
    for (const stale of ["claimed", "queued"]) {
        s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH(stale) });
        assert.equal(entryOf(s).batches["b-aaaaaaaaa1"].status, "delivered", `${stale} does not replace delivered`);
        s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true, threads: [], batches: [BATCH(stale)] });
        assert.equal(entryOf(s).batches["b-aaaaaaaaa1"].status, "delivered", `a stale list with ${stale} does not replace delivered`);
    }
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("claimed", { batch: "b-aaaaaaaaa2" }) });
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("claimed", { batch: "b-aaaaaaaaa2", stale: true }) });
    assert.equal(entryOf(s).batches["b-aaaaaaaaa2"].stale, true, "the same status takes the newer answer");
});

test("IC-3: a cm/b invalidation and an outcome for a batch this tab does not know re-list the slot once", async () => {
    const t = fakeTransport(() => ({ ok: true, threads: [], nextAfter: null,
        batches: [BATCH("delivered")] }));
    const c = controllerWith(t);
    c.canvasCommentRelistDelayMs = 20;
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, threads: [] });
    // Another tab settles a send; a receipt arrives before this tab's own request registered the batch.
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/b/b-aaaaaaaaa1", rev: 3, op: "put" } });
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 1, key: "cm/b/b-aaaaaaaaa1", rev: 4, op: "put" } });
    c.mergeSessionEvent("s1", liveEvent("user.message", 60, { content: "[canvas-comments] {}", clientMessageIds: ["cm:1:b-aaaaaaaaa9"] }));
    c.mergeSessionEvent("s1", { eventType: "session.canvas_kv", sessionId: "s1", transient: true, data: { slot: 3, key: "cm/b/b-aaaaaaaaa1", rev: 4, op: "put" } });
    await settle();
    assert.equal(t.calls.length, 0, "coalesced: nothing yet");
    await new Promise((r) => setTimeout(r, 60));
    await settle();
    assert.deepEqual(t.calls.map((x) => x.request), [{ op: "list", slot: 1 }], "one list, for the watched slot only");
    assert.equal(entryOf(c.getState()).batches["b-aaaaaaaaa1"].status, "delivered");
});

test("IC-5: a create with send that saved the thread but did not send it merges the saved thread", async () => {
    const t = fakeTransport((req) => ({ ok: false, code: "CONFLICT", error: "Not sent: the session has ended",
        thread: thread(req.tid, { krev: 4, status: "saved" }) }));
    const c = controllerWith(t);
    const r = await c.createCanvasComment("s1", 1, { anchor: {}, quote: "q", rev: 5, text: "now", send: true });
    assert.equal(r.ok, false);
    assert.equal(r.thread.tid, r.tid);
    assert.equal(entryOf(c.getState()).threads[r.tid].krev, 4, "the saved thread is shown");
    const reply = fakeTransport((req) => ({ ok: false, code: "QUOTA", error: "Too many sends are waiting for the agent.",
        thread: thread(req.tid, { krev: 6, replies: [reply2(req.rid)] }) }));
    function reply2(rid) { return { rid, author: person("p/me"), createdAt: "x", rev: 5, text: "r", sent: 0, status: "saved", canEdit: true, canDelete: true }; }
    const c2 = controllerWith(reply);
    const rr = await c2.replyCanvasComment("s1", 1, { tid: "aaaaaa0001", rev: 5, text: "r", send: true });
    assert.equal(entryOf(c2.getState()).threads.aaaaaa0001.replies[0].rid, rr.rid);
});

// ── second review fixes ────────────────────────────────────────────────────

test("IC-3: item status follows the slot's batches, not the thread revision: a returned batch makes its items saved again", () => {
    const sent = BATCH("queued", { items: ["aaaaaa0001", "aaaaaa0001/rrrrrr0001"] });
    let s = reduce([
        { type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
            threads: [thread("aaaaaa0001", { krev: 4, status: "queued", canEdit: false, replies: [reply("rrrrrr0001", { status: "queued", canEdit: false, canDelete: false })] })] },
        { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: sent },
    ]);
    let [view] = canvasCommentThreadViews(entryOf(s));
    assert.equal(view.status, "queued");
    assert.equal(view.replies[0].status, "queued");
    assert.deepEqual(myCanvasCommentSavedItems(entryOf(s)), []);
    // The batch returns. The thread row did not change, so no thread answer comes with a newer revision.
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: { ...sent, status: "returned" } });
    assertKrev(s, "aaaaaa0001", 4);
    [view] = canvasCommentThreadViews(entryOf(s));
    assert.equal(view.status, "saved", "the returned batch holds nothing");
    assert.equal(view.replies[0].status, "saved");
    assert.equal(view.canEdit, true, "an item of my own send is mine to edit again");
    assert.equal(view.replies[0].canEdit, true);
    assert.equal(view.replies[0].canDelete, true);
    assert.deepEqual(myCanvasCommentSavedItems(entryOf(s)), [{ tid: "aaaaaa0001", rid: null }, { tid: "aaaaaa0001", rid: "rrrrrr0001" }]);
    assert.equal(canvasCommentRights(entryOf(s)).canEditItem(view), true);
    // A new send of the same items queues them again.
    s = appReducer(s, { type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: BATCH("claimed", { batch: "b-aaaaaaaaa2", items: ["aaaaaa0001"] }) });
    [view] = canvasCommentThreadViews(entryOf(s));
    assert.equal(view.status, "queued");
    assert.equal(view.canEdit, false);
    assert.equal(view.replies[0].status, "saved");
    // A sent flag always wins.
    assert.equal(canvasCommentItemStatus({ sent: 1, status: "saved" }, { key: "aaaaaa0001", batches: entryOf(s).batches }), "sent");
    // The server's status is used only for items none of my batches name (another person's send).
    const batches = { "b-2": { batch: "b-2", items: ["aaaaaa0002"], status: "returned", stale: false } };
    assert.equal(canvasCommentItemStatus({ sent: 0, status: "queued" }, { key: "aaaaaa0002", batches }), "saved");
    assert.equal(canvasCommentItemStatus({ sent: 0, status: "queued" }, { key: "aaaaaa0009", batches }), "queued");
});

function assertKrev(state, tid, krev) {
    assert.equal(entryOf(state).threads[tid].krev, krev);
}

test("IC-3: a list that started after the last update refreshes item status at the same thread revision; an older list does not", () => {
    // Another person's comment, queued by their send (a batch this tab never sees).
    let s = reduce([{ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        threads: [thread("aaaaaa0002", { krev: 2, status: "queued", canEdit: false })] }]);
    const since = entryOf(s).seq;
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true, sinceSeq: since,
        threads: [thread("aaaaaa0002", { krev: 2, status: "saved", canEdit: false })], batches: [] });
    assert.equal(canvasCommentThreadViews(entryOf(s))[0].status, "saved", "their send returned: the fresh list says so");
    assertKrev(s, "aaaaaa0002", 2);
    // A list that started before a newer answer for that thread does not replace it.
    const before = entryOf(s).seq;
    s = appReducer(s, { type: "canvasComments/threadUpdated", sessionId: "s1", slot: 1, thread: thread("aaaaaa0002", { krev: 3, status: "queued", canEdit: false }) });
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1, replace: true, sinceSeq: before,
        threads: [thread("aaaaaa0002", { krev: 3, status: "saved", canEdit: false })], batches: [] });
    assert.equal(canvasCommentThreadViews(entryOf(s))[0].status, "queued");
    // A list without a start point (an append page) never replaces a view at the same revision.
    s = appReducer(s, { type: "canvasComments/loaded", sessionId: "s1", slot: 1,
        threads: [thread("aaaaaa0002", { krev: 3, status: "saved", canEdit: false })] });
    assert.equal(canvasCommentThreadViews(entryOf(s))[0].status, "queued");
});

test("IC-6: a delivered batch with items edited after the send keeps them saved and offers to send them again", async () => {
    const delivered = BATCH("delivered", { items: ["aaaaaa0001", "aaaaaa0002"], edited: ["aaaaaa0002"] });
    assert.equal(canvasCommentBatchAction(delivered), "send-again-edited");
    assert.equal(canvasCommentBatchAction({ ...delivered, edited: [] }), null);
    assert.equal(canvasCommentBatchAction(BATCH("delivered")), null, "a server without edited");
    const t = fakeTransport((req) => ({ ok: true, batch: { batch: req.batch, createdAt: "x", items: req.items.map((i) => i.tid), status: "queued", stale: false, edited: [] } }));
    const c = controllerWith(t);
    c.dispatch({ type: "canvasComments/loaded", sessionId: "s1", slot: 1, me: { canComment: true },
        threads: [thread("aaaaaa0001", { krev: 3, status: "sent", canEdit: false }), thread("aaaaaa0002", { krev: 3, status: "queued", canEdit: false })] });
    c.dispatch({ type: "canvasComments/batchUpdated", sessionId: "s1", slot: 1, batch: delivered });
    const views = canvasCommentThreadViews(entryOf(c.getState()));
    assert.deepEqual(views.map((v) => v.status), ["sent", "saved"], "the edited item stays saved");
    const r = await c.sendCanvasComments("s1", 1, { batch: delivered.batch });
    assert.equal(r.ok, true);
    assert.equal(t.calls[0].request.op, "send");
    assert.notEqual(t.calls[0].request.batch, delivered.batch, "a new send");
    assert.deepEqual(t.calls[0].request.items, [{ tid: "aaaaaa0002", rid: null }], "only the edited items");
});
