/**
 * Canvas comment operations (canvas-comments.ts) against an in-memory store that follows the SQL rules of
 * migrations 0064 and 0106: CAS, tombstones, create-only cm/ keys, the thread budget and the value caps.
 *
 * Covers: every operation by role and state, idempotent replays, races, the send protocol and its faults
 * (claim, enqueue, queue; overflow, cancel, delivery; reconcile by one event and by a list scan), comment mode,
 * re-anchoring and the auto-on after a draw.
 *
 * Run: node --test test/unit/canvas-comments.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { canvasCommentOp, canvasCommentAutoOn, describeCanvasCommentAnchor, CANVAS_COMMENTS_MESSAGE_PREFIX } from "../../dist/canvas-comments.js";
import { extractCanvasAppManifest } from "../../dist/canvas-app-manifest.js";

const SID = "s-comments";
const user = (subject, extra = {}) => ({ kind: "user", provider: "test", subject, isAdmin: false, label: subject[0].toUpperCase() + subject.slice(1), ...extra });
const OWNER = user("olga");
const WRITER = user("wes");
const WRITER2 = user("wyn");
const READER = user("rita");
const TARGETED_READER = user("tom");
const STRANGER = user("sam");
const ADMIN = user("ada", { isAdmin: true });
const SCOPED_ADMIN = user("sid"); // an admin whose scope excludes this session: the door passes isAdmin false
const GHOST = user("gus"); // no access snapshot at all
const AGENT = { kind: "agent", sessionId: SID };
const LINK = { kind: "link", writerId: "link", label: null, writeEnabled: false };

const ANCHOR = { kind: "text", start: { target: { tag: "p", id: "rollout", text: "The old scheduler stays.", hash: "a".repeat(64), same: { count: 1, index: 0, prev: "", next: "" } }, offset: 0 }, end: { target: { tag: "p", id: "rollout", text: "The old scheduler stays.", hash: "a".repeat(64), same: { count: 1, index: 0, prev: "", next: "" } }, offset: 13 }, prefix: "", suffix: " stays." };
const QUOTE = "The old scheduler";

let seq = 0;
/** A thread, reply or batch id: 10 base-36 characters, unique in this file. */
const nextId = () => (++seq).toString(36).padStart(10, "0");
const tid = () => nextId();
const bid = () => `b-${nextId()}`;

function snapshotFor(subject, visibility) {
    switch (subject) {
        case "olga": return { rootSessionId: SID, isSystem: false, visibility, owner: { provider: "test", subject: "olga" }, viewerIsOwner: true, viewerShareAccess: null };
        case "wes": case "wyn": return { rootSessionId: SID, isSystem: false, visibility, owner: null, viewerIsOwner: false, viewerShareAccess: "write" };
        case "rita": return { rootSessionId: SID, isSystem: false, visibility, owner: null, viewerIsOwner: false, viewerShareAccess: "read" };
        case "tom": return { rootSessionId: SID, isSystem: false, visibility: "shared_write", owner: null, viewerIsOwner: false, viewerShareAccess: "read" };
        case "gus": return null;
        default: return { rootSessionId: SID, isSystem: false, visibility, owner: null, viewerIsOwner: false, viewerShareAccess: null };
    }
}

/** The store of one session: canvas KV rows, events, access and the canvas record. */
function makeStore(opts = {}) {
    const rows = new Map();
    const events = [];
    const writes = [];
    let clock = Date.parse("2026-12-08T00:00:00Z");
    const stamp = () => new Date(clock++).toISOString();
    const s = {
        rows, events, writes,
        visibility: opts.visibility ?? "private",
        settings: { comments: true, clearedRev: 0, drawnRev: 5, ...(opts.settings ?? {}) },
        kvSettings: { kvAccess: "readers", kvManifest: { write: "viewers", shared: ["*"] }, latestRev: 5 },
        /** Runs once before the next write of `key` reaches the rows (a racing writer). */
        beforeWriteOf: new Map(),
        /** The next put of `key` answers this store status (a refusal that is not a conflict). */
        failWriteOf: new Map(),
        async getSessionAccess(_sid, viewer) { return snapshotFor(viewer.subject, s.visibility); },
        async getCanvasKvSettings() { return s.kvSettings; },
        async getCanvasCommentSettings() { return { ...s.settings }; },
        async setCanvasCommentSettings(_sid, _slot, v) {
            if (v.rev >= s.settings.drawnRev) s.settings.comments = v.comments;
            s.settings.clearedRev = Math.max(s.settings.clearedRev, v.clearedRev);
            s.settings.drawnRev = Math.max(s.settings.drawnRev, v.rev);
        },
        async canvasKvGet(_sid, slot, key) {
            const row = rows.get(`${slot}|${key}`);
            return row && !row.deleted ? { key, value: structuredClone(row.value), rev: row.rev, updatedAt: row.updatedAt } : null;
        },
        async canvasKvList(_sid, slot, prefix, limit, after, exclude) {
            return [...rows.entries()]
                .filter(([k, r]) => k.startsWith(`${slot}|`) && !r.deleted)
                .map(([k, r]) => ({ key: k.slice(k.indexOf("|") + 1), value: structuredClone(r.value), rev: r.rev, updatedAt: r.updatedAt }))
                .filter((r) => (!prefix || r.key.startsWith(prefix)) && (!exclude || !r.key.startsWith(exclude)) && (!after || r.key > after))
                .sort((a, b) => (a.key < b.key ? -1 : 1))
                .slice(0, Math.min(200, limit));
        },
        async canvasKvWrite(_sid, slot, key, value, ifMatch, limits) {
            const hook = s.beforeWriteOf.get(key);
            if (hook) { s.beforeWriteOf.delete(key); await hook(); }
            const forced = s.failWriteOf.get(key);
            if (forced && value !== null) { s.failWriteOf.delete(key); return { status: forced, rev: rows.get(`${slot}|${key}`)?.rev ?? 0, sizeBytes: 1 }; }
            const id = `${slot}|${key}`;
            const row = rows.get(id);
            const live = Boolean(row && !row.deleted);
            const cls = key.startsWith("cm/t/") ? "thread" : key.startsWith("cm/") ? "control" : "app";
            const cur = row?.rev ?? 0;
            if (ifMatch !== null && ifMatch !== undefined) {
                if ((ifMatch === 0 && (live || (row && cls !== "app"))) || (ifMatch !== 0 && (!live || cur !== ifMatch))) {
                    return { status: "conflict", rev: cur, sizeBytes: null };
                }
            }
            if (value === null) {
                if (!live) return { status: "not_found", rev: cur, sizeBytes: null };
                rows.set(id, { value: row.value, rev: cur + 1, deleted: true, updatedAt: stamp() });
                writes.push({ key, op: "delete" });
                return { status: "deleted", rev: cur + 1, sizeBytes: 0 };
            }
            const size = Buffer.byteLength(JSON.stringify(value), "utf8");
            const maxValue = cls === "thread" ? 32768 : cls === "control" ? 16384 : limits.maxValueBytes;
            if (size > maxValue) return { status: "too_large", rev: cur, sizeBytes: size };
            if (cls === "thread") {
                const others = [...rows.entries()].filter(([k, r]) => k.startsWith(`${slot}|cm/t/`) && !r.deleted && k !== id);
                const maxKeys = s.threadMaxKeys ?? 500;
                const maxBytes = s.threadMaxBytes ?? 2 * 1024 * 1024;
                if (!live && others.length + 1 > maxKeys) return { status: "quota_keys", rev: cur, sizeBytes: size };
                const bytes = others.reduce((n, [, r]) => n + Buffer.byteLength(JSON.stringify(r.value), "utf8"), 0);
                if (bytes + size > maxBytes) return { status: "quota_bytes", rev: cur, sizeBytes: size };
            }
            rows.set(id, { value: structuredClone(value), rev: cur + 1, deleted: false, updatedAt: stamp() });
            writes.push({ key, op: "put" });
            return { status: "written", rev: cur + 1, sizeBytes: size };
        },
        async getSessionEvents(_sid, afterSeq, limit, types) {
            return events.filter((e) => e.seq > (afterSeq ?? 0) && (!types || types.includes(e.eventType))).slice(0, limit ?? 1000);
        },
        async getSessionEventsBefore(_sid, beforeSeq, limit, types) {
            const hit = events.filter((e) => e.seq < beforeSeq && (!types || types.includes(e.eventType)));
            return hit.slice(Math.max(0, hit.length - (limit ?? 1000)));
        },
        addEvent(eventType, data, ageMs = 0) {
            const e = { seq: events.length + 1, sessionId: SID, eventType, data, createdAt: new Date(Date.now() - ageMs) };
            events.push(e);
            return e;
        },
        thread(t, slot = 1) { const r = rows.get(`${slot}|cm/t/${t}`); return r && !r.deleted ? r.value.v : null; },
        batchRow(b, slot = 1) { const r = rows.get(`${slot}|cm/b/${b}`); return r && !r.deleted ? r.value.v : null; },
    };
    s.addEvent("session.created", {}, 3_600_000);
    return s;
}

/** Deps with a recording enqueue. `enqueueImpl` replaces the default. */
function makeDeps(store, extra = {}) {
    const sent = [];
    const deps = {
        store, sessionId: SID, sent,
        enqueue: async (prompt, options) => {
            if (extra.enqueueImpl) return extra.enqueueImpl(prompt, options);
            sent.push({ prompt, options });
        },
        ...extra,
    };
    return deps;
}

const op = (deps, principal, request) => canvasCommentOp(deps, principal, request);
/** The content of a recorded `[canvas-comments]` prompt for a batch. */
/** The server-owned queue id of a send. */
const qid = (b, slot = 1) => `cm:${slot}:${b}`;
const msg = (b, slot = 1) => `${CANVAS_COMMENTS_MESSAGE_PREFIX}${JSON.stringify({ slot, batch: b, count: 1, items: [] })}`;

async function createThread(deps, principal = WRITER, over = {}) {
    const id = over.tid ?? tid();
    const r = await op(deps, principal, { op: "create", slot: 1, tid: id, anchor: ANCHOR, quote: QUOTE, rev: 5, text: over.text ?? "Which flag?", ...over, tid: id });
    assert.equal(r.ok, true, JSON.stringify(r));
    return { tid: id, result: r };
}

// ─── Manifest flag ────────────────────────────────────────────

test("manifest: comments false is parsed and carried on the card; a non-boolean is a broken manifest", () => {
    const doc = (v) => `<!-- CANVAS-APP-MANIFEST ${JSON.stringify({ name: "x", comments: v })} --><p>x</p>`;
    assert.equal(extractCanvasAppManifest(doc(false)).manifest.comments, false);
    assert.equal(extractCanvasAppManifest(doc(true)).manifest.comments, true);
    assert.match(extractCanvasAppManifest(doc("no")).error, /comments must be true or false/);
    assert.equal(extractCanvasAppManifest("<p>x</p>").manifest, null);
});

// ─── Who may do what ──────────────────────────────────────────

const ROLES = [
    ["owner", OWNER, { read: true, write: true, agentish: true }],
    ["admin", ADMIN, { read: true, write: true, agentish: true }],
    ["session writer", WRITER, { read: true, write: true, agentish: true }],
    ["read sharer with app-row write access", READER, { read: true, write: false, agentish: false }],
    ["targeted read grant on a shared_write session", TARGETED_READER, { read: true, write: false, agentish: false }],
    ["stranger", STRANGER, { read: false }],
    ["scoped admin outside its scope", SCOPED_ADMIN, { read: false }],
    ["missing access snapshot", GHOST, { missing: true }],
    ["share link", LINK, { read: false }],
    ["agent", AGENT, { read: true, write: false, agentish: true, agent: true }],
];

test("role table: every operation by every principal", async () => {
    for (const [name, principal, rights] of ROLES) {
        const store = makeStore();
        store.addEvent("session.canvas_updated", { rev: 5, slot: 1, clearedRev: 0 });
        const deps = makeDeps(store);
        const { tid: t } = await createThread(deps, WRITER);
        // A second thread by this principal when it may create, so edit/delete/send act on its own item.
        const mine = rights.write ? (await createThread(deps, principal)).tid : t;
        const krev = async () => (await store.canvasKvGet(SID, 1, `cm/t/${mine}`)).rev;
        const requests = {
            list: async () => ({ op: "list", slot: 1 }),
            get: async () => ({ op: "get", slot: 1, tid: t }),
            create: async () => ({ op: "create", slot: 1, tid: tid(), anchor: { kind: "canvas" }, quote: "", rev: 5, text: "Hi" }),
            reply: async () => ({ op: "reply", slot: 1, tid: t, rid: tid(), rev: 5, text: "Reply" }),
            edit: async () => ({ op: "edit", slot: 1, tid: mine, text: "Edited", expectRev: await krev() }),
            resolve: async () => ({ op: "resolve", slot: 1, tid: t, resolved: true }),
            mode: async () => ({ op: "mode", slot: 1, on: true, rev: 5, expectRev: 0 }),
            send: async () => ({ op: "send", slot: 1, batch: bid(), items: [{ tid: mine, rid: null }] }),
            reanchor: async () => ({ op: "reanchor", slot: 1, tid: t, rev: 5, anchor: { kind: "part", target: { tag: "p", id: "rollout" } } }),
            delete: async () => ({ op: "delete", slot: 1, tid: mine, expectRev: await krev() }),
        };
        for (const [opName, makeRequest] of Object.entries(requests)) {
            const r = await op(deps, principal, await makeRequest());
            let allowed;
            if (rights.missing) allowed = false;
            else if (opName === "list" || opName === "get") allowed = rights.read;
            else if (opName === "reply" || opName === "resolve") allowed = rights.agentish && (rights.read !== false);
            else if (opName === "reanchor") allowed = rights.agent === true;
            else allowed = rights.write === true && !rights.agent;
            const label = `${name}: ${opName} → ${JSON.stringify(r).slice(0, 200)}`;
            if (allowed) {
                assert.notEqual(r.code, "FORBIDDEN", label);
                assert.notEqual(r.code, "NOT_FOUND", label);
                assert.equal(r.ok, true, label);
            } else if (rights.missing) {
                assert.equal(r.code, "NOT_FOUND", label);
            } else {
                assert.equal(r.code, "FORBIDDEN", label);
            }
        }
    }
});

test("a Workflow agent step gets an explicit denial for every operation, and a script gets none", async () => {
    const store = makeStore();
    const { tid: t } = await createThread(makeDeps(store));
    const deps = makeDeps(store, { agentStep: true });
    for (const request of [{ op: "list", slot: 1 }, { op: "get", slot: 1, tid: t }, { op: "reply", slot: 1, tid: t, text: "x" }, { op: "resolve", slot: 1, tid: t, resolved: true }]) {
        const r = await op(deps, AGENT, request);
        assert.equal(r.code, "FORBIDDEN");
        assert.match(r.error, /Workflow agent step/);
    }
});

test("list: rights, mode and items; rows without the comment marker are not comments", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    // An app wrote these before comments existed: no src marker.
    store.rows.set("1|cm/t/zzzzzzzzzz", { value: { v: { text: "legacy" }, by: { kind: "user", id: "x", label: null }, at: "t" }, rev: 1, deleted: false, updatedAt: "2026-01-01T00:00:00.000Z" });
    store.rows.set("1|cm/mode", { value: { v: { on: true, setRev: 99 }, by: { kind: "user", id: "x", label: null }, at: "t" }, rev: 3, deleted: false, updatedAt: "2026-01-01T00:00:00.000Z" });
    const r = await op(deps, READER, { op: "list", slot: 1 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.threads.map((x) => x.tid), [t]);
    assert.deepEqual(r.mode, { on: false, setRev: 0, krev: 0 }, "an unmarked cm/mode reads as absent");
    assert.deepEqual(r.me, { canComment: false });
    const view = r.threads[0];
    assert.equal(view.status, "saved");
    assert.equal(view.canEdit, false);
    assert.equal(view.canDelete, false);
    assert.equal(view.author.id, "test/wes");
    const mine = await op(deps, WRITER, { op: "list", slot: 1 });
    assert.deepEqual(mine.me, { canComment: true });
    assert.equal(mine.threads[0].canEdit, true);
    assert.equal(mine.threads[0].canDelete, true);
    const owner = await op(deps, OWNER, { op: "list", slot: 1 });
    assert.equal(owner.threads[0].canEdit, false, "only the author edits");
    assert.equal(owner.threads[0].canDelete, true, "the owner deletes a thread");
});

test("list pages by thread id", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await createThread(deps)).tid);
    const first = await op(deps, WRITER, { op: "list", slot: 1, limit: 2 });
    assert.equal(first.threads.length, 2);
    assert.equal(first.nextAfter, first.threads[1].tid);
    const second = await op(deps, WRITER, { op: "list", slot: 1, limit: 2, after: first.nextAfter });
    assert.equal(second.threads.length, 2);
    const third = await op(deps, WRITER, { op: "list", slot: 1, limit: 2, after: second.nextAfter });
    assert.equal(third.threads.length, 1);
    assert.equal(third.nextAfter, null);
    assert.deepEqual([...first.threads, ...second.threads, ...third.threads].map((x) => x.tid).sort(), ids.sort());
});

test("input checks: ids, text, anchors, unknown fields and the slot", async () => {
    const deps = makeDeps(makeStore());
    const base = { op: "create", slot: 1, tid: tid(), anchor: ANCHOR, quote: QUOTE, rev: 5, text: "x" };
    const bad = [
        { ...base, tid: "BAD" },
        { ...base, text: "" },
        { ...base, text: "x".repeat(4001) },
        { ...base, quote: "q".repeat(1001) },
        { ...base, rev: -1 },
        { ...base, rev: 6 },
        { ...base, anchor: { kind: "elsewhere" } },
        { ...base, anchor: { kind: "canvas", extra: 1 } },
        { ...base, anchor: { ...ANCHOR, qhash: 7 } },
        { ...base, anchor: { ...ANCHOR, qhash: "h".repeat(129) } },
        { ...base, anchor: { kind: "part", target: { tag: "p", text: "x".repeat(9000), hash: "h" } } },
        { ...base, color: "red" },
        { ...base, slot: 11 },
        { op: "nope", slot: 1 },
    ];
    for (const request of bad) {
        const r = await op(deps, WRITER, request);
        assert.equal(r.code, "INVALID_REQUEST", JSON.stringify(request).slice(0, 120));
    }
});

test("a text anchor from the comment script carries qhash, the hash of the whole selected text", async () => {
    const deps = makeDeps(makeStore());
    const anchor = { ...ANCHOR, qhash: "b".repeat(64) };
    const r = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor, quote: QUOTE, rev: 5, text: "Which flag?" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.thread.anchor, anchor);
});

test("a block anchor carries role, label and classes as supporting evidence; their shapes are checked", async () => {
    const deps = makeDeps(makeStore());
    const target = { tag: "div", role: "region", label: "Key metrics", classes: "kpi selected", text: "4.7 / 5 Satisfaction", hash: "c".repeat(64), same: { count: 1, index: 0, prev: "", next: "" } };
    const anchor = { kind: "part", target };
    const r = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor, quote: "4.7 / 5 Satisfaction", rev: 5, text: "Is this the EU number?" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.thread.anchor, anchor);
    for (const bad of [{ role: 7 }, { role: "r".repeat(65) }, { label: "l".repeat(501) }, { classes: ["kpi"] }, { classes: "c".repeat(513) }, { aria: "x" }]) {
        const t = { ...target, ...bad };
        const x = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "part", target: t }, quote: "q", rev: 5, text: "x" });
        assert.equal(x.code, "INVALID_REQUEST", JSON.stringify(bad));
    }
});

// ─── Thread operations by state ───────────────────────────────

test("edit: author only, saved only, expectRev is a compare-and-set without retry", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    let krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    assert.equal((await op(deps, WRITER2, { op: "edit", slot: 1, tid: t, text: "mine now", expectRev: krev })).code, "FORBIDDEN");
    assert.equal((await op(deps, OWNER, { op: "edit", slot: 1, tid: t, text: "owner", expectRev: krev })).code, "FORBIDDEN");
    const stale = await op(deps, WRITER, { op: "edit", slot: 1, tid: t, text: "stale", expectRev: krev - 1 });
    assert.equal(stale.code, "CONFLICT");
    const ok = await op(deps, WRITER, { op: "edit", slot: 1, tid: t, text: "Which flag, exactly?", expectRev: krev });
    assert.equal(ok.ok, true);
    assert.equal(ok.thread.text, "Which flag, exactly?");
    assert.equal(ok.thread.krev, krev + 1);
    // A queued item cannot be edited.
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] })).ok, true);
    krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    const queued = await op(deps, WRITER, { op: "edit", slot: 1, tid: t, text: "late", expectRev: krev });
    assert.equal(queued.code, "CONFLICT");
    assert.match(queued.error, /being sent/);
    // A sent item cannot be edited.
    store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: store.events.length });
    krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    const sent = await op(deps, WRITER, { op: "edit", slot: 1, tid: t, text: "later", expectRev: krev });
    assert.equal(sent.code, "CONFLICT");
    assert.match(sent.error, /sent/);
});

test("delete: a reply by its author while saved; a thread by its author, the owner or an admin; the answer carries the deletion krev", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const rid = tid();
    assert.equal((await op(deps, WRITER2, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "Same question" })).ok, true);
    let krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    assert.equal((await op(deps, WRITER, { op: "delete", slot: 1, tid: t, rid, expectRev: krev })).code, "FORBIDDEN", "not the reply author");
    assert.equal((await op(deps, OWNER, { op: "delete", slot: 1, tid: t, rid, expectRev: krev })).code, "FORBIDDEN", "the owner deletes threads, not other people's replies");
    const gone = await op(deps, WRITER2, { op: "delete", slot: 1, tid: t, rid, expectRev: krev });
    assert.equal(gone.ok, true);
    assert.equal(gone.thread.replies.length, 0);
    krev = gone.thread.krev;
    assert.equal((await op(deps, WRITER2, { op: "delete", slot: 1, tid: t, expectRev: krev })).code, "FORBIDDEN", "another writer cannot delete the thread");
    const del = await op(deps, OWNER, { op: "delete", slot: 1, tid: t, expectRev: krev });
    assert.equal(del.ok, true);
    assert.equal(del.krev, krev + 1);
    const get = await op(deps, READER, { op: "get", slot: 1, tid: t });
    assert.equal(get.code, "NOT_FOUND");
    assert.equal(get.krev, krev + 1, "a get of a deleted thread answers its deletion krev");
    const { tid: t2 } = await createThread(deps, WRITER);
    const k2 = (await store.canvasKvGet(SID, 1, `cm/t/${t2}`)).rev;
    assert.equal((await op(deps, ADMIN, { op: "delete", slot: 1, tid: t2, expectRev: k2 })).ok, true, "an admin deletes a thread");
});

test("a sent reply cannot be deleted; a sent thread can be withdrawn by its author", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const rid = tid();
    await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "More" });
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t, rid }] });
    store.addEvent("user.message", { content: msg(b), clientMessageIds: [qid(b)] });
    await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: store.events.length });
    const krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    const r = await op(deps, WRITER, { op: "delete", slot: 1, tid: t, rid, expectRev: krev });
    assert.equal(r.code, "CONFLICT");
    assert.equal((await op(deps, WRITER, { op: "delete", slot: 1, tid: t, expectRev: krev })).ok, true);
});

test("resolve and reopen by a writer and by the agent; a repeat writes nothing", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const a = await op(deps, AGENT, { op: "resolve", slot: 1, tid: t, resolved: true });
    assert.equal(a.thread.resolved, true);
    const writes = store.writes.length;
    assert.equal((await op(deps, WRITER2, { op: "resolve", slot: 1, tid: t, resolved: true })).thread.resolved, true);
    assert.equal(store.writes.length, writes, "no write for a repeat");
    assert.equal((await op(deps, WRITER2, { op: "resolve", slot: 1, tid: t, resolved: false })).thread.resolved, false);
});

test("the agent replies with sent 1 and a server-made id; a person's reply is saved", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const r = await op(deps, AGENT, { op: "reply", slot: 1, tid: t, text: "The flag is sched.v1." });
    assert.equal(r.ok, true);
    const reply = r.thread.replies[0];
    assert.match(reply.rid, /^[0-9a-z]{10}$/);
    assert.equal(reply.sent, 1);
    assert.equal(reply.status, "sent");
    assert.equal(reply.rev, 5, "the agent's reply records the latest drawn revision");
    assert.deepEqual(reply.author, { kind: "agent", id: `agent:${SID}`, label: "agent" });
    const p = await op(deps, WRITER2, { op: "reply", slot: 1, tid: t, rid: tid(), rev: 5, text: "Thanks" });
    assert.equal(p.thread.replies[1].sent, 0);
    assert.equal(p.thread.replies[1].status, "saved");
});

test("manifest opt-out: create, reply and send refuse; list, get, resolve and delete work", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    store.settings.comments = false;
    assert.equal((await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "canvas" }, quote: "", rev: 5, text: "x" })).code, "OPTED_OUT");
    assert.equal((await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid: tid(), rev: 5, text: "x" })).code, "OPTED_OUT");
    assert.equal((await op(deps, AGENT, { op: "reply", slot: 1, tid: t, text: "x" })).code, "OPTED_OUT");
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] })).code, "OPTED_OUT");
    assert.equal((await op(deps, WRITER, { op: "list", slot: 1 })).ok, true);
    assert.equal((await op(deps, WRITER, { op: "get", slot: 1, tid: t })).ok, true);
    assert.equal((await op(deps, WRITER, { op: "resolve", slot: 1, tid: t, resolved: true })).ok, true);
    const krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    assert.equal((await op(deps, WRITER, { op: "delete", slot: 1, tid: t, expectRev: krev })).ok, true);
});

test("limits: 50 replies; the thread budget; a row over 32 KB", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    for (let i = 0; i < 50; i++) assert.equal((await op(deps, AGENT, { op: "reply", slot: 1, tid: t, text: `r${i}` })).ok, true);
    const full = await op(deps, AGENT, { op: "reply", slot: 1, tid: t, text: "one more" });
    assert.equal(full.code, "TOO_LARGE");
    store.threadMaxKeys = 2;
    await createThread(deps, WRITER);
    const q = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "canvas" }, quote: "", rev: 5, text: "x" });
    assert.equal(q.code, "QUOTA");
    assert.match(q.error, /too many comments/);
    store.threadMaxKeys = 500;
    const { tid: big } = await createThread(deps, WRITER, { text: "x".repeat(4000) });
    let last;
    for (let i = 0; i < 8; i++) last = await op(deps, WRITER, { op: "reply", slot: 1, tid: big, rid: tid(), rev: 5, text: "y".repeat(4000) });
    assert.equal(last.code, "TOO_LARGE");
    assert.match(last.error, /too long/);
});

// ─── Idempotent replays ───────────────────────────────────────

test("replays: the same id, author and text return the stored item; anything else is a conflict", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t, result } = await createThread(deps, WRITER, { text: "Once" });
    const again = await op(deps, WRITER, { op: "create", slot: 1, tid: t, anchor: ANCHOR, quote: QUOTE, rev: 5, text: "Once" });
    assert.equal(again.ok, true);
    assert.equal(again.thread.krev, result.thread.krev, "nothing was written again");
    assert.equal((await op(deps, WRITER, { op: "create", slot: 1, tid: t, anchor: ANCHOR, quote: QUOTE, rev: 5, text: "Twice" })).code, "CONFLICT");
    assert.equal((await op(deps, WRITER2, { op: "create", slot: 1, tid: t, anchor: ANCHOR, quote: QUOTE, rev: 5, text: "Once" })).code, "CONFLICT");
    // A deleted id is never created again.
    await op(deps, WRITER, { op: "delete", slot: 1, tid: t, expectRev: result.thread.krev });
    assert.equal((await op(deps, WRITER, { op: "create", slot: 1, tid: t, anchor: ANCHOR, quote: QUOTE, rev: 5, text: "Once" })).code, "CONFLICT");
    // Replies.
    const { tid: t2 } = await createThread(deps, WRITER);
    const rid = tid();
    const r1 = await op(deps, WRITER2, { op: "reply", slot: 1, tid: t2, rid, rev: 5, text: "Me too" });
    const r2 = await op(deps, WRITER2, { op: "reply", slot: 1, tid: t2, rid, rev: 5, text: "Me too" });
    assert.equal(r2.ok, true);
    assert.equal(r2.thread.krev, r1.thread.krev);
    assert.equal(r2.thread.replies.length, 1);
    assert.equal((await op(deps, WRITER2, { op: "reply", slot: 1, tid: t2, rid, rev: 5, text: "Me three" })).code, "CONFLICT");
    assert.equal((await op(deps, WRITER, { op: "reply", slot: 1, tid: t2, rid, rev: 5, text: "Me too" })).code, "CONFLICT");
});

test("a send replay with the same batch id enqueues once and answers the batch", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    const first = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    const second = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(first.batch.status, "queued");
    assert.equal(second.ok, true);
    assert.equal(second.batch.status, "queued");
    assert.equal(deps.sent.length, 1);
    assert.equal((await op(deps, WRITER2, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] })).code, "CONFLICT", "another person's batch id");
});

test("create with send saves the thread and sends it in one call", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const t = tid();
    const b = bid();
    const r = await op(deps, WRITER, { op: "create", slot: 1, tid: t, anchor: ANCHOR, quote: QUOTE, rev: 5, text: "Now", send: { batch: b } });
    assert.equal(r.ok, true);
    assert.equal(r.batch.status, "queued");
    assert.equal(r.thread.status, "queued");
    assert.deepEqual(deps.sent[0].options, { clientMessageIds: [qid(b)] });
});

// ─── Races ────────────────────────────────────────────────────

test("two replies at once: the loser re-reads and both are kept", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const ra = tid(); const rb = tid();
    store.beforeWriteOf.set(`cm/t/${t}`, async () => {
        const inner = await op(deps, WRITER2, { op: "reply", slot: 1, tid: t, rid: rb, rev: 5, text: "B" });
        assert.equal(inner.ok, true);
    });
    const outer = await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid: ra, rev: 5, text: "A" });
    assert.equal(outer.ok, true);
    assert.deepEqual(store.thread(t).replies.map((r) => r.rid).sort(), [ra, rb].sort());
});

test("a thread deleted during a reply: the reply fails with the deletion and its krev", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    store.beforeWriteOf.set(`cm/t/${t}`, async () => {
        const krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
        assert.equal((await op(deps, OWNER, { op: "delete", slot: 1, tid: t, expectRev: krev })).ok, true);
    });
    const r = await op(deps, WRITER2, { op: "reply", slot: 1, tid: t, rid: tid(), rev: 5, text: "late" });
    assert.equal(r.code, "NOT_FOUND");
    assert.match(r.error, /deleted/);
    assert.ok(r.krev > 1);
});

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

test("two tabs send the same items at once: the older claim wins, the other stops before it enqueues", async () => {
    for (const rereadFirst of ["A", "B"]) {
        const store = makeStore();
        const deps = makeDeps(store);
        const { tid: t } = await createThread(deps, WRITER);
        const g = { aReady: gate(), bReady: gate(), aMayClaim: gate(), bMayClaim: gate(), aClaimed: gate(), bClaimed: gate(), aMayReread: gate(), bMayReread: gate() };
        const t0 = Date.parse("2026-12-08T00:00:00Z");
        const tab = (name) => makeDeps(store, {
            now: () => (name === "a" ? t0 : t0 + 1000),
            enqueueImpl: async (prompt, options) => { deps.sent.push({ prompt, options }); },
            hooks: {
                beforeClaim: async () => { g[`${name}Ready`].open(); await g[`${name}MayClaim`].p; },
                afterClaim: async () => { g[`${name}Claimed`].open(); await g[`${name}MayReread`].p; },
            },
        });
        // B's id sorts first, so only the claim time can make A win.
        const a = `b-zzzzzzzzz${rereadFirst === "A" ? "1" : "2"}`;
        const b = `b-000000000${rereadFirst === "A" ? "1" : "2"}`;
        const runA = op(tab("a"), WRITER, { op: "send", slot: 1, batch: a, items: [{ tid: t, rid: null }] });
        const runB = op(tab("b"), WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
        await g.aReady.p; await g.bReady.p; // both passed step 1: neither saw a claim
        g.aMayClaim.open(); await g.aClaimed.p;
        g.bMayClaim.open(); await g.bClaimed.p;
        if (rereadFirst === "A") { g.aMayReread.open(); await runA; g.bMayReread.open(); } else { g.bMayReread.open(); await runB; g.aMayReread.open(); }
        const [ra, rb] = await Promise.all([runA, runB]);
        assert.equal(ra.ok, true, `${rereadFirst}: ${JSON.stringify(ra)}`);
        assert.equal(ra.batch.status, "queued");
        assert.equal(rb.code, "CONFLICT", `${rereadFirst}: ${JSON.stringify(rb)}`);
        assert.deepEqual(deps.sent.map((x) => x.options.clientMessageIds[0]), [qid(a)], "one enqueue");
        assert.equal(store.batchRow(b), null, "the later claim is gone");
    }
});

test("items an older live batch holds cannot be sent again", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] });
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] });
    assert.equal(r.code, "CONFLICT");
    assert.deepEqual(r.changed, [t]);
    const other = await op(deps, WRITER2, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] });
    assert.equal(other.code, "CONFLICT", "only the author sends an item");
});

// ─── The send protocol and its faults ─────────────────────────

test("send: the message is one line of JSON with the items, enqueued with the batch id", async () => {
    const store = makeStore();
    const deps = makeDeps(store, { sender: { kind: "user", display: "Wes" } });
    const { tid: t } = await createThread(deps, WRITER, { text: "Which flag?\nName it." });
    const rid = tid();
    await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "And who turns it off." });
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t, rid }] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.batch.items, [t, `${t}/${rid}`]);
    assert.equal(r.batch.status, "queued");
    assert.equal(r.batch.stale, false);
    assert.equal(r.threads.length, 1);
    assert.equal(r.threads[0].status, "queued");
    assert.equal(r.threads[0].replies[0].status, "queued");
    const { prompt, options } = deps.sent[0];
    assert.deepEqual(options, { clientMessageIds: [qid(b)] });
    assert.ok(prompt.startsWith(CANVAS_COMMENTS_MESSAGE_PREFIX));
    assert.ok(!prompt.includes("\n"), "one line");
    const body = JSON.parse(prompt.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length));
    assert.equal(body.slot, 1);
    assert.equal(body.batch, b);
    assert.equal(body.count, 2);
    assert.deepEqual(body.items[0], { key: `cm/t/${t}`, rid: null, rev: 5, author: "Wes", where: "text in paragraph #rollout", quote: QUOTE, text: "Which flag?\nName it." });
    assert.equal(body.items[1].rid, rid);
    const row = store.batchRow(b);
    assert.equal(row.status, "queued");
    assert.equal(row.items.length, 2);
    assert.match(row.items[0], new RegExp(`^${t}/-@\\d+#[0-9a-f]{8}$`), "the item, its claim revision and its text hash");
    assert.ok(row.afterSeq >= 1);
});

test("send: a message over 32 KB carries the batch id and item references only", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const items = [];
    for (let i = 0; i < 10; i++) items.push({ tid: (await createThread(deps, WRITER, { text: `${i}`.padEnd(4000, "z") })).tid, rid: null });
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items });
    assert.equal(r.ok, true);
    const prompt = deps.sent[0].prompt;
    const record = JSON.stringify({ prompt, clientMessageIds: [qid(b)] });
    assert.ok(Buffer.byteLength(record, "utf8") <= 32 * 1024);
    const body = JSON.parse(prompt.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length));
    assert.equal(body.count, 10);
    assert.deepEqual(Object.keys(body.items[0]).sort(), ["key", "rid"]);
    assert.ok(body.note.includes(`canvas_comment({ op: "list", slot: 1, batch: "${b}" })`), "one list call reads the whole batch");
});

test("send: the 32 KB measure counts the sender of the queued record", async () => {
    const store = makeStore();
    const items = [];
    const deps = makeDeps(store, { sender: { kind: "user", display: "W".repeat(6000) } });
    for (let i = 0; i < 7; i++) items.push({ tid: (await createThread(deps, WRITER, { text: "q".repeat(3900) })).tid, rid: null });
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items });
    assert.equal(r.ok, true);
    const body = JSON.parse(deps.sent[0].prompt.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length));
    assert.deepEqual(Object.keys(body.items[0]).sort(), ["key", "rid"], "without the sender it fits; with it, it does not");
});

test("send fault: an enqueue error deletes the batch row and the items are saved again", async () => {
    const store = makeStore();
    const deps = makeDeps(store, { enqueueImpl: async () => { throw Object.assign(new Error("queue down"), { code: "UNAVAILABLE" }); } });
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(r.ok, false);
    assert.match(r.error, /queue down/);
    assert.equal(store.batchRow(b), null);
    const list = await op(deps, WRITER, { op: "list", slot: 1 });
    assert.equal(list.threads[0].status, "saved");
    assert.deepEqual(list.batches, []);
});

test("send fault: a stop after the claim leaves a claimed batch; after 2 minutes Send again enqueues with the same id", async () => {
    const store = makeStore();
    let now = Date.parse("2026-12-08T00:00:00Z");
    const deps = makeDeps(store, { now: () => now, hooks: { afterClaim: () => { throw new Error("server stopped"); } } });
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    await assert.rejects(op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] }), /server stopped/);
    assert.equal(deps.sent.length, 0, "nothing was sent");
    const plain = makeDeps(store, { now: () => now });
    let list = await op(plain, WRITER, { op: "list", slot: 1 });
    assert.equal(list.batches[0].status, "claimed");
    assert.equal(list.batches[0].stale, false);
    assert.equal(list.threads[0].status, "queued", "a claimed batch holds its items until its outcome is known");
    // Not stale yet: the same id answers the batch without a second enqueue.
    assert.equal((await op(plain, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] })).batch.status, "claimed");
    assert.equal(plain.sent.length, 0);
    now += 121_000;
    list = await op(plain, WRITER, { op: "list", slot: 1 });
    assert.equal(list.batches[0].stale, true);
    const again = await op(plain, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(again.batch.status, "queued");
    assert.deepEqual(plain.sent[0].options, { clientMessageIds: [qid(b)] });
});

test("send fault: a stop after the enqueue leaves a claimed batch that delivery settles", async () => {
    const store = makeStore();
    const deps = makeDeps(store, { hooks: { afterEnqueue: () => { throw new Error("server stopped"); } } });
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    await assert.rejects(op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] }), /server stopped/);
    assert.equal(store.batchRow(b).status, "claimed");
    const ev = store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    const r = await op(makeDeps(store), WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.equal(r.threads[0].status, "sent");
    assert.equal(store.thread(t).sent, 1);
    assert.equal(store.batchRow(b).status, "delivered", "kept as a receipt");
});

test("send fault: an overflow before step 3 answers Not delivered and never marks the items", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    deps.hooks = {
        afterEnqueue: async () => {
            const ev = store.addEvent("session.fifo_overflow", { lostCount: 1, clientMessageIds: [qid(b)], reasons: ["full"] });
            const rec = await op(makeDeps(store), WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
            assert.equal(rec.batch.status, "returned");
        },
    };
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(r.ok, true);
    assert.equal(r.batch.status, "returned");
    assert.equal(r.threads[0].status, "saved");
    assert.equal(store.thread(t).sent, 0);
});

test("send fault: an overflow or a cancel after step 3 returns the items; a later send gets them out", async () => {
    for (const eventType of ["session.fifo_overflow", "pending_messages.cancelled"]) {
        const store = makeStore();
        const deps = makeDeps(store);
        const { tid: t } = await createThread(deps, WRITER);
        const b = bid();
        await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
        const ev = store.addEvent(eventType, { clientMessageIds: [qid(b)] });
        const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
        assert.equal(r.batch.status, "returned", eventType);
        assert.equal(r.threads[0].status, "saved");
        // An unrelated event or a stale sequence changes nothing.
        assert.equal((await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: 1 })).batch.status, "returned");
        const list = await op(deps, WRITER, { op: "list", slot: 1 });
        assert.equal(list.batches[0].status, "returned");
        const b2 = bid();
        assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b2, items: [{ tid: t, rid: null }] })).batch.status, "queued");
        const after = await op(deps, WRITER, { op: "list", slot: 1 });
        assert.deepEqual(after.batches.map((x) => x.batch), [b2], "the returned batch is dropped once its items are sent again");
    }
});

test("delivery: two replies and the root of one thread are marked sent with one write to the thread", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const r1 = tid(); const r2 = tid();
    await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid: r1, rev: 5, text: "one" });
    await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid: r2, rev: 5, text: "two" });
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t, rid: r1 }, { tid: t, rid: r2 }] });
    const before = store.writes.filter((w) => w.key === `cm/t/${t}`).length;
    const ev = store.addEvent("user.message", { content: `hello\n\n${msg(b)}`, clientMessageIds: ["other", qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.equal(store.writes.filter((w) => w.key === `cm/t/${t}`).length - before, 1);
    const th = store.thread(t);
    assert.equal(th.sent, 1);
    assert.deepEqual(th.replies.map((x) => x.sent), [1, 1]);
    // A second reconcile of the same event, after the row is gone, still answers delivered.
    const again = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(again.batch.status, "delivered");
});

test("delivery: a conflict re-reads the thread, and items deleted after the send are skipped", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const { tid: gone } = await createThread(deps, WRITER);
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: gone, rid: null }] });
    const krev = (await store.canvasKvGet(SID, 1, `cm/t/${gone}`)).rev;
    assert.equal((await op(deps, WRITER, { op: "delete", slot: 1, tid: gone, expectRev: krev })).ok, true, "withdrawn");
    store.beforeWriteOf.set(`cm/t/${t}`, async () => {
        await op(deps, AGENT, { op: "reply", slot: 1, tid: t, text: "racing reply" });
    });
    const ev = store.addEvent("user.message", { content: msg(b), clientMessageIds: [qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.equal(store.thread(t).sent, 1);
    assert.equal(store.thread(t).replies.length, 1, "the racing reply is kept");
    assert.equal(store.thread(gone), null);
});

test("delivery never fails on the thread budget: the sent flag keeps the row size", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER, { text: "z".repeat(1000) });
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    const used = [...store.rows.entries()].filter(([k]) => k.startsWith("1|cm/t/")).reduce((n, [, r]) => n + Buffer.byteLength(JSON.stringify(r.value), "utf8"), 0);
    store.threadMaxBytes = used + 2; // full: the timestamp of a new envelope may differ, so leave the width of nothing else
    const ev = store.addEvent("user.message", { content: msg(b), clientMessageIds: [qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered", JSON.stringify(r));
    assert.equal(store.thread(t).sent, 1);
});

test("list reconciles a tab that closed before the outcome: delivery and refusal found by a scan from scanSeq", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t1 } = await createThread(deps, WRITER);
    const { tid: t2 } = await createThread(deps, WRITER);
    const b1 = bid(); const b2 = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b1, items: [{ tid: t1, rid: null }] });
    await op(deps, WRITER, { op: "send", slot: 1, batch: b2, items: [{ tid: t2, rid: null }] });
    for (let i = 0; i < 250; i++) store.addEvent("user.message", { content: `noise ${i}`, clientMessageIds: [`c-${i}`] }, 120_000);
    store.addEvent("user.message", { content: msg(b1), clientMessageIds: [qid(b1)] }, 120_000);
    store.addEvent("pending_messages.cancelled", { clientMessageIds: [qid(b2)], reason: "user" }, 120_000);
    const list = await op(deps, WRITER, { op: "list", slot: 1 });
    const byTid = Object.fromEntries(list.threads.map((x) => [x.tid, x.status]));
    assert.equal(byTid[t1], "sent");
    assert.equal(byTid[t2], "saved");
    assert.deepEqual(list.batches.map((x) => [x.batch, x.status]), [[b2, "returned"]], "a delivered receipt is not listed to its author");
    assert.equal(store.batchRow(b1).status, "delivered");
});

test("the list scan stores its cursor, and does not move it over recent events", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    const start = store.batchRow(b).scanSeq;
    for (let i = 0; i < 3; i++) store.addEvent("user.message", { content: "old", clientMessageIds: [`o-${i}`] }, 120_000);
    const old = store.events.length;
    store.addEvent("user.message", { content: "new", clientMessageIds: ["n-1"] }, 0);
    await op(deps, WRITER, { op: "list", slot: 1 });
    const row = store.batchRow(b);
    assert.ok(row.scanSeq > start);
    assert.equal(row.scanSeq, old, "the cursor stops before an event younger than the safety lag");
    assert.equal(row.status, "queued", "an unknown outcome stays queued");
});

test("at most 50 live batches per slot", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    for (let i = 0; i < 50; i++) {
        const { tid: t } = await createThread(deps, WRITER);
        assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] })).ok, true);
    }
    const { tid: t } = await createThread(deps, WRITER);
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: bid(), items: [{ tid: t, rid: null }] });
    assert.equal(r.code, "QUOTA");
});

test("list with a batch answers that batch and its threads", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    await createThread(deps, WRITER);
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    const r = await op(deps, AGENT, { op: "list", slot: 1, batch: b });
    assert.equal(r.batch.batch, b);
    assert.deepEqual(r.threads.map((x) => x.tid), [t]);
    assert.equal((await op(deps, WRITER2, { op: "list", slot: 1, batch: b })).code, "NOT_FOUND", "a person sees only their own batches");
});

// ─── Comment mode ─────────────────────────────────────────────

test("mode: bound to the committed revision and the mode row revision", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const on = await op(deps, WRITER, { op: "mode", slot: 1, on: true, rev: 5, expectRev: 0 });
    assert.deepEqual(on.mode, { on: true, setRev: 5, krev: 1 });
    assert.equal((await op(deps, WRITER2, { op: "mode", slot: 1, on: false, rev: 5, expectRev: 0 })).code, "CONFLICT", "stale row revision");
    store.settings.drawnRev = 6;
    const off = await op(deps, WRITER2, { op: "mode", slot: 1, on: false, rev: 6, expectRev: 1 });
    assert.deepEqual(off.mode, { on: false, setRev: 6, krev: 2 });
    assert.equal((await op(deps, WRITER, { op: "mode", slot: 1, on: true, rev: 5, expectRev: 2 })).code, "CONFLICT", "an older canvas revision than setRev");
    assert.equal((await op(deps, WRITER, { op: "mode", slot: 1, on: true, rev: 7, expectRev: 2 })).code, "INVALID_REQUEST", "not a drawn revision");
});

test("mode: an unmarked legacy cm/mode is overwritten at its current revision", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    store.rows.set("1|cm/mode", { value: { v: { anything: true }, by: { kind: "user", id: "x", label: null }, at: "t" }, rev: 4, deleted: false, updatedAt: "2026-01-01T00:00:00.000Z" });
    const r = await op(deps, WRITER, { op: "mode", slot: 1, on: true, rev: 5, expectRev: 0 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.mode, { on: true, setRev: 5, krev: 5 });
    assert.equal(store.rows.get("1|cm/mode").value.src, "cm");
});

test("auto-on after a draw: only with open threads, and only when setRev is below the new revision", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    assert.deepEqual(await canvasCommentAutoOn(store, SID, 1, 6), { written: false });
    const { tid: t } = await createThread(deps, WRITER);
    await op(deps, WRITER, { op: "resolve", slot: 1, tid: t, resolved: true });
    assert.deepEqual(await canvasCommentAutoOn(store, SID, 1, 6), { written: false }, "resolved threads do not count");
    await createThread(deps, WRITER);
    assert.deepEqual(await canvasCommentAutoOn(store, SID, 1, 6), { written: true });
    assert.deepEqual(store.rows.get("1|cm/mode").value.v, { on: true, setRev: 6 });
    assert.deepEqual(await canvasCommentAutoOn(store, SID, 1, 6), { written: false }, "setRev is not below the revision");
    await op(deps, WRITER, { op: "mode", slot: 1, on: false, rev: 5, expectRev: 1 }).then((r) => assert.equal(r.code, "CONFLICT"));
    assert.deepEqual(await canvasCommentAutoOn(store, SID, 1, 7), { written: true });
});

// ─── Re-anchoring ─────────────────────────────────────────────

test("reanchor: the agent stores an override; revisions and table evidence are checked", async () => {
    const store = makeStore({ settings: { clearedRev: 3, drawnRev: 6 } });
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    store.addEvent("session.canvas_updated", { rev: 3, slot: 1, clearedRev: 3 });
    store.addEvent("session.canvas_updated", { rev: 6, slot: 1, clearedRev: 3 });
    const ok = await op(deps, AGENT, { op: "reanchor", slot: 1, tid: t, rev: 6, anchor: { kind: "text", quote: "Flag sched.v1", target: { tag: "p", id: "rollout" } } });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(ok.thread.override, { anchor: { kind: "text", quote: "Flag sched.v1", target: { tag: "p", id: "rollout" } }, rev: 6, by: { kind: "agent", id: `agent:${SID}`, label: "agent" } });
    assert.deepEqual(ok.thread.anchor, ANCHOR, "the original anchor never changes");
    const bad = [
        { rev: 2, anchor: { kind: "part", target: { tag: "p", id: "x" } } },
        { rev: 3, anchor: { kind: "part", target: { tag: "p", id: "x" } } },
        { rev: 5, anchor: { kind: "part", target: { tag: "p", id: "x" } } },
        { rev: 7, anchor: { kind: "part", target: { tag: "p", id: "x" } } },
        { rev: 6, anchor: { kind: "part", target: { tag: "p" } } },
        { rev: 6, anchor: { kind: "part", target: { tag: "tr", id: "r1" } } },
        { rev: 6, anchor: { kind: "part", target: { tag: "td", id: "c1", table: { key: "k", cells: ["a", "b"] } } } },
        { rev: 6, anchor: { kind: "text", quote: "", target: { tag: "p", id: "x" } } },
        { rev: 6, anchor: { kind: "part", target: { tag: "p", id: "x", hash: "h" } } },
    ];
    for (const b of bad) assert.equal((await op(deps, AGENT, { op: "reanchor", slot: 1, tid: t, ...b })).code, "INVALID_REQUEST", JSON.stringify(b));
    const cell = await op(deps, AGENT, { op: "reanchor", slot: 1, tid: t, rev: 6, anchor: { kind: "part", target: { tag: "td", table: { key: "k", cells: ["a", "b"], col: 1 } } } });
    assert.equal(cell.ok, true, JSON.stringify(cell));
    assert.equal((await op(deps, AGENT, { op: "reanchor", slot: 1, tid: "zzzzzzzzzz", rev: 6, anchor: { kind: "canvas" } })).code, "NOT_FOUND");
});

// ─── The draw path: the opt-out, the clear and auto-on ───────

import { createCanvasOperations } from "../../dist/canvas-operations.js";

function drawCatalog(store, { agentRoot = false } = {}) {
    let latest = 0;
    const record = { comments: true, clearedRev: 0, drawnRev: 0 };
    store.settings = record;
    Object.assign(store, {
        recorded: [],
        async getSession() { return null; },
        async getSessionCanvases() { return latest ? [{ slot: 1, name: "", latestRev: latest, sizeBytes: 1, updatedAt: "t" }] : []; },
        async mintCanvasRev() { latest += 1; return latest; },
        async recordEvents(_sid, evs) { for (const e of evs) { store.recorded.push(e); store.addEvent(e.eventType, e.data); } },
        async upsertSessionCanvas() {},
        async getCanvasCommentSettings() { return { ...record, latestRev: latest }; },
        async setCanvasKvManifest() {},
        async canvasLiveAvailable() { return false; },
        async setCanvasCommentSettings(_sid, _slot, v) {
            if (v.rev >= record.drawnRev) record.comments = v.comments;
            record.clearedRev = Math.max(record.clearedRev, v.clearedRev);
            record.drawnRev = Math.max(record.drawnRev, v.rev);
        },
        workflowStore: () => ({ async readWorkflowLineage() { return agentRoot ? { agentRoot: "step-1" } : null; } }),
    });
    return store;
}
const artifacts = () => {
    const files = new Map();
    return {
        async uploadArtifact(sid, name, body) { files.set(`${sid}/${name}`, Buffer.from(body)); },
        async downloadArtifact(sid, name) { return { body: files.get(`${sid}/${name}`), isBinary: false }; },
        async downloadArtifactText(sid, name) { return String(files.get(`${sid}/${name}`)); },
    };
};

test("draw: the event and the record carry the opt-out and the latest clear", async () => {
    const store = drawCatalog(makeStore());
    const ops = createCanvasOperations({ catalog: store, artifactStore: artifacts(), factStore: null, writerSessionId: SID, workerNodeId: "w", agentIdentity: null, mode: "agent" });
    const optOut = `<!-- CANVAS-APP-MANIFEST {"name":"x","comments":false} --><p>x</p>`;
    assert.equal((await ops.drawCanvas({ html: "<p>one</p>" })).rev, 1);
    assert.equal((await ops.drawCanvas({ html: optOut })).rev, 2);
    let ev = store.recorded.at(-1).data;
    assert.equal(ev.comments, false);
    assert.equal(ev.clearedRev, 0);
    assert.deepEqual(store.settings, { comments: false, clearedRev: 0, drawnRev: 2 });
    assert.equal((await ops.drawCanvas({ html: "" })).rev, 3);
    ev = store.recorded.at(-1).data;
    assert.equal(ev.clearedRev, 3, "a clear is its own clear revision");
    assert.equal(ev.comments, true);
    assert.equal((await ops.drawCanvas({ html: "<p>four</p>" })).rev, 4);
    assert.equal(store.recorded.at(-1).data.clearedRev, 3, "a later draw carries the clear");
    assert.deepEqual(store.settings, { comments: true, clearedRev: 3, drawnRev: 4 });
});

test("draw: comment mode turns on after a non-empty draw when open threads exist, never for a clear or an opt-out", async () => {
    const store = drawCatalog(makeStore());
    const ops = createCanvasOperations({ catalog: store, artifactStore: artifacts(), factStore: null, writerSessionId: SID, workerNodeId: "w", agentIdentity: null, mode: "agent" });
    await ops.drawCanvas({ html: "<p>one</p>" });
    assert.equal(store.rows.get("1|cm/mode"), undefined, "no threads, no mode row");
    await createThread(makeDeps(store), WRITER, { rev: 1 });
    await ops.drawCanvas({ html: "" });
    assert.equal(store.rows.get("1|cm/mode"), undefined, "a clear does not turn comments on");
    await ops.drawCanvas({ html: `<!-- CANVAS-APP-MANIFEST {"comments":false} --><p>x</p>` });
    assert.equal(store.rows.get("1|cm/mode"), undefined, "an opted-out page does not turn comments on");
    const { rev } = await ops.drawCanvas({ html: "<p>again</p>" });
    assert.deepEqual(store.rows.get("1|cm/mode").value.v, { on: true, setRev: rev });
    assert.equal(store.rows.get("1|cm/mode").value.src, "cm");
});

test("the agent's canvasComment: its own canvas; a Workflow agent step and a script are refused", async () => {
    const store = drawCatalog(makeStore());
    const deps = (over = {}) => ({ catalog: store, artifactStore: artifacts(), factStore: null, writerSessionId: SID, workerNodeId: "w", agentIdentity: null, mode: "agent", ...over });
    const ops = createCanvasOperations(deps());
    await ops.drawCanvas({ html: "<p>one</p>" });
    const { tid: t } = await createThread(makeDeps(store), WRITER, { rev: 1 });
    const listed = await ops.canvasComment({ op: "list" });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.threads.map((x) => x.tid), [t]);
    const fenced = [];
    const withFence = createCanvasOperations(deps({ fence: (tool, step) => fenced.push(`${tool}: ${step}`) }));
    assert.equal((await withFence.canvasComment({ op: "reply", tid: t, text: "On it." })).ok, true);
    assert.deepEqual(fenced, ["canvas_comment: adding the reply"]);
    const stepStore = drawCatalog(makeStore(), { agentRoot: true });
    const stepOps = createCanvasOperations({ ...deps(), catalog: stepStore });
    const denied = await stepOps.canvasComment({ op: "list" });
    assert.equal(denied.code, "FORBIDDEN");
    const script = createCanvasOperations(deps({ mode: "script" }));
    assert.match((await script.canvasComment({ op: "list" })).error, /script/);
});

test("the canvas_comment tool: its operations, and a description that explains batches, withdrawn threads and table re-anchors", async () => {
    const { ManagedSession } = await import("../../dist/managed-session.js");
    const tool = ManagedSession.systemToolDefs().find((t) => t.name === "canvas_comment");
    assert.ok(tool, "canvas_comment is a system tool");
    assert.deepEqual(tool.parameters.properties.op.enum, ["list", "get", "reply", "resolve", "reanchor"]);
    assert.deepEqual(tool.parameters.required, ["op"]);
    assert.match(tool.description, /\[canvas-comments\]/);
    assert.match(tool.description, /batch/);
    assert.match(tool.description, /withdrew/);
    assert.match(tool.description, /table evidence/);
    const kv = ManagedSession.systemToolDefs().find((t) => t.name === "canvas_kv");
    assert.ok(kv, "canvas_kv stays");
});

// ─── Review cases: send identity, fences, unknown outcomes ────

test("review: batch ids are per slot; only the server queue id settles a batch", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t1 } = await createThread(deps, WRITER);
    const t2 = tid();
    assert.equal((await op(deps, WRITER, { op: "create", slot: 2, tid: t2, anchor: { kind: "canvas" }, quote: "", rev: 5, text: "slot two" })).ok, true);
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t1, rid: null }] })).ok, true);
    assert.equal((await op(deps, WRITER, { op: "send", slot: 2, batch: b, items: [{ tid: t2, rid: null }] })).ok, true, "the same client id on another slot");
    assert.deepEqual(deps.sent.map((x) => x.options.clientMessageIds[0]), [qid(b, 1), qid(b, 2)]);
    const chat = store.addEvent("user.message", { content: "just chatting", clientMessageIds: [b] });
    assert.equal((await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: chat.seq })).batch.status, "queued", "a plain chat id is not ours");
    const two = store.addEvent("user.message", { content: msg(b, 2), clientMessageIds: [qid(b, 2)] });
    assert.equal((await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: two.seq })).batch.status, "queued", "slot 2's delivery does not settle slot 1");
    assert.equal((await op(deps, WRITER, { op: "reconcile", slot: 2, batch: b, seq: two.seq })).batch.status, "delivered");
    assert.equal(store.thread(t1).sent, 0);
    assert.equal(store.thread(t2, 2).sent, 1);
});

test("review: a reference-only message names each thread, and the agent can read it after delivery", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const items = [];
    for (let i = 0; i < 10; i++) items.push({ tid: (await createThread(deps, WRITER, { text: `${i}`.padEnd(4000, "z") })).tid, rid: null });
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items });
    const body = JSON.parse(deps.sent[0].prompt.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length));
    assert.match(body.note, /op: "list"/);
    const ev = store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    const krev = (await store.canvasKvGet(SID, 1, `cm/t/${items[1].tid}`)).rev;
    await op(deps, WRITER, { op: "delete", slot: 1, tid: items[1].tid, expectRev: krev });
    const settled = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(settled.batch.status, "delivered");
    assert.deepEqual(store.batchRow(b).notes, [`${items[1].tid}: deleted after send`]);
    const first = await op(deps, AGENT, { op: "get", slot: 1, tid: body.items[0].key.slice("cm/t/".length) });
    assert.equal(first.ok, true);
    assert.equal(first.thread.status, "sent");
    assert.equal((await op(deps, AGENT, { op: "get", slot: 1, tid: items[1].tid })).code, "NOT_FOUND", "withdrawn");
    const receipt = await op(deps, AGENT, { op: "list", slot: 1, batch: b });
    assert.equal(receipt.batch.status, "delivered", "the receipt stays readable by batch id");
    assert.equal(receipt.threads.length, 9);
});

test("review: an edit that read the thread before the claim fails after the fence; the agent gets the sent text", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER, { text: "Original" });
    const krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
    let release;
    const held = new Promise((r) => { release = r; });
    let reached;
    const atWrite = new Promise((r) => { reached = r; });
    store.beforeWriteOf.set(`cm/t/${t}`, async () => { reached(); await held; });
    const edit = op(deps, WRITER, { op: "edit", slot: 1, tid: t, text: "Changed", expectRev: krev });
    await atWrite; // the edit read the row and found no claim; its write waits
    const b = bid();
    const sent = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(sent.batch.status, "queued");
    release();
    assert.equal((await edit).code, "CONFLICT");
    assert.equal(JSON.parse(deps.sent[0].prompt.slice(CANVAS_COMMENTS_MESSAGE_PREFIX.length)).items[0].text, "Original");
    assert.equal(store.thread(t).text, "Original");
});

test("review: an edit that lands between step 1 and the fence withdraws the claim; the edit stays", async () => {
    const store = makeStore();
    const { tid: t } = await createThread(makeDeps(store), WRITER, { text: "Original" });
    const deps = makeDeps(store, {
        hooks: {
            beforeClaim: async () => {
                const krev = (await store.canvasKvGet(SID, 1, `cm/t/${t}`)).rev;
                assert.equal((await op(makeDeps(store), WRITER, { op: "edit", slot: 1, tid: t, text: "Edited", expectRev: krev })).ok, true);
            },
        },
    });
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(r.code, "CONFLICT", JSON.stringify(r));
    assert.equal(r.thread, undefined);
    assert.equal(deps.sent.length, 0);
    assert.equal(store.batchRow(b), null);
    assert.equal(store.thread(t).text, "Edited");
});

test("review: a claim that read before another send fenced the thread stops at its own fence", async () => {
    const store = makeStore();
    const { tid: t } = await createThread(makeDeps(store), WRITER);
    const t0 = Date.parse("2026-12-08T00:00:00Z");
    const sent = [];
    const enqueueImpl = async (prompt, options) => { sent.push(options.clientMessageIds[0]); };
    const a = bid(); const b = bid();
    const tabA = makeDeps(store, {
        now: () => t0, enqueueImpl,
        hooks: {
            beforeClaim: async () => {
                const rb = await op(makeDeps(store, { now: () => t0 + 1000, enqueueImpl }), WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
                assert.equal(rb.batch.status, "queued");
            },
        },
    });
    const ra = await op(tabA, WRITER, { op: "send", slot: 1, batch: a, items: [{ tid: t, rid: null }] });
    assert.equal(ra.code, "CONFLICT", JSON.stringify(ra));
    assert.deepEqual(sent, [qid(b)], "one send of the item");
    assert.equal(store.batchRow(a), null);
});

test("review: Send again never withdraws a claim that may have been accepted", async () => {
    const store = makeStore();
    let now = Date.parse("2026-12-08T00:00:00Z");
    let fail = "unknown";
    const deps = makeDeps(store, {
        now: () => now,
        enqueueImpl: async () => {
            if (fail === "unknown") throw Object.assign(new Error("connection reset"), { enqueueOutcomeUnknown: true });
            throw Object.assign(new Error("session is terminal"), { code: "CONFLICT" });
        },
    });
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] })).batch.status, "claimed");
    now += 121_000;
    fail = "definite";
    const again = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(again.batch.status, "claimed", "a later refusal does not disprove the first attempt");
    assert.equal(store.batchRow(b).status, "claimed");
});

test("review: Send again of a claim whose delivery already started settles it instead of sending again", async () => {
    const store = makeStore();
    let now = Date.parse("2026-12-08T00:00:00Z");
    const { tid: t } = await createThread(makeDeps(store), WRITER);
    const { tid: t2 } = await createThread(makeDeps(store), WRITER);
    const stopped = makeDeps(store, { now: () => now, hooks: { afterEnqueue: () => { throw new Error("server stopped"); } } });
    const b = bid();
    await assert.rejects(op(stopped, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t2, rid: null }] }));
    // A delivery that marked one thread and stopped (its event is older than the scan window allows to be found).
    const ev = store.addEvent("user.message", { content: stopped.sent[0].prompt, clientMessageIds: [qid(b)] });
    store.failWriteOf.set(`cm/t/${t2}`, "quota_bytes");
    const partial = await op(makeDeps(store, { now: () => now }), WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(partial.batch.status, "claimed");
    assert.equal(store.batchRow(b).deliveredSeq, ev.seq, "the found delivery is remembered");
    now += 121_000;
    const deps = makeDeps(store, { now: () => now });
    const again = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t2, rid: null }] });
    assert.equal(again.batch.status, "delivered", JSON.stringify(again));
    assert.equal(deps.sent.length, 0, "not sent again");
    assert.equal(store.thread(t2).sent, 1);
});

test("review: an enqueue whose outcome is unknown keeps the claim; the later event settles it", async () => {
    const store = makeStore();
    const deps = makeDeps(store, { enqueueImpl: async () => { throw Object.assign(new Error("connection reset"), { enqueueOutcomeUnknown: true }); } });
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    const r = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal(r.ok, true);
    assert.equal(r.batch.status, "claimed");
    assert.equal(r.threads[0].status, "queued", "not editable while the outcome is unknown");
    const ev = store.addEvent("user.message", { content: msg(b), clientMessageIds: [qid(b)] }, 120_000);
    const list = await op(makeDeps(store), WRITER, { op: "list", slot: 1 });
    assert.equal(list.threads[0].status, "sent");
    assert.equal(ev.seq > 0, true);
});

test("review: a delivery whose thread write is refused keeps the batch live; the next reconcile finishes it", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    const ev = store.addEvent("user.message", { content: msg(b), clientMessageIds: [qid(b)] });
    store.failWriteOf.set(`cm/t/${t}`, "quota_bytes");
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "queued");
    assert.equal(r.threads[0].status, "queued");
    assert.notEqual(store.batchRow(b), null);
    const again = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(again.batch.status, "delivered");
    assert.equal(store.thread(t).sent, 1);
});

test("review: a deleted reply id is never used again; a batch id is not reused for other items", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const rid = tid();
    const r1 = await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "oops" });
    assert.equal((await op(deps, WRITER, { op: "delete", slot: 1, tid: t, rid, expectRev: r1.thread.krev })).ok, true);
    assert.equal((await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "oops" })).code, "CONFLICT");
    const { tid: t2 } = await createThread(deps, WRITER);
    const b = bid();
    await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] });
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t2, rid: null }] })).code, "CONFLICT");
});

test("review: a record that missed its draw's write is not trusted; the latest draw event decides", async () => {
    const store = makeStore({ settings: { comments: true, clearedRev: 0, drawnRev: 5, latestRev: 6 } });
    store.addEvent("session.canvas_updated", { rev: 6, slot: 1, comments: false, clearedRev: 0 });
    const deps = makeDeps(store);
    const r = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "canvas" }, quote: "", rev: 6, text: "x" });
    assert.equal(r.code, "OPTED_OUT");
    assert.equal(store.settings.drawnRev, 6, "the record is repaired from the event");
    assert.equal(store.settings.comments, false);
});

test("review: a draw whose record write fails still opts out, and its clear is carried", async () => {
    const store = drawCatalog(makeStore());
    const realSet = store.setCanvasCommentSettings;
    const ops = createCanvasOperations({ catalog: store, artifactStore: artifacts(), factStore: null, writerSessionId: SID, workerNodeId: "w", agentIdentity: null, mode: "agent" });
    await ops.drawCanvas({ html: "<p>one</p>" });
    store.setCanvasCommentSettings = async () => { throw new Error("record write failed"); };
    await ops.drawCanvas({ html: "" });
    await ops.drawCanvas({ html: `<!-- CANVAS-APP-MANIFEST {"comments":false} --><p>x</p>` });
    assert.equal(store.recorded.at(-1).data.clearedRev, 2, "the clear is carried from the event");
    store.setCanvasCommentSettings = realSet;
    const r = await op(makeDeps(store), WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "canvas" }, quote: "", rev: 3, text: "x" });
    assert.equal(r.code, "OPTED_OUT");
    assert.deepEqual({ ...store.settings, latestRev: undefined }, { comments: false, clearedRev: 2, drawnRev: 3, latestRev: undefined });
});

test("review: strict input: inherited op names and unknown nested anchor fields", async () => {
    const deps = makeDeps(makeStore());
    for (const opName of ["constructor", "toString", "__proto__"]) {
        assert.equal((await op(deps, WRITER, { op: opName, slot: 1 })).code, "INVALID_REQUEST", opName);
    }
    const target = { tag: "p", text: "x", hash: "h", scope: { id: "s", path: "p", extra: 1 } };
    const r = await op(deps, WRITER, { op: "create", slot: 1, tid: tid(), anchor: { kind: "part", target }, quote: "", rev: 5, text: "x" });
    assert.equal(r.code, "INVALID_REQUEST");
    const get = await op(deps, READER, { op: "list", slot: 1 });
    assert.equal(get.ok, true);
});

// ─── Integrated code review fixes ────────────────────────────────

test("IC-1: a user.message with the queue id settles only when it carries the comment line of that batch", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER);
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }] })).ok, true);
    const prompt = deps.sent[0].prompt;
    const forged = [
        { content: "just chatting", clientMessageIds: [qid(b)] },
        { content: msg(bid()), clientMessageIds: [qid(b)] },
        { content: msg(b, 2), clientMessageIds: [qid(b)] },
        { content: `see ${prompt}`, clientMessageIds: [qid(b)] },
        { content: prompt, clientMessageIds: [`${qid(b)}x`] },
    ];
    for (const data of forged) {
        const ev = store.addEvent("user.message", data);
        const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
        assert.equal(r.batch.status, "queued", JSON.stringify(data).slice(0, 80));
    }
    const listed = await op(deps, WRITER, { op: "list", slot: 1 });
    assert.equal(listed.batches.find((x) => x.batch === b).status, "queued", "the list scan does not settle on them either");
    assert.equal(store.thread(t).sent, 0);
    // A shared session prefixes the writer's name; the comment line still settles it.
    const ev = store.addEvent("user.message", { content: `[FROM: Wes (collaborator)]\n${prompt}`, clientMessageIds: [qid(b)] });
    assert.equal((await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq })).batch.status, "delivered");
    assert.equal(store.thread(t).sent, 1);
});

test("IC-6: delivery marks an item only when its text still matches the claim; a reply on the same thread does not block it", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: edited } = await createThread(deps, WRITER, { text: "first text" });
    const { tid: replied } = await createThread(deps, WRITER, { text: "stays" });
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: edited, rid: null }, { tid: replied, rid: null }] })).ok, true);
    // An edit that slipped past the hold (the row changed outside this send), and another person's reply.
    const raw = await store.canvasKvGet(SID, 1, `cm/t/${edited}`);
    const envelope = structuredClone(raw.value);
    envelope.v.text = "second text";
    assert.equal((await store.canvasKvWrite(SID, 1, `cm/t/${edited}`, envelope, raw.rev, {})).status, "written");
    assert.equal((await op(deps, WRITER2, { op: "reply", slot: 1, tid: replied, rid: tid(), rev: 5, text: "a reply" })).ok, true);
    const ev = store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.equal(store.thread(edited).sent, 0, "the edited text was never sent: it stays saved");
    assert.equal(store.thread(replied).sent, 1, "a reply by someone else does not change the sent item");
    assert.deepEqual(store.batchRow(b).notes, [`${edited}: edited after send`]);
    const view = r.threads.find((x) => x.tid === edited);
    assert.equal(view.status, "saved");
});

test("IC-6: a delivered send names the items edited after the send (edited), on reconcile, list by batch and the author's list", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: kept } = await createThread(deps, WRITER, { text: "kept" });
    const { tid: edited } = await createThread(deps, WRITER, { text: "first text" });
    const { tid: replied } = await createThread(deps, WRITER, { text: "root" });
    const rid = tid();
    assert.equal((await op(deps, WRITER, { op: "reply", slot: 1, tid: replied, rid, rev: 5, text: "reply text" })).ok, true);
    const b = bid();
    const items = [{ tid: kept, rid: null }, { tid: edited, rid: null }, { tid: replied, rid }];
    const sent = await op(deps, WRITER, { op: "send", slot: 1, batch: b, items });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.batch.edited, [], "a send has no edited items yet");
    for (const [t, change] of [[edited, (v) => { v.text = "second text"; }], [replied, (v) => { v.replies[0].text = "changed reply"; }]]) {
        const raw = await store.canvasKvGet(SID, 1, `cm/t/${t}`);
        const envelope = structuredClone(raw.value);
        change(envelope.v);
        assert.equal((await store.canvasKvWrite(SID, 1, `cm/t/${t}`, envelope, raw.rev, {})).status, "written");
    }
    const ev = store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.deepEqual(r.batch.edited, [edited, `${replied}/${rid}`]);
    assert.deepEqual(r.batch.items, [kept, edited, `${replied}/${rid}`]);
    assert.equal(store.thread(kept).sent, 1);
    assert.equal(store.thread(edited).sent, 0);
    assert.equal(store.thread(replied).replies[0].sent, 0);
    const byBatch = await op(deps, WRITER, { op: "list", slot: 1, batch: b });
    assert.deepEqual(byBatch.batch.edited, [edited, `${replied}/${rid}`]);
    const agent = await op(deps, AGENT, { op: "list", slot: 1, batch: b });
    assert.deepEqual(agent.batch.edited, [edited, `${replied}/${rid}`], "the agent sees which items it did not get");
    // The author's list keeps a delivered send while it has edited items, so the portal can offer to send them again.
    const listed = await op(deps, WRITER, { op: "list", slot: 1 });
    const receipt = listed.batches.find((x) => x.batch === b);
    assert.equal(receipt?.status, "delivered");
    assert.deepEqual(receipt.edited, [edited, `${replied}/${rid}`]);
    assert.equal(listed.threads.find((x) => x.tid === edited).status, "saved");
    // A delivered send without edited items is not listed, as before.
    const { tid: plain } = await createThread(deps, WRITER, { text: "plain" });
    const b2 = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b2, items: [{ tid: plain, rid: null }] })).ok, true);
    const ev2 = store.addEvent("user.message", { content: deps.sent[1].prompt, clientMessageIds: [qid(b2)] });
    const r2 = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b2, seq: ev2.seq });
    assert.equal(r2.batch.status, "delivered");
    assert.deepEqual(r2.batch.edited, []);
    assert.equal((await op(deps, WRITER, { op: "list", slot: 1 })).batches.some((x) => x.batch === b2), false);
});

test("IC-6: an item whose text is back to the sent text by the retry after a conflict is sent, not edited", async () => {
    const store = makeStore();
    const deps = makeDeps(store);
    const { tid: t } = await createThread(deps, WRITER, { text: "original" });
    const rid = tid();
    assert.equal((await op(deps, WRITER, { op: "reply", slot: 1, tid: t, rid, rev: 5, text: "reply" })).ok, true);
    const b = bid();
    assert.equal((await op(deps, WRITER, { op: "send", slot: 1, batch: b, items: [{ tid: t, rid: null }, { tid: t, rid }] })).ok, true);
    const write = async (text) => {
        const raw = await store.canvasKvGet(SID, 1, `cm/t/${t}`);
        const envelope = structuredClone(raw.value);
        envelope.v.text = text;
        assert.equal((await store.canvasKvWrite(SID, 1, `cm/t/${t}`, envelope, raw.rev, {})).status, "written");
    };
    await write("changed");
    // The delivery's first thread write (the reply) loses to a write that puts the sent text back.
    store.beforeWriteOf.set(`cm/t/${t}`, () => write("original"));
    const ev = store.addEvent("user.message", { content: deps.sent[0].prompt, clientMessageIds: [qid(b)] });
    const r = await op(deps, WRITER, { op: "reconcile", slot: 1, batch: b, seq: ev.seq });
    assert.equal(r.batch.status, "delivered");
    assert.deepEqual(r.batch.edited, []);
    assert.equal(store.thread(t).sent, 1);
    assert.equal(store.thread(t).replies[0].sent, 1);
});

test("message: places name diagrams, leaf blocks and data-part parts", () => {
    const part = (target) => describeCanvasCommentAnchor({ kind: "part", target });
    assert.equal(part({ tag: "svg", id: "lifecycle" }), "diagram #lifecycle");
    assert.equal(part({ tag: "text" }), "diagram label");
    assert.equal(part({ tag: "g", id: "n-orch", part: { svg: "#lifecycle", name: "orchestrator" } }), "diagram box #n-orch (Part: orchestrator)");
    assert.equal(part({ tag: "div", part: { svg: "html", name: "latency" } }), "box (Part: latency)");
    assert.equal(part({ tag: "dd" }), "value");
    assert.equal(part({ tag: "aside", id: "notes" }), "side panel #notes");
    assert.equal(part({ tag: "marquee" }), "marquee element");
    assert.equal(describeCanvasCommentAnchor({ kind: "text", start: { target: { tag: "figcaption" } } }), "text in caption");
});
