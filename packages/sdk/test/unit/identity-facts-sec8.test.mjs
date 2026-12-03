/**
 * IDS-SEC-08 — identity facts on privileged paths (failing-first, DB-free).
 *
 * The crawl queue and its backlog count have no trusted owner, so they never
 * carry an identity session's facts; privileged pattern deletes reach the
 * store with the CMS schema so its row-level guard can skip identity facts;
 * facts migration 0014 holds the store-side rules (crawler read, backlog
 * stats, delete guard, hard-delete cascade, orphans fail closed).
 *
 * Run: node --test test/unit/identity-facts-sec8.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createGraphTools } from "../../dist/graph-tools.js";
import { PgFactStore } from "../../dist/facts-store.js";
import { FACTS_MIGRATIONS } from "../../dist/facts-migrations.js";

const ROWS = {
    "ida-root": { root: "ida-root", mode: "user", provider: "dev", subject: "alice" },
    "idb-root": { root: "idb-root", mode: "user", provider: "dev", subject: "bob" },
    "m-root": { root: "m-root", mode: "managed", provider: null, subject: null },
};
const identityOf = (id) => {
    const r = ROWS[id];
    return r ? { mode: r.mode, provider: r.provider, subject: r.subject, rootSessionId: r.root } : null;
};
const catalog = {
    async getSessionIdentity(id) { return identityOf(id); },
    async getSessionIdentities(ids) { return new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])); },
};

// What a store without the 0014 filter would hand the crawler.
const QUEUE = [
    { key: "notes/a", scopeKey: "session:m-root:notes/a", sessionId: "m-root", shared: false, etag: 1 },
    { key: "notes/alice", scopeKey: "session:ida-root:notes/alice", sessionId: "ida-root", shared: false, etag: 1 },
    { key: "notes/bob", scopeKey: "session:idb-root:notes/bob", sessionId: null, shared: false, etag: 1 },
    { key: "notes/shared", scopeKey: "shared:notes/shared", sessionId: null, shared: true, etag: 1 },
    { key: "notes/alice-shared", scopeKey: "shared:notes/alice-shared", sessionId: "ida-root", shared: true, etag: 1 },
];
const IDENTITY_KEYS = ["notes/alice", "notes/bob", "notes/alice-shared"];

function fakeGraphStore(extra = {}) {
    return {
        initialize: async () => {}, close: async () => {},
        searchGraphNodes: async () => [], searchGraphEdges: async () => [],
        graphNeighbourhood: async () => ({ nodes: [], edges: [] }),
        upsertGraphNode: async () => ({}), upsertGraphEdge: async () => ({}),
        mergeGraphNodes: async () => {}, deleteGraphNode: async () => true, deleteGraphEdge: async () => true,
        removeGraphEvidence: async (scopeKey) => ({ scopeKey, nodeEvidenceRemoved: 0, edgeEvidenceRemoved: 0, nodesDeleted: 0, edgesDeleted: 0 }),
        ...extra,
    };
}
const fakeFactStore = () => ({
    async readUncrawledFacts() { return { count: QUEUE.length, facts: QUEUE.map((f) => ({ ...f })) }; },
    async setFactsCrawled() { return { affected: 0, skipped: 0 }; },
});
const tool = (tools, name) => {
    const t = tools.find((x) => x.name === name);
    assert.ok(t, `tool ${name} registered`);
    return t;
};

test("SEC8-U01 crawler read (facts_read_uncrawled) never returns identity facts", async () => {
    for (const role of [{ agentIdentity: "app-crawler", isCrawler: true }, { agentIdentity: "facts-manager" }]) {
        const tools = createGraphTools({ graphStore: fakeGraphStore(), factStore: fakeFactStore(), catalog, ...role });
        const res = await tool(tools, "facts_read_uncrawled").handler({ limit: 50 }, { sessionId: "m-root" });
        const keys = (res?.facts ?? []).map((f) => f.key).sort();
        assert.deepEqual(keys, ["notes/a", "notes/shared"], `${role.agentIdentity}: ${keys}`);
        assert.equal(res.count, 2);
    }
});

test("SEC8-U02 graph_stats backlog never counts identity facts (provider count ignored)", async () => {
    // Provider aggregate counts every pending row, identity facts included.
    const withProvider = createGraphTools({
        graphStore: fakeGraphStore({ graphStats: async () => ({ nodeCount: 3, edgeCount: 1, uncrawledFacts: QUEUE.length }) }),
        factStore: fakeFactStore(), catalog, agentIdentity: "facts-manager",
    });
    const a = await tool(withProvider, "graph_stats").handler({}, { sessionId: "m-root" });
    assert.equal(a.nodeCount, 3);
    assert.equal(a.uncrawledFacts, 2, JSON.stringify(a));

    const fallback = createGraphTools({ graphStore: fakeGraphStore(), factStore: fakeFactStore(), catalog, agentIdentity: "agent-tuner" });
    const b = await tool(fallback, "graph_stats").handler({}, { sessionId: "m-root" });
    assert.equal(b.uncrawledFacts, 2, JSON.stringify(b));
});

test("SEC8-U03 a failed identity lookup fails the crawler read closed", async () => {
    const broken = { async getSessionIdentities() { throw new Error("cms down"); } };
    const tools = createGraphTools({ graphStore: fakeGraphStore(), factStore: fakeFactStore(), catalog: broken, agentIdentity: "app-crawler", isCrawler: true });
    await assert.rejects(() => tool(tools, "facts_read_uncrawled").handler({ limit: 50 }, { sessionId: "m-root" }), /cms down/);
    const fm = createGraphTools({ graphStore: fakeGraphStore(), factStore: fakeFactStore(), catalog: broken, agentIdentity: "facts-manager" });
    await assert.rejects(() => tool(fm, "graph_stats").handler({}, { sessionId: "m-root" }), /cms down/);
});

test("SEC8-U04 scope:'all' / shared pattern deletes and exact deletes hand the CMS schema to the guarded proc", async () => {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", "fx_sec8", { cmsSchema: "cms_sec8" });
    await store.pool.end().catch(() => {});
    const calls = [];
    store.pool = { async query(sql, params) { calls.push({ sql, params }); return { rows: [{ deleted_count: 0 }] }; }, async end() {} };

    await store.deleteFact({ key: "notes/*", pattern: true, scope: "all", unrestricted: true, sessionId: "m-root" });
    await store.deleteFact({ key: "notes/*", pattern: true, scope: "shared", sessionId: "m-root" });
    await store.deleteFact({ key: "notes/shared", shared: true, sessionId: "m-root" });
    assert.equal(calls.length, 3);
    for (const { sql, params } of calls) {
        // WO-SEC-17 (facts 0023): through the gated routine; the pin and flag ride as $7 and $8.
        assert.match(sql, /facts_gated_delete_fact\(\$1, \$2, \$3, \$4, \$5, \$6, \$7::jsonb, \$8\)/, sql);
        assert.equal(params[5], "cms_sec8", JSON.stringify(params));
    }
});

test("SEC8-U05 facts migration 0014 carries the store-side rules", () => {
    const list = FACTS_MIGRATIONS("fx_sec8");
    const i13 = list.findIndex((m) => m.version === "0013");
    const next = list[i13 + 1];
    assert.ok(i13 >= 0 && next, "a facts migration follows 0013");
    assert.equal(next.version, "0014");
    const sql = next.sql;
    // Crawler queue + backlog stats exclude identity facts.
    assert.match(sql, /FUNCTION "fx_sec8"\.facts_read_uncrawled[\s\S]*?identity_protected = FALSE[\s\S]*?\$\$;/);
    assert.match(sql, /FUNCTION "fx_sec8"\.facts_tombstone_stats[\s\S]*?WHERE identity_protected = FALSE/);
    // Row-level guard on privileged deletes.
    assert.match(sql, /FUNCTION "fx_sec8"\.facts_delete_fact\([\s\S]*?p_cms_schema[\s\S]*?facts_is_identity_session\(f\.session_id, p_cms_schema\)/);
    // Hard delete: cascade trigger + orphan fails closed on read.
    assert.match(sql, /AFTER DELETE ON %s FOR EACH ROW WHEN \(OLD\.identity_mode = %L\)/);
    assert.match(sql, /DELETE FROM "fx_sec8"\.facts WHERE session_id = OLD\.session_id/);
    assert.match(sql, /f\.identity_protected = FALSE OR EXISTS \(SELECT 1 FROM %s s WHERE s\.session_id = f\.session_id AND s\.identity_mode = %L\)/);
    // No edits to applied migrations: 0013 is still the previous last entry.
    assert.equal(list[i13].name, "identity_session_facts");
    assert.ok(!IDENTITY_KEYS.some((k) => sql.includes(k)));
});
