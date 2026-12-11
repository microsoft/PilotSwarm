/**
 * The canvas KV chokepoint — pure rules, no database.
 *
 * Pins interactive-canvas-apps Parts C/D/E/H/I as code:
 *   key grammar and limits; who may write (policy × manifest × relation);
 *   reserved prefixes; author-bound overwrites; the req/* status cap; the
 *   envelope; and the store-status → result mapping (CAS, quota, size).
 *
 * Run: node --test test/unit/canvas-kv.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
    validateCanvasKvKey, canvasKvGlobMatches, resolveCanvasKvViewer, decideCanvasKvWrite,
    readCanvasKv, writeCanvasKv, CANVAS_KV_VALUE_MAX_BYTES,
} from "../../dist/canvas-kv.js";
import * as canvasKv from "../../dist/canvas-kv.js";
import { extractCanvasAppManifest, normalizeCanvasKvManifest } from "../../dist/canvas-app-manifest.js";

const ALICE = { kind: "user", provider: "test", subject: "alice", isAdmin: false, label: "Alice" };
const BOB = { kind: "user", provider: "test", subject: "bob", isAdmin: false, label: "Bob" };
const ADA = { kind: "user", provider: "test", subject: "ada", isAdmin: true, label: "Ada" };
const AGENT = { kind: "agent", sessionId: "s1" };
const LINK = { kind: "link", writerId: "w_1", label: "Sam", writeEnabled: false };

const snapshot = (over = {}) => ({
    rootSessionId: "s1", isSystem: false, visibility: "private",
    owner: { provider: "test", subject: "alice" }, viewerIsOwner: false, viewerShareAccess: null, ...over,
});
const VIEWERS = { write: "viewers", shared: ["app/task/*"] };

// ─── Keys and globs ────────────────────────────────────────────

test("key grammar: charset, length, no leading slash, no dot-dot", () => {
    assert.equal(validateCanvasKvKey("app/note/1"), null);
    assert.equal(validateCanvasKvKey("req/7f3a.1_x-y"), null);
    assert.match(validateCanvasKvKey(""), /required/);
    assert.match(validateCanvasKvKey("a".repeat(201)), /200/);
    assert.match(validateCanvasKvKey("app/no spaces"), /letters/);
    assert.match(validateCanvasKvKey("/app"), /start with/);
    assert.match(validateCanvasKvKey("app/../x"), /\.\./);
    assert.match(validateCanvasKvKey(42), /required/);
});

test("globs: prefix star, bare star, exact", () => {
    assert.equal(canvasKvGlobMatches("app/task/*", "app/task/1"), true);
    assert.equal(canvasKvGlobMatches("app/task/*", "app/task/1/sub"), true);
    assert.equal(canvasKvGlobMatches("app/task/*", "app/tasks"), false);
    assert.equal(canvasKvGlobMatches("*", "anything"), true);
    assert.equal(canvasKvGlobMatches("app/x", "app/x"), true);
    assert.equal(canvasKvGlobMatches("app/x", "app/xy"), false);
});

// ─── Who may write ─────────────────────────────────────────────

test("owner, admin, agent and session writers always write; a stranger never does", () => {
    const owner = resolveCanvasKvViewer(ALICE, snapshot({ viewerIsOwner: true }), { kvAccess: "owner", kvManifest: null });
    assert.equal(owner.me.relation, "owner"); assert.equal(owner.me.canWrite, true); assert.equal(owner.privileged, true);
    const admin = resolveCanvasKvViewer(ADA, snapshot(), { kvAccess: "owner", kvManifest: null });
    assert.equal(admin.me.relation, "admin"); assert.equal(admin.me.canWrite, true);
    const agent = resolveCanvasKvViewer(AGENT, null, { kvAccess: "owner", kvManifest: null });
    assert.equal(agent.me.relation, "agent"); assert.equal(agent.me.canWrite, true); assert.equal(agent.me.id, "agent:s1");
    const writer = resolveCanvasKvViewer(BOB, snapshot({ viewerShareAccess: "write" }), { kvAccess: "owner", kvManifest: null });
    assert.equal(writer.me.canWrite, true, "the agent law: session write ⇒ canvas write, whatever the policy");
    const viewer = resolveCanvasKvViewer(BOB, snapshot(), { kvAccess: "readers", kvManifest: VIEWERS });
    assert.equal(viewer.me.relation, "viewer"); assert.equal(viewer.me.canWrite, false, "no session access at all: read-only even under readers");
});

test("a session READER writes only when BOTH switches are on: policy readers|link AND manifest kv.write viewers", () => {
    const reader = (kvAccess, kvManifest) => resolveCanvasKvViewer(BOB, snapshot({ viewerShareAccess: "read" }), { kvAccess, kvManifest });
    assert.equal(reader("owner", VIEWERS).me.canWrite, false, "policy owner");
    assert.equal(reader("readers", null).me.canWrite, false, "app declares no kv");
    assert.equal(reader("readers", { write: "owner" }).me.canWrite, false, "app says owner");
    assert.equal(reader("readers", VIEWERS).me.canWrite, true);
    assert.equal(reader("link", VIEWERS).me.canWrite, true);
    assert.equal(reader("readers", VIEWERS).me.relation, "collaborator");
    assert.equal(reader("readers", VIEWERS).privileged, false);
});

test("deployment-wide visibility counts as the share it grants", () => {
    const sharedRead = resolveCanvasKvViewer(BOB, snapshot({ visibility: "shared_read" }), { kvAccess: "readers", kvManifest: VIEWERS });
    assert.equal(sharedRead.me.canWrite, true);
    assert.equal(sharedRead.privileged, false);
    const sharedWrite = resolveCanvasKvViewer(BOB, snapshot({ visibility: "shared_write" }), { kvAccess: "owner", kvManifest: null });
    assert.equal(sharedWrite.privileged, true);
});

test("a link bearer is read-only until the read/write link door ships", () => {
    const bearer = resolveCanvasKvViewer(LINK, null, { kvAccess: "link", kvManifest: VIEWERS });
    assert.equal(bearer.me.relation, "link");
    assert.equal(bearer.me.canWrite, false);
    const enabled = resolveCanvasKvViewer({ ...LINK, writeEnabled: true }, null, { kvAccess: "link", kvManifest: VIEWERS });
    assert.equal(enabled.me.canWrite, true, "the door decides writeEnabled; the rule is ready for it");
    assert.equal(resolveCanvasKvViewer({ ...LINK, writeEnabled: true }, null, { kvAccess: "readers", kvManifest: VIEWERS }).me.canWrite, false, "readers never admits bearers");
});

// ─── Per-key rules ─────────────────────────────────────────────

const collaborator = resolveCanvasKvViewer(BOB, snapshot({ viewerShareAccess: "read" }), { kvAccess: "readers", kvManifest: VIEWERS });
const owner = resolveCanvasKvViewer(ALICE, snapshot({ viewerIsOwner: true }), { kvAccess: "readers", kvManifest: VIEWERS });
const agent = resolveCanvasKvViewer(AGENT, null, { kvAccess: "readers", kvManifest: VIEWERS });
const put = (key, value, extra = {}) => ({ op: "put", key, value, ...extra });

test("reserved prefixes: cfg/ owner+agent, evt/ owner+agent, ui/<me> only its writer", () => {
    assert.equal(decideCanvasKvWrite(collaborator, put("cfg/role/bob", "admin"), null).ok, false, "cfg self-serve is the hole the lock closes");
    assert.equal(decideCanvasKvWrite(owner, put("cfg/policy", {}), null).ok, true);
    assert.equal(decideCanvasKvWrite(agent, put("cfg/policy", {}), null).ok, true);
    assert.equal(decideCanvasKvWrite(collaborator, put("evt/1", {}), null).ok, false);
    assert.equal(decideCanvasKvWrite(agent, put("evt/1", {}), null).ok, true);
    assert.equal(decideCanvasKvWrite(collaborator, put("ui/test/bob", { typing: true }), null).ok, true);
    assert.equal(decideCanvasKvWrite(collaborator, put("ui/test/alice", { typing: true }), null).ok, false, "someone else's presence row");
    assert.equal(decideCanvasKvWrite(owner, put("ui/test/bob", {}), null).ok, true, "privileged writers may touch any row");
});

test("author-bound: a collaborator overwrites only their own rows, unless the app shares the prefix", () => {
    const aliceRow = { by: { kind: "user", id: "test/alice", label: "Alice" } };
    const bobRow = { by: { kind: "user", id: "test/bob", label: "Bob" } };
    assert.equal(decideCanvasKvWrite(collaborator, put("app/note/1", "x"), aliceRow).ok, false);
    assert.equal(decideCanvasKvWrite(collaborator, put("app/note/1", "x"), bobRow).ok, true);
    assert.equal(decideCanvasKvWrite(collaborator, put("app/note/1", "x"), null).ok, true, "a new row");
    assert.equal(decideCanvasKvWrite(collaborator, put("app/task/9", "x"), aliceRow).ok, true, "shared glob");
    assert.equal(decideCanvasKvWrite(collaborator, { op: "delete", key: "app/note/1" }, aliceRow).ok, false);
    assert.equal(decideCanvasKvWrite(owner, put("app/note/1", "x"), bobRow).ok, true);
});

test("req/*: collaborators SUGGEST, the owner and the agent QUEUE and LAND", () => {
    const d = decideCanvasKvWrite(collaborator, put("req/1", { op: "expand", status: "queued" }), null);
    assert.equal(d.ok, true); assert.equal(d.value.status, "suggested"); assert.equal(d.capped, "suggested");
    const done = decideCanvasKvWrite(collaborator, put("req/1", { status: "done", result: 1 }), null);
    assert.equal(done.value.status, "suggested", "a collaborator cannot land a request either");
    const own = decideCanvasKvWrite(owner, put("req/1", { status: "queued" }), null);
    assert.equal(own.value.status, "queued"); assert.equal(own.capped, undefined);
    const ag = decideCanvasKvWrite(agent, put("req/1", { status: "done" }), null);
    assert.equal(ag.value.status, "done");
    const already = decideCanvasKvWrite(collaborator, put("req/2", { status: "suggested" }), null);
    assert.equal(already.capped, undefined, "already suggested: nothing to cap");
});

test("a viewer with no write may not write anything", () => {
    const viewer = resolveCanvasKvViewer(BOB, snapshot({ viewerShareAccess: "read" }), { kvAccess: "owner", kvManifest: VIEWERS });
    const d = decideCanvasKvWrite(viewer, put("app/x", 1), null);
    assert.equal(d.ok, false); assert.equal(d.code, "FORBIDDEN");
});

// ─── The store-facing surface ──────────────────────────────────

function fakeStore({ policy = "readers", manifest = VIEWERS, rows = new Map(), statuses = [] } = {}) {
    const writes = [];
    const lists = [];
    const gets = [];
    return {
        writes,
        lists,
        gets,
        rows,
        getSessionAccess: async (_sid, who) => snapshot({ viewerIsOwner: who.subject === "alice", viewerShareAccess: who.subject === "bob" ? "read" : null }),
        getCanvasKvSettings: async () => ({ kvAccess: policy, kvManifest: manifest, latestRev: 1 }),
        canvasKvGet: async (_s, _slot, key) => { gets.push(key); return rows.get(key) ?? null; },
        canvasKvList: async (_s, _slot, prefix, limit, after, exclude = null) => {
            lists.push({ prefix, limit, after, exclude });
            return [...rows.values()]
                .filter((r) => (!prefix || r.key.startsWith(prefix)) && (!after || r.key > after) && (!exclude || !r.key.startsWith(exclude)))
                .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, limit);
        },
        canvasKvWrite: async (_s, _slot, key, value, ifMatch, limits) => {
            writes.push({ key, value, ifMatch, limits });
            const forced = statuses.shift();
            if (forced) return forced;
            const prev = rows.get(key);
            const rev = (prev?.rev ?? 0) + 1;
            if (value === null) { rows.delete(key); return { status: prev ? "deleted" : "not_found", rev, sizeBytes: 0 }; }
            rows.set(key, { key, value, rev, updatedAt: "now" });
            return { status: "written", rev, sizeBytes: JSON.stringify(value).length };
        },
    };
}

test("write stamps the envelope server-side and reports each op individually", async () => {
    const store = fakeStore();
    const out = await writeCanvasKv(store, "s1", 1, BOB, [
        put("app/note/1", { text: "hi" }),
        put("bad key", 1),
        put("cfg/x", 1),
        put("req/1", { status: "queued" }),
    ]);
    assert.deepEqual(out.results.map((r) => [r.key, r.ok, r.code ?? null, r.capped ?? null]), [
        ["app/note/1", true, null, null],
        ["bad key", false, "INVALID_KEY", null],
        ["cfg/x", false, "FORBIDDEN", null],
        ["req/1", true, null, "suggested"],
    ]);
    const env = store.writes[0].value;
    assert.deepEqual(env.v, { text: "hi" });
    assert.deepEqual(env.by, { kind: "user", id: "test/bob", label: "Bob" });
    assert.match(env.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(store.writes[0].limits.maxValueBytes, CANVAS_KV_VALUE_MAX_BYTES);
    assert.equal(store.writes[1]?.key, "req/1", "the refused ops never reached the store");
    assert.equal(store.writes[1].value.v.status, "suggested", "the CAPPED value is what got stored");
});

test("unknown ops, malformed ifMatch, and out-of-range slots are refused, never executed", async () => {
    const store = fakeStore();
    const out = await writeCanvasKv(store, "s1", 1, ALICE, [
        { op: "DELETE", key: "app/a" },
        { op: "frob", key: "app/b" },
        { key: "app/c", value: 1 },
        put("app/d", 1, { ifMatch: "abc" }),
        put("app/e", 1, { ifMatch: -1 }),
        put("app/f", 1, { ifMatch: 2.5 }),
        put("app/g", 1, { ifMatch: "3" }),
        put("app/h..i", 1),
    ]);
    assert.deepEqual(out.results.map((r) => [r.key, r.ok, r.code ?? null]), [
        ["app/a", false, "INVALID_REQUEST"], ["app/b", false, "INVALID_REQUEST"], ["app/c", false, "INVALID_REQUEST"],
        ["app/d", false, "INVALID_REQUEST"], ["app/e", false, "INVALID_REQUEST"], ["app/f", false, "INVALID_REQUEST"],
        ["app/g", true, null], ["app/h..i", false, "INVALID_KEY"],
    ]);
    assert.equal(store.writes.length, 1, "only the well-formed op reached the store");
    assert.equal(store.writes[0].ifMatch, 3, "a numeric string ifMatch is accepted as its integer");
    await assert.rejects(readCanvasKv(store, "s1", 11, ALICE), (e) => e.code === "INVALID_REQUEST" && /1-10/.test(e.message));
    await assert.doesNotReject(readCanvasKv(store, "s1", 10, ALICE), "slot 10 is a canvas");
    await assert.rejects(writeCanvasKv(store, "s1", 0, ALICE, [put("app/x", 1)]), (e) => e.code === "INVALID_REQUEST");
    await assert.rejects(writeCanvasKv(store, "s1", "abc", ALICE, [put("app/x", 1)]), (e) => e.code === "INVALID_REQUEST");
});

test("store statuses map to result codes: conflict, too_large, quota", async () => {
    const store = fakeStore({ statuses: [
        { status: "conflict", rev: 4, sizeBytes: null },
        { status: "too_large", rev: 0, sizeBytes: 20000 },
        { status: "quota_keys", rev: 0, sizeBytes: 5 },
        { status: "quota_bytes", rev: 0, sizeBytes: 5 },
        { status: "not_found", rev: 0, sizeBytes: null },
    ] });
    const out = await writeCanvasKv(store, "s1", 1, ALICE, [
        put("app/a", 1, { ifMatch: 3 }), put("app/b", 1), put("app/c", 1), put("app/d", 1), { op: "delete", key: "app/gone" },
    ]);
    assert.deepEqual(out.results.map((r) => [r.ok, r.code ?? null, r.rev ?? null]), [
        [false, "CONFLICT", 4], [false, "TOO_LARGE", null], [false, "QUOTA", null], [false, "QUOTA", null], [true, null, 0],
    ]);
    assert.equal(store.writes[0].ifMatch, 3, "ifMatch reaches the store untouched");
});

test("read returns entries as {key, v, by, at, rev}, me, policy, and a cursor when the page is full", async () => {
    const rows = new Map();
    for (let i = 0; i < 5; i++) rows.set(`app/n/${i}`, { key: `app/n/${i}`, value: { v: i, by: { kind: "user", id: "test/alice", label: "A" }, at: "t" }, rev: 1, updatedAt: "now" });
    rows.set("req/1", { key: "req/1", value: { v: { status: "queued" }, by: { kind: "agent", id: "agent:s1", label: "agent" }, at: "t" }, rev: 2, updatedAt: "now" });
    const store = fakeStore({ rows });
    const page = await readCanvasKv(store, "s1", 1, BOB, { prefix: "app/", limit: 2 });
    assert.deepEqual(page.entries.map((e) => e.key), ["app/n/0", "app/n/1"]);
    assert.equal(page.nextAfter, "app/n/1");
    assert.deepEqual(page.entries[0], { key: "app/n/0", v: 0, by: { kind: "user", id: "test/alice", label: "A" }, at: "t", rev: 1 });
    assert.equal(page.me.relation, "collaborator"); assert.equal(page.me.canWrite, true); assert.equal(page.policy, "readers");
    const rest = await readCanvasKv(store, "s1", 1, BOB, { prefix: "app/", limit: 2, after: "app/n/1" });
    assert.deepEqual(rest.entries.map((e) => e.key), ["app/n/2", "app/n/3"]);
    const one = await readCanvasKv(store, "s1", 1, BOB, { key: "req/1" });
    assert.equal(one.entries[0].by.kind, "agent");
    const none = await readCanvasKv(store, "s1", 1, BOB, { key: "req/9" });
    assert.equal(none.entries.length, 0);
    await assert.rejects(readCanvasKv(store, "s1", 1, BOB, { key: "bad key" }), /letters/);
});

test("a principal with no access is refused before any row is read", async () => {
    const store = fakeStore();
    await assert.rejects(readCanvasKv(store, "s1", 1, { kind: "user", provider: "test", subject: "dave", isAdmin: false }), (e) => e.code === "FORBIDDEN");
    await assert.rejects(writeCanvasKv(store, "s1", 1, { kind: "user", provider: "test", subject: "dave", isAdmin: false }, [put("app/x", 1)]), (e) => e.code === "FORBIDDEN");
    assert.equal(store.writes.length, 0);
});

// ─── Canvas comments: the cm/ prefix ──────────────────────────

const {
    canvasKvKeyClass, writeCanvasCommentRow,
    CANVAS_COMMENT_THREAD_MAX_KEYS, CANVAS_COMMENT_THREAD_MAX_BYTES,
    CANVAS_COMMENT_THREAD_VALUE_MAX_BYTES, CANVAS_COMMENT_CONTROL_VALUE_MAX_BYTES,
} = canvasKv;

const rowOf = (key, by, extra = {}) => ({ key, value: { v: key, by, at: "t", ...extra }, rev: 1, updatedAt: "now" });
const ALICE_BY = { kind: "user", id: "test/alice", label: "Alice" };

/** app rows around comment rows: cm/ sorts between them, so paging must skip it. */
function commentRows() {
    const rows = new Map();
    for (const key of ["a/1", "b/1", "cm/b/x", "cm/mode", "cm/t/aaa", "cm/t/bbb", "d/1", "z/1"]) {
        rows.set(key, rowOf(key, ALICE_BY, key.startsWith("cm/") ? { src: "cm" } : {}));
    }
    return rows;
}

test("key classes: thread is cm/t/, control is the rest of cm/, every other key is app", () => {
    assert.equal(canvasKvKeyClass("cm/t/abc"), "thread");
    assert.equal(canvasKvKeyClass("cm/mode"), "control");
    assert.equal(canvasKvKeyClass("cm/b/batch1"), "control");
    assert.equal(canvasKvKeyClass("cm/other"), "control");
    assert.equal(canvasKvKeyClass("cm"), "app");
    assert.equal(canvasKvKeyClass("cmx/t/1"), "app");
    assert.equal(canvasKvKeyClass("app/cm/t/1"), "app");
    assert.equal(CANVAS_COMMENT_THREAD_MAX_KEYS, 500);
    assert.equal(CANVAS_COMMENT_THREAD_MAX_BYTES, 2 * 1024 * 1024);
    assert.equal(CANVAS_COMMENT_THREAD_VALUE_MAX_BYTES, 32 * 1024);
    assert.equal(CANVAS_COMMENT_CONTROL_VALUE_MAX_BYTES, 16 * 1024);
});

test("generic write refuses every cm/ key for every principal, before the store is touched", async () => {
    const store = fakeStore({ policy: "readers", manifest: { write: "viewers", shared: ["*"] } });
    for (const principal of [ALICE, BOB, ADA, AGENT, { ...LINK, writeEnabled: true }]) {
        const out = await writeCanvasKv(store, "s1", 1, principal, [
            put("cm/t/abc", { text: "x" }), put("cm/mode", { on: true }), { op: "delete", key: "cm/b/1" }, put("cm/t/new", 1, { ifMatch: 0 }),
        ]);
        for (const r of out.results) {
            assert.equal(r.ok, false, `${principal.kind}:${r.key}`);
            assert.equal(r.code, "FORBIDDEN");
            assert.equal(r.error, "cm/* is reserved for canvas comments");
        }
    }
    assert.equal(store.writes.length, 0, "no refused op reached the store");
    assert.deepEqual(store.gets.filter((k) => k.startsWith("cm/")), [], "no reserved row was read either");
    const refused = decideCanvasKvWrite(agent, put("cm/t/x", 1), null);
    assert.deepEqual(refused, { ok: false, code: "FORBIDDEN", error: "cm/* is reserved for canvas comments" });
    const ok = await writeCanvasKv(store, "s1", 1, ALICE, [put("cmx/1", 1), put("app/cm/t/1", 1)]);
    assert.ok(ok.results.every((r) => r.ok), "only the cm/ prefix is reserved");
});

test("user and link reads hide cm/ in the store query: paging never names a cm/ key, get reports not found", async () => {
    for (const principal of [ALICE, BOB, ADA, LINK]) {
        const store = fakeStore({ rows: commentRows() });
        const seen = [];
        let after = null;
        for (let i = 0; i < 20; i++) {
            const page = await readCanvasKv(store, "s1", 1, principal, { limit: 1, ...(after ? { after } : {}) });
            seen.push(...page.entries.map((e) => e.key));
            if (page.nextAfter) assert.ok(!page.nextAfter.startsWith("cm/"), `${principal.kind}: cursor ${page.nextAfter}`);
            if (!page.nextAfter) break;
            after = page.nextAfter;
        }
        assert.deepEqual(seen, ["a/1", "b/1", "d/1", "z/1"], principal.kind);
        assert.ok(store.lists.every((l) => l.exclude === "cm/"), "the exclusion is in the store query, before the limit");
        const full = await readCanvasKv(store, "s1", 1, principal, { prefix: "cm/" });
        assert.deepEqual(full.entries, [], "an explicit cm/ prefix finds nothing");
        const getsBefore = store.gets.length;
        for (const key of ["cm/t/aaa", "cm/mode", "cm/b/x"]) {
            const one = await readCanvasKv(store, "s1", 1, principal, { key });
            assert.deepEqual(one.entries, [], `${principal.kind}: ${key} is not found`);
        }
        assert.equal(store.gets.length, getsBefore, "a hidden key is never read");
    }
});

test("the agent reads cm/ rows raw, with the envelope marker; a caller may ask to hide them", async () => {
    const store = fakeStore({ rows: commentRows() });
    const all = await readCanvasKv(store, "s1", 1, AGENT, {});
    assert.deepEqual(all.entries.map((e) => e.key), ["a/1", "b/1", "cm/b/x", "cm/mode", "cm/t/aaa", "cm/t/bbb", "d/1", "z/1"]);
    assert.equal(store.lists[0].exclude, null);
    const thread = await readCanvasKv(store, "s1", 1, AGENT, { key: "cm/t/aaa" });
    assert.equal(thread.entries[0].src, "cm");
    assert.equal(thread.entries[0].v, "cm/t/aaa");
    const app = await readCanvasKv(store, "s1", 1, AGENT, { key: "a/1" });
    assert.equal("src" in app.entries[0], false, "an app row has no marker");
    const hidden = await readCanvasKv(store, "s1", 1, AGENT, { limit: 3 }, { hideComments: true });
    assert.deepEqual(hidden.entries.map((e) => e.key), ["a/1", "b/1", "d/1"]);
    assert.equal(hidden.nextAfter, "d/1");
    assert.deepEqual((await readCanvasKv(store, "s1", 1, AGENT, { key: "cm/mode" }, { hideComments: true })).entries, []);
});

test("writeCanvasCommentRow stamps {v, by, at, src: \"cm\"} and passes the class limits", async () => {
    const store = fakeStore();
    const by = { kind: "user", id: "test/alice", label: "Alice" };
    let r = await writeCanvasCommentRow(store, "s1", 1, "cm/t/abc", { text: "hi" }, 0, by);
    assert.deepEqual(r, { key: "cm/t/abc", ok: true, rev: 1 });
    const w = store.writes[0];
    assert.deepEqual(w.value.v, { text: "hi" });
    assert.deepEqual(w.value.by, by);
    assert.equal(w.value.src, "cm");
    assert.match(w.value.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(w.ifMatch, 0);
    assert.deepEqual(w.limits, { maxKeys: 500, maxBytes: 2 * 1024 * 1024, maxValueBytes: 32 * 1024 });
    r = await writeCanvasCommentRow(store, "s1", 1, "cm/mode", { on: true, setRev: 2 }, null);
    assert.equal(r.ok, true);
    assert.equal(store.writes[1].limits.maxValueBytes, 16 * 1024);
    assert.equal(store.writes[1].value.src, "cm");
    assert.equal(store.writes[1].value.by.kind, "user", "a default writer when none is given");
    r = await writeCanvasCommentRow(store, "s1", 1, "cm/t/abc", null, 1);
    assert.deepEqual(r, { key: "cm/t/abc", ok: true, rev: 2 });
    assert.equal(store.writes[2].value, null, "null is a delete");
    const entry = (await readCanvasKv(store, "s1", 1, AGENT, { key: "cm/mode" })).entries[0];
    assert.equal(entry.src, "cm");
});

test("writeCanvasCommentRow refuses non-cm/ keys, bad keys, bad ifMatch and bad slots", async () => {
    const store = fakeStore();
    for (const key of ["app/x", "cm", "cmx/t/1", "cm/t/a b", "cm/t/../x"]) {
        const r = await writeCanvasCommentRow(store, "s1", 1, key, {}, null);
        assert.equal(r.ok, false, key);
        assert.equal(r.code, "INVALID_KEY", key);
    }
    for (const ifMatch of [-1, 2.5, "abc"]) {
        const r = await writeCanvasCommentRow(store, "s1", 1, "cm/t/a", {}, ifMatch);
        assert.equal(r.code, "INVALID_REQUEST", String(ifMatch));
    }
    await assert.rejects(writeCanvasCommentRow(store, "s1", 11, "cm/t/a", {}, null), (e) => e.code === "INVALID_REQUEST");
    assert.equal(store.writes.length, 0);
});

test("store statuses map to results whose messages name the limits of the key's class", async () => {
    const statuses = () => [
        { status: "conflict", rev: 3, sizeBytes: null },
        { status: "too_large", rev: 0, sizeBytes: 40000 },
        { status: "quota_keys", rev: 0, sizeBytes: 5 },
        { status: "quota_bytes", rev: 0, sizeBytes: 5 },
        { status: "not_found", rev: 0, sizeBytes: null },
    ];
    const thread = fakeStore({ statuses: statuses() });
    const t = [];
    for (const value of [1, 1, 1, 1, null]) t.push(await writeCanvasCommentRow(thread, "s1", 1, "cm/t/a", value, null));
    assert.deepEqual(t.map((r) => [r.ok, r.code ?? null]), [[false, "CONFLICT"], [false, "TOO_LARGE"], [false, "QUOTA"], [false, "QUOTA"], [true, null]]);
    assert.equal(t[0].rev, 3);
    assert.match(t[1].error, /40000 bytes; the cap is 32768/);
    assert.match(t[2].error, /500 comment threads/);
    assert.match(t[3].error, /2097152-byte/);
    assert.match(t[3].error, /comment/);
    const control = fakeStore({ statuses: [{ status: "too_large", rev: 0, sizeBytes: 20000 }] });
    const c = await writeCanvasCommentRow(control, "s1", 1, "cm/b/1", 1, null);
    assert.match(c.error, /20000 bytes; the cap is 16384/);
    const app = fakeStore({ statuses: statuses() });
    const out = await writeCanvasKv(app, "s1", 1, ALICE, [put("app/a", 1), put("app/b", 1), put("app/c", 1), put("app/d", 1)]);
    assert.match(out.results[1].error, /the cap is 16384/);
    assert.match(out.results[2].error, /1000 keys/);
    assert.match(out.results[3].error, /2097152-byte/);
});

// ─── Manifest ──────────────────────────────────────────────────

test("the manifest's kv block is normalized and rides the extraction", () => {
    const html = `<!doctype html><!-- CANVAS-APP-MANIFEST {"name":"board","kv":{"write":"viewers","shared":["app/task/*", 42, ""],"junk":1}} --><html></html>`;
    const { manifest } = extractCanvasAppManifest(html);
    assert.deepEqual(manifest.kv, { write: "viewers", shared: ["app/task/*"] });
    assert.deepEqual(normalizeCanvasKvManifest({ write: "nope" }), { write: "owner", shared: [] });
    assert.equal(normalizeCanvasKvManifest("x"), null);
    assert.equal(extractCanvasAppManifest(`<!doctype html><!-- CANVAS-APP-MANIFEST {"name":"plain"} --><html></html>`).manifest.kv, undefined);
});
