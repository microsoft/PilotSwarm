// The facts accessor a worker-registered tool receives as `invocation.facts`.
//
// WHY THESE EXIST: the proposal (docs/proposals/tool-context-facts-accessor.md)
// had three defects in its first draft, and each is pinned here:
//   1. reads must be EXACT — a LIKE pattern would let `a_b` match `aXb`
//   2. every call is bound to exactly one of three scopes; a tool can never
//      name an arbitrary session
//   3. delete exists, so a dead binding can be dropped and re-bound
// The conditional store (readEntry + storeIf) adds a fourth: a missing or bad
// etag, or a store without storeFactIf, must never become an unconditional write.
import test from "node:test";
import assert from "node:assert/strict";
import { createToolFactsAccessor, TOOL_PRIVATE_FACT_PREFIX } from "../../dist/tool-facts-accessor.js";
import { PgFactStore, supportsConditionalStore } from "../../dist/facts-store.js";

/** A FactStore fake that records calls and serves a tiny in-memory map by scope key. */
function fakeStore() {
    const rows = new Map();
    const calls = { read: [], store: [], delete: [] };
    const scopeKey = (key, shared, sessionId) => (shared ? `shared:${key}` : `session:${sessionId}:${key}`);
    return {
        rows, calls,
        async readFacts(query, access) {
            calls.read.push({ query, access });
            const facts = (query.scopeKeys || []).map((k) => rows.get(k)).filter(Boolean);
            return { count: facts.length, facts };
        },
        async storeFact(input) {
            calls.store.push(input);
            const sk = scopeKey(input.key, input.shared === true, input.sessionId);
            rows.set(sk, { key: input.key, value: input.value, shared: input.shared === true, sessionId: input.sessionId, agentId: input.agentId ?? null });
            return { key: input.key, shared: input.shared === true, stored: true };
        },
        async deleteFact(input) {
            calls.delete.push(input);
            const sk = scopeKey(input.key, input.shared === true, input.sessionId);
            const had = rows.delete(sk);
            return { key: input.key, shared: input.shared === true, deleted: had };
        },
    };
}

const accessorFor = (store, extra = {}) => createToolFactsAccessor({
    factStore: store, durableSessionId: "child-1", rootSessionId: "root-1", agentId: "proxy-tool", ...extra,
});

test("reads are exact: a key with an underscore does not match its LIKE-wildcard cousin", async () => {
    const store = fakeStore();
    const facts = accessorFor(store);
    await facts.store("tools/svc/a_b", { real: true });
    await facts.store("tools/svc/aXb", { decoy: true });
    assert.deepEqual(await facts.read("tools/svc/a_b"), { real: true });
    const [call] = store.calls.read;
    assert.deepEqual(call.query.scopeKeys, ["session:child-1:tools/svc/a_b"], "read by scope key, never keyPattern");
    assert.equal(call.query.keyPattern, undefined);
    assert.equal(call.query.limit, 1);
    assert.equal(call.access.readerSessionId, "child-1");
});

test("an absent key reads as null", async () => {
    const facts = accessorFor(fakeStore());
    assert.equal(await facts.read("tools/svc/missing"), null);
});

test("the three scopes bind to exactly session, root, or shared, and nothing else", async () => {
    const store = fakeStore();
    const facts = accessorFor(store);
    assert.equal(facts.durableSessionId, "child-1");
    assert.equal(facts.rootSessionId, "root-1");
    await facts.store("k", 1);
    await facts.store("k", 2, { scope: "root" });
    await facts.store("k", 3, { scope: "shared" });
    assert.deepEqual([...store.rows.keys()].sort(), ["session:child-1:k", "session:root-1:k", "shared:k"]);
    assert.equal(await facts.read("k"), 1);
    assert.equal(await facts.read("k", { scope: "root" }), 2);
    assert.equal(await facts.read("k", { scope: "shared" }), 3);
    // A sibling in the same tree sees the root and shared rows, not the session one.
    const sibling = createToolFactsAccessor({ factStore: store, durableSessionId: "child-2", rootSessionId: "root-1" });
    assert.equal(await sibling.read("k"), null);
    assert.equal(await sibling.read("k", { scope: "root" }), 2);
    assert.equal(await sibling.read("k", { scope: "shared" }), 3);
    await assert.rejects(() => facts.read("k", { scope: "other-session" }), /unknown scope/);
    // Shared rows are real shared facts; session rows are session-bound with provenance.
    const shared = store.calls.store.find((c) => c.shared === true);
    assert.equal(shared.agentId, "proxy-tool");
    const session = store.calls.store.find((c) => c.shared !== true && c.sessionId === "child-1");
    assert.equal(session.agentId, "proxy-tool");
});

test("delete removes the exact key in its scope and reports whether a row went", async () => {
    const store = fakeStore();
    const facts = accessorFor(store);
    await facts.store("tools/svc/binding", { id: 1 });
    await facts.store("tools/svc/binding", { id: 2 }, { scope: "shared" });
    assert.equal(await facts.delete("tools/svc/binding"), true);
    assert.equal(await facts.delete("tools/svc/binding"), false, "already gone");
    assert.equal(await facts.read("tools/svc/binding"), null);
    assert.deepEqual(await facts.read("tools/svc/binding", { scope: "shared" }), { id: 2 }, "the shared row is untouched");
    assert.equal(store.calls.delete[0].pattern, false, "never a pattern delete");
});

test("a top-level session is its own root; a blank key is refused", async () => {
    const store = fakeStore();
    const top = createToolFactsAccessor({ factStore: store, durableSessionId: "top" });
    assert.equal(top.rootSessionId, "top");
    await assert.rejects(() => top.read("   "), /non-empty/);
    assert.equal(TOOL_PRIVATE_FACT_PREFIX, "tools/");
});

// ── Conditional store: readEntry + storeIf ──────────────────────────────────
//
// The fake keeps the store's etag rules (insert = 1, every landed write + 1, a
// tombstone counts as no row and a revive continues its etag) so the accessor's
// contract can be pinned without a database; facts-conditional-store.test.js
// runs the same cases against PostgreSQL.

/** A FactStore fake with etags, tombstones and the optional storeFactIf. */
function casStore() {
    const rows = new Map(); // scopeKey → { key, value, etag, deleted, shared, sessionId, agentId }
    const calls = { read: [], store: [], storeIf: [] };
    const scopeKey = (key, shared, sessionId) => (shared ? `shared:${key}` : `session:${sessionId}:${key}`);
    return {
        rows, calls,
        async readFacts(query, access) {
            calls.read.push({ query, access });
            const facts = (query.scopeKeys || []).map((k) => rows.get(k)).filter((r) => r && !r.deleted)
                .map((r) => ({ ...r }));
            return { count: facts.length, facts };
        },
        async storeFact(input) {
            calls.store.push(input);
            const sk = scopeKey(input.key, input.shared === true, input.sessionId);
            const prior = rows.get(sk);
            rows.set(sk, { key: input.key, value: input.value, shared: input.shared === true, sessionId: input.sessionId,
                agentId: input.agentId ?? null, deleted: false, etag: prior ? prior.etag + 1 : 1 });
            return { key: input.key, shared: input.shared === true, stored: true };
        },
        async storeFactIf(input) {
            calls.storeIf.push(input);
            const shared = input.shared === true;
            const sk = scopeKey(input.key, shared, input.sessionId);
            const row = rows.get(sk);
            const live = row && !row.deleted ? row : null;
            const lands = input.ifMatch === null ? !live : Boolean(live) && live.etag === input.ifMatch;
            if (!lands) return { key: input.key, shared, stored: false, etag: live ? live.etag : null };
            const etag = row ? row.etag + 1 : 1;
            rows.set(sk, { key: input.key, value: input.value, shared, sessionId: input.sessionId,
                agentId: input.agentId ?? null, deleted: false, etag });
            return { key: input.key, shared, stored: true, etag };
        },
        async deleteFact(input) {
            const sk = scopeKey(input.key, input.shared === true, input.sessionId);
            const row = rows.get(sk);
            if (!row || row.deleted) return { key: input.key, shared: input.shared === true, deleted: false };
            rows.set(sk, { ...row, deleted: true, etag: row.etag + 1 });
            return { key: input.key, shared: input.shared === true, deleted: true };
        },
    };
}

test("readEntry is an exact scope-key read that returns the value with its etag, or null", async () => {
    const store = casStore();
    const facts = accessorFor(store);
    assert.equal(await facts.readEntry("tools/doc"), null, "absent key");
    await facts.store("tools/doc", { v: 1 });
    assert.deepEqual(await facts.readEntry("tools/doc"), { value: { v: 1 }, etag: 1 });
    const call = store.calls.read.at(-1);
    assert.deepEqual(call.query.scopeKeys, ["session:child-1:tools/doc"], "read by scope key, never keyPattern");
    assert.equal(call.query.keyPattern, undefined);
    assert.equal(call.access.readerSessionId, "child-1");
    assert.equal(await facts.read("tools/doc").then((v) => v.v), 1, "read is unchanged");
});

test("storeIf: of two writers that read one etag, only the first write lands", async () => {
    const store = casStore();
    const a = accessorFor(store);
    const b = accessorFor(store);
    await a.store("tools/doc", { rev: 1 });
    const readA = await a.readEntry("tools/doc");
    const readB = await b.readEntry("tools/doc");
    assert.equal(readA.etag, readB.etag);
    const first = await a.storeIf("tools/doc", { rev: 2, by: "a" }, readA.etag);
    assert.equal(first.stored, true);
    assert.ok(first.etag > readA.etag, "a landed write moves the etag");
    const second = await b.storeIf("tools/doc", { rev: 2, by: "b" }, readB.etag);
    assert.deepEqual(second, { stored: false, etag: first.etag }, "the loser learns the current etag");
    assert.deepEqual(await a.read("tools/doc"), { rev: 2, by: "a" }, "the loser wrote nothing");
    const chained = await a.storeIf("tools/doc", { rev: 3 }, first.etag);
    assert.equal(chained.stored, true, "the etag a write returns is the one to pass next");
});

test("storeIf: of two writers that read no row, only the first creates it", async () => {
    const store = casStore();
    const a = accessorFor(store);
    const b = accessorFor(store);
    assert.equal(await a.readEntry("tools/doc"), null);
    assert.equal(await b.readEntry("tools/doc"), null);
    assert.deepEqual(await a.storeIf("tools/doc", { by: "a" }, null), { stored: true, etag: 1 });
    assert.deepEqual(await b.storeIf("tools/doc", { by: "b" }, null), { stored: false, etag: 1 });
    assert.deepEqual(await a.read("tools/doc"), { by: "a" });
    assert.deepEqual(await a.storeIf("tools/missing", 1, 7), { stored: false, etag: null }, "an etag for a key with no row");
});

test("storeIf refuses an ifMatch that is not null or a non-negative integer, or an undefined value, before any write", async () => {
    const store = casStore();
    const facts = accessorFor(store);
    for (const bad of [undefined, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", 1n, {}, true]) {
        await assert.rejects(() => facts.storeIf("tools/doc", 1, bad), TypeError, `ifMatch ${String(bad)}`);
    }
    await assert.rejects(() => facts.storeIf("tools/doc", undefined, null), TypeError, "an undefined value");
    assert.equal(store.calls.storeIf.length, 0, "nothing reached the store");
    assert.equal(store.calls.store.length, 0, "and nothing was written unconditionally");
    // 0 is a valid etag: a row last written before etags existed.
    assert.deepEqual(await facts.storeIf("tools/doc", 1, 0), { stored: false, etag: null });
    assert.equal(store.calls.storeIf[0].ifMatch, 0);
});

test("storeIf on a store without storeFactIf refuses with FACTS_CONDITIONAL_UNSUPPORTED and writes nothing", async () => {
    const store = fakeStore(); // no storeFactIf
    const facts = accessorFor(store);
    await assert.rejects(() => facts.storeIf("tools/doc", 1, null), (error) => {
        assert.equal(error.code, "FACTS_CONDITIONAL_UNSUPPORTED");
        assert.equal(error.name, "FactsConditionalUnsupportedError");
        return true;
    });
    assert.equal(store.calls.store.length, 0, "no fallback to an unconditional store");
    assert.equal(supportsConditionalStore(store), false);
    assert.equal(supportsConditionalStore(casStore()), true);
});

test("storeIf binds the same three scopes as store, with the tool's provenance", async () => {
    const store = casStore();
    const facts = accessorFor(store);
    await facts.storeIf("k", 1, null);
    await facts.storeIf("k", 2, null, { scope: "root" });
    await facts.storeIf("k", 3, null, { scope: "shared" });
    assert.deepEqual([...store.rows.keys()].sort(), ["session:child-1:k", "session:root-1:k", "shared:k"]);
    for (const call of store.calls.storeIf) assert.equal(call.agentId, "proxy-tool");
    assert.deepEqual(store.calls.storeIf.map((c) => [c.shared === true, c.sessionId]),
        [[false, "child-1"], [false, "root-1"], [true, "child-1"]]);
    // A sibling in the same tree competes on the root and shared rows, never on the session one.
    const sibling = createToolFactsAccessor({ factStore: store, durableSessionId: "child-2", rootSessionId: "root-1" });
    assert.deepEqual(await sibling.storeIf("k", 4, null, { scope: "root" }), { stored: false, etag: 1 });
    assert.deepEqual(await sibling.storeIf("k", 5, null), { stored: true, etag: 1 }, "its own session row is separate");
    await assert.rejects(() => facts.storeIf("k", 6, 1, { scope: "other-session" }), /unknown scope/);
    await assert.rejects(() => facts.storeIf("  ", 6, null), /non-empty/);
});

test("a tombstone counts as no row, and reviving it continues its etag", async () => {
    const store = casStore();
    const facts = accessorFor(store);
    const created = await facts.storeIf("tools/doc", { v: 1 }, null);
    assert.equal(await facts.delete("tools/doc"), true);
    assert.equal(await facts.readEntry("tools/doc"), null, "a tombstone reads as no row");
    assert.deepEqual(await facts.storeIf("tools/doc", { v: 2 }, created.etag), { stored: false, etag: null },
        "the etag read before the delete no longer matches");
    const revived = await facts.storeIf("tools/doc", { v: 3 }, null);
    assert.equal(revived.stored, true);
    assert.ok(revived.etag > created.etag + 1, "the revive continues past the tombstone's etag");
});

test("a store that lands a write without an etag is an error, never a false stored:false", async () => {
    const store = casStore();
    store.storeFactIf = async (input) => ({ key: input.key, shared: false, stored: true, etag: null });
    const facts = accessorFor(store);
    await assert.rejects(() => facts.storeIf("tools/doc", 1, null), /returned no etag/);
});

test("PgFactStore.storeFactIf refuses a bad ifMatch or an undefined value before it touches the database", async () => {
    // Port 9 (discard) on loopback: the pool never connects, because every call below is refused first.
    const store = await PgFactStore.create("postgresql://nobody:nothing@127.0.0.1:9/none");
    try {
        assert.equal(supportsConditionalStore(store), true);
        for (const ifMatch of [undefined, -1, 2.5, "3"]) {
            await assert.rejects(() => store.storeFactIf({ key: "k", value: 1, shared: true, ifMatch }), TypeError);
        }
        await assert.rejects(() => store.storeFactIf({ key: "k", value: undefined, shared: true, ifMatch: null }), TypeError);
    } finally {
        await store.close();
    }
});
