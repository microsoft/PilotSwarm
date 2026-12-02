/**
 * IDS-SEC-07 — agent fact tools in an identity tree are tree-only (failing-first).
 *
 * An identity session reads and changes only its own tree's session facts:
 * no global shared facts (read scope "shared" is refused, shared rows and
 * session-less rows are dropped), no shared deletes, and no search tools
 * (their providers rank outside facts_read_facts' identity rule).
 *
 * Run: node --test test/unit/identity-facts-sec7.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFactTools } from "../../dist/facts-tools.js";

// alice's identity tree (ida-root > ida-child), bob's identity root, managed sessions.
const ROWS = {
    "ida-root": { parent: null, root: "ida-root", mode: "user", provider: "dev", subject: "alice" },
    "ida-child": { parent: "ida-root", root: "ida-root", mode: "user", provider: "dev", subject: "alice" },
    "idb-root": { parent: null, root: "idb-root", mode: "user", provider: "dev", subject: "bob" },
    "m-root": { parent: null, root: "m-root", mode: "managed", provider: null, subject: null },
    "m-other": { parent: null, root: "m-other", mode: "managed", provider: null, subject: null },
};
const identityOf = (id) => {
    const r = ROWS[id];
    return r ? { mode: r.mode, provider: r.provider, subject: r.subject, rootSessionId: r.root } : null;
};
function fakeCatalog() {
    return {
        async getSessionIdentity(id) { return identityOf(id); },
        async getSessionIdentities(ids) { return new Map(ids.filter((id) => ROWS[id]).map((id) => [id, identityOf(id)])); },
    };
}

const FACTS = [
    { key: "k1", scopeKey: "session:ida-root:k1", sessionId: "ida-root", shared: false, value: 1 },
    { key: "k1c", scopeKey: "session:ida-child:k1c", sessionId: "ida-child", shared: false, value: 11 },
    { key: "k2", scopeKey: "session:m-other:k2", sessionId: "m-other", shared: false, value: 2 },
    { key: "k3", scopeKey: "shared:k3", sessionId: null, shared: true, value: 3 },
    { key: "k4", scopeKey: "session:idb-root:k4", sessionId: "idb-root", shared: false, value: 4 },
    { key: "k5", scopeKey: "shared:k5", sessionId: "m-root", shared: true, value: 5 },
    { key: "k6", scopeKey: "shared:k6", sessionId: "ida-root", shared: true, value: 6 },
    { key: "k7", scopeKey: "session:gone:k7", sessionId: "gone", shared: false, value: 7 },
];

function world(agentIdentity = "t") {
    const calls = [];
    const store = {
        capabilities: { search: true, embedder: false },
        async readFacts(q, access) { calls.push(["readFacts", q, access]); return { count: FACTS.length, facts: FACTS.map((f) => ({ ...f })) }; },
        async storeFact(input) { calls.push(["storeFact", input]); const i = Array.isArray(input) ? input : [input]; return { stored: i.length, facts: i.map((x) => ({ key: x.key, shared: x.shared === true, stored: true })) }; },
        async deleteFact(input) { calls.push(["deleteFact", input]); return input.pattern ? { keyPattern: input.key, scope: input.scope, deleted: 1 } : { key: input.key, shared: input.shared === true, deleted: true }; },
        async searchFacts(...a) { calls.push(["searchFacts", ...a]); return { count: FACTS.length, mode: "lexical", facts: FACTS.map((f) => ({ ...f, score: 1 })) }; },
        async similarFacts(...a) { calls.push(["similarFacts", ...a]); return { count: FACTS.length, mode: "semantic", facts: FACTS.map((f) => ({ ...f, score: 1 })) }; },
        async configureEmbedder() {}, async startEmbedder() {}, async stopEmbedder() {}, async embedderStatus() { return { running: false }; },
    };
    const tools = Object.fromEntries(createFactTools({
        factStore: store, enhancedFactStore: store, catalog: fakeCatalog(), agentIdentity,
        getLineageSessionIds: async (id) => (ROWS[id]?.root === "ida-root" ? ["ida-root", "ida-child"] : [id]),
    }).map((t) => [t.name, t]));
    const called = (name) => calls.filter(([n]) => n === name);
    return { tools, called };
}

const keysOf = (res) => (res?.facts ?? []).map((f) => f.key).sort();
const assertDenied = (res, what) => assert.match(JSON.stringify(res ?? null), /IDENTITY_SESSION_DENIED/, `${what} must be refused: ${JSON.stringify(res)}`);

test("SEC7-U01 delete_fact of shared facts is refused for an identity caller; nothing is deleted", async () => {
    const { tools, called } = world("facts-manager");
    assertDenied(await tools.delete_fact.handler({ key: "k3", shared: true }, { sessionId: "ida-child" }), "exact shared delete");
    assertDenied(await tools.delete_fact.handler({ key: "notes/*", pattern: true, scope: "shared" }, { sessionId: "ida-child" }), "pattern scope shared");
    assertDenied(await tools.delete_fact.handler({ key: "notes/*", pattern: true, scope: "all" }, { sessionId: "ida-root" }), "pattern scope all");
    assertDenied(await tools.delete_fact.handler({ key: "notes/*", pattern: true, shared: true }, { sessionId: "ida-root" }), "pattern shared=true");
    assert.equal(called("deleteFact").length, 0, "no delete reached the store");

    // Own session facts stay deletable; managed sessions keep shared deletes.
    const own = await tools.delete_fact.handler({ key: "k1" }, { sessionId: "ida-root" });
    assert.equal(own?.error, undefined, JSON.stringify(own));
    const managed = await tools.delete_fact.handler({ key: "k3", shared: true }, { sessionId: "m-root" });
    assert.equal(managed?.error, undefined, JSON.stringify(managed));
    assert.equal(called("deleteFact").length, 2);
});

test("SEC7-U02 read_facts scope='shared' is refused for an identity caller", async () => {
    const { tools, called } = world();
    assertDenied(await tools.read_facts.handler({ scope: "shared" }, { sessionId: "ida-child" }), "read_facts shared");
    assert.equal(called("readFacts").length, 0, "no read reached the store");
    const managed = await tools.read_facts.handler({ scope: "shared" }, { sessionId: "m-root" });
    assert.ok(keysOf(managed).includes("k3"), "managed shared read unchanged");
});

test("SEC7-U03 identity caller reads tree-only: shared, session-less, unknown and foreign rows are dropped", async () => {
    const { tools } = world();
    for (const scope of [undefined, "accessible", "descendants", "session"]) {
        const seen = keysOf(await tools.read_facts.handler({ scope }, { sessionId: "ida-child" }));
        assert.deepEqual(seen, ["k1", "k1c"], `scope ${scope}: ${seen}`);
    }
    // A managed caller still sees shared facts and no identity facts.
    const managed = keysOf(await tools.read_facts.handler({}, { sessionId: "m-root" }));
    assert.ok(managed.includes("k3") && managed.includes("k5"), `managed: ${managed}`);
    for (const k of ["k1", "k1c", "k4", "k6"]) assert.ok(!managed.includes(k), `managed saw ${k}`);
});

test("SEC7-U04 facts_search / facts_similar / search_skills are refused for an identity caller", async () => {
    const { tools, called } = world();
    assertDenied(await tools.facts_search.handler({ query: "k", mode: "lexical" }, { sessionId: "ida-child" }), "facts_search");
    assertDenied(await tools.facts_similar.handler({ scopeKey: "session:ida-root:k1" }, { sessionId: "ida-root" }), "facts_similar");
    assertDenied(await tools.search_skills.handler({ query: "deploy" }, { sessionId: "ida-child" }), "search_skills");
    assert.equal(called("searchFacts").length + called("similarFacts").length, 0, "no search reached the store");

    const managed = await tools.facts_search.handler({ query: "k", mode: "lexical" }, { sessionId: "m-root" });
    assert.equal(managed?.error, undefined, JSON.stringify(managed));
    assert.equal(called("searchFacts").length, 1);
});

test("SEC7-U05 store_fact / bulk_store_facts shared writes stay refused for an identity caller", async () => {
    const { tools, called } = world();
    assertDenied(await tools.store_fact.handler({ key: "notes/x", value: 1, shared: true }, { sessionId: "ida-child" }), "store_fact shared");
    const bulk = await tools.bulk_store_facts.handler({ facts: [{ key: "notes/y", value: 1, shared: true }] }, { sessionId: "ida-root" });
    assert.equal(bulk.committed_count, 0);
    assert.equal(bulk.failed_sample?.[0]?.reason, "identity_session_shared");
    assert.equal(called("storeFact").length, 0);
});
