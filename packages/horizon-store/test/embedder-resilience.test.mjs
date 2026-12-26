// DB-less unit tests for the embedder: lexical fallback when the query cannot
// be embedded, the query-embed cooldown, the boot-time reconcile keyed on the
// workflow fingerprint, requeue argument validation (#408), and managed mode
// (ai.embed in the database: config vars, the alias check, in-SQL query
// embedding and its fallback).
//
// A fake pool stands in for HorizonDB and records every statement, so these
// tests pin the provider's decisions (which procs it calls, with what), not
// the SQL itself. The SQL is covered by the live integration suites.
// Run: npm test.

import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";

import { EmbeddingClient, EmbeddingEndpointError, HorizonDBFactStore } from "../dist/src/index.js";

const URL = "postgresql://u:p@localhost:5432/db";
const DIM = 1536;
const EMBED = { url: "https://embed.example/v1/embeddings", model: "text-embedding-3-small", dim: DIM };
const STORED_VARS = { url: EMBED.url, model: EMBED.model, dim: String(DIM) };
const MANAGED = { provider: "managed", alias: "default-embedding", model: "text-embedding-3-small", dim: DIM };
const MANAGED_VARS = { provider: "managed", alias: MANAGED.alias, model: MANAGED.model, dim: String(DIM) };
const CHECK_OK = { ok: true, managedEmbedAvailable: true, aliasRegistered: true, columnDim: DIM, relabelRows: 0, verified: null, errors: [] };

function factRow(key, extra = {}) {
    return {
        scope_key: `shared:${key}`, key, value: { key }, agent_id: null, session_id: null, shared: true,
        tags: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", deleted_at: null, etag: 1,
        ...extra,
    };
}

/** An in-memory stand-in for the statements the provider issues. */
function fakeDb(seed = {}) {
    const db = {
        vars: { ...(seed.vars ?? {}) },
        instances: [...(seed.instances ?? [])],
        fingerprint: seed.fingerprint ?? null,
        workflowVersion: seed.workflowVersion ?? "0016:cof",
        columnDim: seed.columnDim ?? DIM,
        stateVersion: seed.stateVersion ?? null,
        stateModel: null,
        state: seed.state ?? null,
        lexicalRows: seed.lexicalRows ?? [],
        semanticRows: seed.semanticRows ?? [],
        managedRows: seed.managedRows ?? [],
        check: seed.check ?? CHECK_OK,
        failOn: seed.failOn ?? {},
        calls: [],
        released: 0,
        seq: 0,
        generation: 0,
    };
    db.count = (fragment) => db.calls.filter((c) => c.sql.includes(fragment)).length;
    db.callsOf = (fragment) => db.calls.filter((c) => c.sql.includes(fragment));
    const query = async (sql, params = []) => {
        db.calls.push({ sql, params });
        for (const [fragment, error] of Object.entries(db.failOn)) {
            if (sql.includes(fragment)) throw error;
        }
        if (sql.includes("pg_advisory")) return { rows: [] };
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SET LOCAL")) return { rows: [] };
        if (sql.includes("embedder_supersede_loops")) return { rows: [{ embedder_supersede_loops: String(++db.generation) }] };
        if (sql.includes("df.getvar")) {
            // The reply is read before the gate, as a slow read would see it.
            const rows = params[1].map((suffix) => ({ suffix, value: db.vars[suffix] ?? null }));
            if (db.varsGate) await db.varsGate;
            return { rows };
        }
        if (sql.includes("df.setvar")) {
            db.vars[params[0].slice(params[0].lastIndexOf("_") + 1)] = params[1];
            return { rows: [] };
        }
        if (sql.includes("df.start")) {
            const id = `iid-${++db.seq}`;
            db.instances.push({ id, label: params[3], status: "running", created: db.seq });
            return { rows: [{ iid: id }] };
        }
        if (sql.includes("df.cancel")) {
            const inst = db.instances.find((i) => i.id === params[0]);
            if (inst) inst.status = "cancelled";
            return { rows: [] };
        }
        if (sql.includes("FROM df.instances")) {
            const live = sql.includes("status IN");
            const rows = db.instances
                .filter((i) => i.label === params[0] && (!live || i.status === "pending" || i.status === "running"))
                .sort((a, b) => b.created - a.created)
                .map((i) => ({ id: i.id, status: i.status }));
            return { rows: sql.includes("LIMIT 1") ? rows.slice(0, 1) : rows };
        }
        if (sql.includes("embedder_column_dim")) return { rows: [{ dim: db.columnDim }] };
        if (sql.includes("embedder_workflow_stale")) return { rows: [{ stale: db.stateVersion !== db.workflowVersion }] };
        if (sql.includes("embedder_workflow_version")) return { rows: [{ v: db.workflowVersion }] };
        if (sql.includes("embedder_state_fingerprint")) return { rows: [{ fp: db.fingerprint }] };
        if (sql.includes("embedder_state_reset")) {
            db.fingerprint = params[0];
            db.stateModel = params[1];
            db.stateVersion = db.workflowVersion;
            return { rows: [] };
        }
        if (sql.includes("embedder_state_read")) return { rows: [{ state: db.state }] };
        if (sql.includes("facts_requeue_embed_failures")) return { rows: [{ n: 4 }] };
        if (sql.includes("embedder_managed_check")) return { rows: [{ result: db.check }] };
        if (sql.includes("facts_search_lexical")) return { rows: db.lexicalRows };
        if (sql.includes("facts_search_semantic_text")) {
            if (db.gate) await db.gate;
            return { rows: db.managedRows };
        }
        if (sql.includes("facts_search_semantic")) return { rows: db.semanticRows };
        throw new Error(`fakeDb: unexpected statement: ${sql}`);
    };
    db.pool = {
        query,
        connect: async () => ({ query, release() { db.released += 1; } }),
        end: async () => {},
    };
    return db;
}

async function storeWith(db, config = {}) {
    const store = await HorizonDBFactStore.create({ connectionString: URL, ...config });
    const real = store.pool;
    store.pool = db.pool;
    await real.end();
    return store;
}

function labelsOf(store) {
    return { batch: `hz-embed-batch-cron:${store.schema}`, retry: `hz-embed-retry-cron:${store.schema}` };
}

let realFetch;
let fetchCalls;
function stubFetch(respond) {
    fetchCalls = 0;
    globalThis.fetch = async (...args) => {
        fetchCalls += 1;
        return respond(...args);
    };
}
const throttled = () => new Response("Requests to the embeddings API have exceeded token rate limit", { status: 429 });
const vectorOf = (dim) => new Response(JSON.stringify({ data: [{ embedding: Array.from({ length: dim }, () => 0.01) }] }), {
    status: 200, headers: { "content-type": "application/json" },
});

let realWarn;
beforeEach(() => {
    realFetch = globalThis.fetch;
    realWarn = console.warn;
    console.warn = () => {};
});
afterEach(() => {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// ─── lexical fallback when the query cannot be embedded ──────────────────────

test("semantic search serves lexical hits and reports `degraded` when the query embed fails", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.9 }), factRow("b", { rank: 0.3 })] });
    const store = await storeWith(db);
    stubFetch(throttled);

    const result = await store.searchFacts("deploy rollback", { mode: "semantic" });

    assert.equal(result.mode, "semantic", "the requested mode is reported");
    assert.deepEqual(result.degraded, { reason: "embedding_failed", effectiveMode: "lexical" });
    assert.deepEqual(result.facts.map((f) => f.key), ["a", "b"]);
    assert.ok(result.facts[0].score > 0, "lexical hits are scored even though semantic mode was requested");
    assert.equal(db.count("facts_search_semantic"), 0, "no vector search without a query vector");
    assert.equal(fetchCalls, 1);
});

test("hybrid search with lexical weight 0 still ranks lexical hits when degraded", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.9 }), factRow("b", { rank: 0.3 })] });
    const store = await storeWith(db);
    stubFetch(throttled);

    const result = await store.searchFacts("deploy rollback", { mode: "hybrid", weights: { lexical: 0, semantic: 1 } });

    assert.equal(result.degraded?.reason, "embedding_failed");
    assert.equal(db.count("facts_search_lexical"), 1, "the lexical fetch runs although its weight was 0");
    assert.deepEqual(result.facts.map((f) => f.key), ["a", "b"]);
    assert.equal(result.facts[0].score, 1, "the lexical signal carries the ranking");
});

test("a failed query embed skips the endpoint for the cooldown, then a later success clears it", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    stubFetch(throttled);

    await store.searchFacts("first", { mode: "semantic" });
    now += 29_999;
    const second = await store.searchFacts("second", { mode: "semantic" });
    assert.equal(fetchCalls, 1, "a search inside the cooldown does not call the endpoint");
    assert.equal(second.degraded?.reason, "embedding_failed");

    now += 1;
    stubFetch(() => vectorOf(DIM));
    const third = await store.searchFacts("third", { mode: "semantic" });
    assert.equal(fetchCalls, 1, "the endpoint is tried again once the cooldown has elapsed");
    assert.equal(third.degraded, undefined);
    assert.equal(db.count("facts_search_semantic"), 1);
    assert.equal(db.callsOf("facts_search_semantic")[0].params[1], EMBED.model, "the query vector is tagged with the model");

    stubFetch(throttled);
    await store.searchFacts("fourth", { mode: "semantic" });
    assert.equal(fetchCalls, 1, "after a success, the next failure is tried immediately");
});

test("a rejected query input degrades that search only, without the cooldown", async () => {
    for (const status of [400, 413, 422]) {
        const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
        const store = await storeWith(db);
        stubFetch(() => new Response("This model's maximum context length is 8192 tokens", { status }));
        const rejected = await store.searchFacts("q", { mode: "semantic" });
        assert.equal(rejected.degraded?.reason, "embedding_failed", `${status} degrades the search`);

        stubFetch(() => vectorOf(DIM));
        const next = await store.searchFacts("q2", { mode: "semantic" });
        assert.equal(fetchCalls, 1, `a ${status} does not start the cooldown`);
        assert.equal(next.degraded, undefined);
    }
});

test("endpoint and transport failures start the cooldown", async () => {
    const failures = {
        401: () => new Response("unauthorized", { status: 401 }),
        404: () => new Response("DeploymentNotFound", { status: 404 }),
        503: () => new Response("unavailable", { status: 503 }),
        network: () => { throw new TypeError("fetch failed"); },
    };
    for (const [name, respond] of Object.entries(failures)) {
        const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })] });
        const store = await storeWith(db);
        stubFetch(respond);
        await store.searchFacts("q", { mode: "semantic" });
        await store.searchFacts("q2", { mode: "semantic" });
        assert.equal(fetchCalls, 1, `${name}: the second search skips the endpoint`);
    }
});

test("reconfiguring the endpoint during the cooldown clears it", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    stubFetch(throttled);
    await store.searchFacts("q", { mode: "semantic" });

    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };
    await store.configureEmbedder(other);
    const urls = [];
    stubFetch((url) => { urls.push(String(url)); return vectorOf(DIM); });
    const result = await store.searchFacts("q", { mode: "semantic" });
    assert.deepEqual(urls, [other.url], "the new endpoint is called at once");
    assert.equal(result.degraded, undefined);
});

test("a query embed already in flight when another fails does not cancel the cooldown", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    stubFetch(async () => {
        if (fetchCalls > 1) return throttled();
        await slow;
        return vectorOf(DIM);
    });

    const inFlight = store.searchFacts("slow", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(fetchCalls, 1));
    const failed = await store.searchFacts("fails", { mode: "semantic" });
    assert.equal(failed.degraded?.reason, "embedding_failed");
    release();
    assert.equal((await inFlight).degraded, undefined, "the in-flight query still succeeds");

    const next = await store.searchFacts("next", { mode: "semantic" });
    assert.equal(fetchCalls, 2, "the failure's cooldown still skips the endpoint");
    assert.equal(next.degraded?.reason, "embedding_failed");
});

test("a query embed that fails under the replaced endpoint does not start the cooldown for the new one", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    const urls = [];
    stubFetch(async (url) => {
        urls.push(String(url));
        if (String(url) !== EMBED.url) return vectorOf(DIM);
        await slow;
        return new Response("Access denied due to invalid subscription key", { status: 401 });
    });

    const inFlight = store.searchFacts("old", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(fetchCalls, 1));
    await store.configureEmbedder(other);
    release();
    assert.equal((await inFlight).degraded?.reason, "embedding_failed", "the old endpoint's failure still degrades its own search");
    assert.equal(store.queryEmbedFailedAt, undefined, "it does not start the cooldown");

    const next = await store.searchFacts("new", { mode: "semantic" });
    assert.equal(next.degraded, undefined, "the next search uses the new endpoint at once");
    assert.deepEqual(urls, [EMBED.url, other.url]);
});

test("a stored config read that configureEmbedder overtakes does not replace the config it installed", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };
    let release;
    db.varsGate = new Promise((resolve) => { release = resolve; });
    const urls = [];
    stubFetch((url) => { urls.push(String(url)); return vectorOf(DIM); });

    const first = store.searchFacts("first", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(db.count("df.getvar"), 1));
    db.varsGate = undefined;
    await store.configureEmbedder(other);
    release();
    assert.equal((await first).degraded, undefined);
    await store.searchFacts("second", { mode: "semantic" });
    assert.deepEqual(urls, [other.url, other.url], "both searches use the config configureEmbedder installed");
});

test("a reconfigure that lands after the config is resolved does not cache the old endpoint's client", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
    const store = await storeWith(db);
    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings", model: "other-embedding-model" };
    const resolve = store.resolveEmbedConfig.bind(store);
    let reconfigured = false;
    store.resolveEmbedConfig = async () => {
        // Only the semantic signal's own read: searchFacts checks for an
        // embedder first, and a reconfigure before that check is no race.
        const fromSemanticSignal = new Error().stack.includes("semanticSignal");
        const cfg = await resolve();
        if (fromSemanticSignal && !reconfigured) {
            reconfigured = true;
            await store.configureEmbedder(other);
        }
        return cfg;
    };
    const urls = [];
    stubFetch((url) => { urls.push(String(url)); return vectorOf(DIM); });

    assert.equal((await store.searchFacts("first", { mode: "semantic" })).degraded, undefined);
    await store.searchFacts("second", { mode: "semantic" });
    assert.deepEqual(urls, [other.url, other.url], "both searches call the endpoint configureEmbedder installed");
    assert.deepEqual(db.callsOf("facts_search_semantic").map((c) => c.params[1]), [other.model, other.model],
        "the query vectors carry that endpoint's model");
});

test("a configureEmbedder call that fails before it writes the config leaves query search on the previous one", async () => {
    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings", model: "other-embedding-model" };
    const failures = {
        "the connection": (db) => { db.pool.connect = async () => { throw new Error("connection refused"); }; },
        "the lock": (db) => { db.failOn = { pg_advisory_lock: new Error("lock timeout") }; },
        "the config write": (db) => { db.failOn = { "df.setvar": new Error("write failed") }; },
    };
    for (const [name, fail] of Object.entries(failures)) {
        const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })], semanticRows: [factRow("a", { sim: 0.8 })] });
        const store = await storeWith(db);
        const urls = [];
        stubFetch((url) => { urls.push(String(url)); return vectorOf(DIM); });
        await store.searchFacts("before", { mode: "semantic" });
        const connect = db.pool.connect;
        fail(db);
        await assert.rejects(store.configureEmbedder(other), `${name}: configureEmbedder fails`);
        db.pool.connect = connect;
        db.failOn = {};
        assert.equal(db.vars.url, EMBED.url, `${name}: the stored config is unchanged`);

        await store.searchFacts("after", { mode: "semantic" });
        assert.deepEqual(urls, [EMBED.url, EMBED.url], `${name}: search keeps the previous endpoint`);
        assert.deepEqual(db.callsOf("facts_search_semantic").map((c) => c.params[1]), [EMBED.model, EMBED.model],
            `${name}: and its model`);
    }
});

test("overlapping configureEmbedder calls leave query search on the config written last", async () => {
    const first = { ...EMBED, url: "https://embed-a.example/v1/embeddings", model: "model-a" };
    const second = { ...EMBED, url: "https://embed-b.example/v1/embeddings", model: "model-b" };
    const stopped = async () => {
        const db = fakeDb({ vars: STORED_VARS });
        return { db, store: await storeWith(db) };
    };
    for (const [name, make] of [["stopped", stopped], ["running", () => runningStore("0016:cof")]]) {
        const { db, store } = await make();
        db.lexicalRows = [factRow("a", { rank: 0.5 })];
        db.semanticRows = [factRow("a", { sim: 0.8 })];
        // The first call reaches the database lock after the second.
        const lock = store.withEmbedderLock.bind(store);
        let releaseFirst;
        const firstWaits = new Promise((resolve) => { releaseFirst = resolve; });
        let locks = 0;
        store.withEmbedderLock = async (fn) => {
            if (++locks === 1) await firstWaits;
            return lock(fn);
        };
        const a = store.configureEmbedder(first);
        await store.configureEmbedder(second);
        releaseFirst();
        await a;
        assert.equal(db.vars.url, first.url, `${name}: the first call's config is written last`);

        const urls = [];
        stubFetch((url) => { urls.push(String(url)); return vectorOf(DIM); });
        await store.searchFacts("q", { mode: "semantic" });
        assert.deepEqual(urls, [first.url], `${name}: search uses the stored endpoint`);
        assert.deepEqual(db.callsOf("facts_search_semantic").map((c) => c.params[1]), [first.model],
            `${name}: and its model`);
    }
});

test("a query embed waits at most 10 s, even when the endpoint allows longer", async () => {
    const db = fakeDb({ lexicalRows: [factRow("a", { rank: 0.5 })] });
    const store = await storeWith(db);
    await store.configureEmbedder({ ...EMBED, timeoutMs: 60_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started;
    const fetchStarted = new Promise((resolve) => { started = resolve; });
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        started();
    }));

    let settled = false;
    const search = store.searchFacts("q", { mode: "semantic" }).finally(() => { settled = true; });
    await fetchStarted;
    await vi.advanceTimersByTimeAsync(9_999);
    assert.equal(settled, false, "the search is still waiting just before 10 s");
    await vi.advanceTimersByTimeAsync(1);
    const result = await search;
    assert.equal(result.degraded?.reason, "embedding_failed");
    assert.deepEqual(result.facts.map((f) => f.key), ["a"]);
});

test("a vector with a non-finite component degrades instead of reaching SQL", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })] });
    const store = await storeWith(db);
    const embedding = Array.from({ length: DIM }, () => 0.01);
    embedding[7] = null;   // what JSON makes of NaN or Infinity
    stubFetch(() => new Response(JSON.stringify({ data: [{ embedding }] }), { status: 200 }));

    const result = await store.searchFacts("q", { mode: "semantic" });
    assert.equal(result.degraded?.reason, "embedding_failed");
    assert.equal(db.count("facts_search_semantic"), 0);
});

test("the client timeout covers a response body that stalls after the headers", async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":[');   // never finished
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const client = new EmbeddingClient({
            url: `http://127.0.0.1:${server.address().port}/v1/embeddings`, model: EMBED.model, dim: 3, timeoutMs: 300,
        });
        const startedAt = Date.now();
        await assert.rejects(() => client.embed("q"), (err) => err?.name === "AbortError" || /abort/i.test(String(err?.message)));
        assert.ok(Date.now() - startedAt < 5_000, "the stalled body is abandoned at the timeout");
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

test("a non-2xx response raises EmbeddingEndpointError with its status", async () => {
    stubFetch(() => new Response("Requests exceeded rate limit", { status: 429 }));
    const client = new EmbeddingClient({ ...EMBED, dim: 3 });
    await assert.rejects(() => client.embed("q"), (err) => err instanceof EmbeddingEndpointError && err.status === 429);
});

test("a vector of the wrong dimension degrades instead of reaching SQL", async () => {
    const db = fakeDb({ vars: STORED_VARS, lexicalRows: [factRow("a", { rank: 0.5 })] });
    const store = await storeWith(db);
    stubFetch(() => vectorOf(8));

    const result = await store.searchFacts("q", { mode: "semantic" });
    assert.equal(result.degraded?.reason, "embedding_failed");
    assert.equal(db.count("facts_search_semantic"), 0);
});

test("retrieval errors still throw: only the query embed degrades", async () => {
    const boom = Object.assign(new Error("function facts_search_semantic does not exist"), { code: "42883" });
    const db = fakeDb({ vars: STORED_VARS, failOn: { facts_search_semantic: boom } });
    const store = await storeWith(db);
    stubFetch(() => vectorOf(DIM));
    await assert.rejects(() => store.searchFacts("q", { mode: "semantic" }), /does not exist/);

    const lexicalBoom = Object.assign(new Error("syntax error in tsquery"), { code: "42601" });
    const degradedDb = fakeDb({ vars: STORED_VARS, failOn: { facts_search_lexical: lexicalBoom } });
    const degradedStore = await storeWith(degradedDb);
    stubFetch(throttled);
    await assert.rejects(() => degradedStore.searchFacts("q", { mode: "semantic" }), /tsquery/,
        "the lexical fetch of a degraded search is not swallowed");
});

test("without an embedder, semantic still throws and hybrid is lexical without `degraded`", async () => {
    const db = fakeDb({ lexicalRows: [factRow("a", { rank: 0.5 })] });
    const store = await storeWith(db);
    stubFetch(() => { throw new Error("fetch must not be called"); });

    await assert.rejects(() => store.searchFacts("q", { mode: "semantic" }), /requires a configured embedding endpoint/);
    const hybrid = await store.searchFacts("q", { mode: "hybrid" });
    assert.equal(hybrid.degraded, undefined, "no embedder is not a degradation");
    assert.deepEqual(hybrid.facts.map((f) => f.key), ["a"]);
    assert.equal(fetchCalls, 0);
});

// ─── boot reconcile keyed on the workflow fingerprint ────────────────────────

test("reconcile starts both loops when none run, and leaves a matching pair alone", async () => {
    const db = fakeDb();
    const store = await storeWith(db, { embedding: EMBED });
    const labels = labelsOf(store);

    const first = await store.reconcileEmbedder(EMBED);
    assert.equal(first.running, true);
    assert.equal(db.count("df.start"), 2, "batch and retry loops start");
    assert.deepEqual(db.callsOf("df.start").map((c) => c.params[0]), ["batch", "retry"]);
    assert.equal(db.callsOf("df.start")[1].params[2], 1, "the retry lane embeds one row per pass");
    assert.equal(db.vars.url, EMBED.url);
    assert.equal(db.vars.key, "", "an absent key is written as '' so an old key cannot linger");
    assert.match(db.fingerprint, /^[0-9a-f]{64}$/);

    // A second instance boots with the same config: no restart, no writes.
    db.calls.length = 0;
    const second = await (await storeWith(db, { embedding: EMBED })).reconcileEmbedder(EMBED);
    assert.equal(second.running, true);
    assert.equal(db.count("df.start"), 0, "a running pair with the same fingerprint is not restarted");
    assert.equal(db.count("df.setvar"), 0);
    assert.equal(db.count("embedder_state_reset"), 0);
    assert.equal(db.count("embedder_supersede_loops"), 0, "its in-flight ticks stay current");
    assert.equal(db.instances.filter((i) => i.status === "running").length, 2);
    assert.ok(db.instances.every((i) => i.label === labels.batch || i.label === labels.retry));
});

test("reconcile cancels duplicate and legacy loops but keeps the latest of each", async () => {
    const db = fakeDb();
    const store = await storeWith(db, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);
    const labels = labelsOf(store);
    db.instances.unshift(
        { id: "old-batch", label: labels.batch, status: "running", created: -2 },
        { id: "legacy", label: `hz-embed-cron:${store.schema}`, status: "running", created: -1 },
    );

    db.calls.length = 0;
    await store.reconcileEmbedder(EMBED);
    assert.equal(db.count("df.start"), 0);
    const cancelled = db.callsOf("df.cancel").map((c) => c.params[0]).sort();
    assert.deepEqual(cancelled, ["legacy", "old-batch"]);
    assert.equal(db.instances.filter((i) => i.status === "running").length, 2);
});

test("reconcile restarts when a loop died, the workflow changed, or the config changed", async () => {
    const db = fakeDb();
    const store = await storeWith(db, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);
    const labels = labelsOf(store);
    const restarted = async (endpoint = EMBED) => {
        db.calls.length = 0;
        await store.reconcileEmbedder(endpoint);
        return db.count("df.start") === 2 && db.count("embedder_state_reset") === 1;
    };

    db.instances.find((i) => i.label === labels.retry && i.status === "running").status = "failed";
    assert.ok(await restarted(), "a pair with a dead retry loop is restarted whole");

    const fpBefore = db.fingerprint;
    db.workflowVersion = "0017:cof";
    assert.ok(await restarted(), "a migration that replaces the workflow restarts the loops");
    assert.notEqual(db.fingerprint, fpBefore);

    const fpBeforeKey = db.fingerprint;
    assert.ok(await restarted({ ...EMBED, apiKey: "rotated-secret" }), "a rotated key restarts the loops");
    assert.notEqual(db.fingerprint, fpBeforeKey);
    assert.ok(!db.fingerprint.includes("rotated-secret"));
    assert.ok(db.callsOf("embedder_state_reset").every((c) => !JSON.stringify(c.params).includes("rotated-secret")),
        "the fingerprint stored in the database does not carry the key");

    assert.ok(!(await restarted({ ...EMBED, apiKey: "rotated-secret" })), "the same rotated key is then a match");
});

test("reconcile keeps the stored loop pacing", async () => {
    const db = fakeDb({ vars: { interval: "30", batch: "64" } });
    const store = await storeWith(db, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);
    const [batchStart, retryStart] = db.callsOf("df.start");
    assert.deepEqual(batchStart.params.slice(0, 3), ["batch", 30, 64]);
    assert.deepEqual(retryStart.params.slice(0, 3), ["retry", 30, 1]);
});

// ─── status and requeue ──────────────────────────────────────────────────────

test("embedderStatus maps the state row and survives a failed state read", async () => {
    const db = fakeDb({
        state: {
            pausedUntil: "2026-01-01T00:05:00Z", consecutiveFailures: "3", batchLimit: 32,
            lastErrorCode: 1429, lastErrorLabel: "rate_limited", lastErrorAt: "2026-01-01T00:00:00Z", lastErrorDetail: "429",
            lastSuccessAt: null, pending: "7", retryQueued: 2, failed: { 1001: "1" },
        },
    });
    const store = await storeWith(db, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);

    const st = await store.embedderStatus();
    assert.equal(st.running, true);
    assert.equal(st.pausedUntil, "2026-01-01T00:05:00.000Z");
    assert.equal(st.consecutiveFailures, 3);
    assert.equal(st.batchLimit, 32);
    assert.deepEqual(st.lastError, { code: 1429, label: "rate_limited", at: "2026-01-01T00:00:00.000Z", detail: "429" });
    assert.equal(st.lastSuccessAt, null);
    assert.equal(st.pending, 7);
    assert.equal(st.retryQueued, 2);
    assert.deepEqual(st.failed, { 1001: 1 });

    db.failOn.embedder_state_read = new Error("function embedder_state_read() does not exist");
    const loopsOnly = await store.embedderStatus();
    assert.equal(loopsOnly.running, true, "the loop state is still reported");
    assert.equal(loopsOnly.pausedUntil, undefined);
});

test("requeueEmbedFailures validates codes before touching the database", async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    for (const codes of [[], [1.5], ["1429"], "1429"]) {
        await assert.rejects(() => store.requeueEmbedFailures({ codes }), /non-empty array of integer/);
    }
    assert.equal(db.count("facts_requeue_embed_failures"), 0);

    assert.deepEqual(await store.requeueEmbedFailures(), { requeued: 4 });
    assert.deepEqual(db.callsOf("facts_requeue_embed_failures")[0].params, [null], "no codes → the proc's default set");
    await store.requeueEmbedFailures({ codes: [1429, 1500] });
    assert.deepEqual(db.callsOf("facts_requeue_embed_failures")[1].params, [[1429, 1500]]);
});

test("startEmbedder rejects a non-integer interval before taking the lock", async () => {
    const db = fakeDb({ vars: STORED_VARS });
    const store = await storeWith(db);
    await assert.rejects(() => store.startEmbedder({ intervalSeconds: 1.5 }), /intervalSeconds must be a positive integer/);
    await assert.rejects(() => store.startEmbedder({ intervalSeconds: 0 }), /intervalSeconds must be a positive integer/);
    assert.equal(db.calls.length, 0);
});

test("the batch size is clamped to at least 1 before it is stored, hashed and started", async () => {
    const batchStarted = (db) => db.callsOf("df.start").find((c) => c.params[0] === "batch")?.params[2];

    const persisted = fakeDb({ vars: { ...STORED_VARS, batch: "0" } });
    const store = await storeWith(persisted, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);
    assert.equal(batchStarted(persisted), 1, "a stored 0 starts with 1");
    assert.equal(persisted.vars.batch, "1", "and 1 is written back");
    persisted.calls.length = 0;
    await store.reconcileEmbedder(EMBED);
    assert.equal(persisted.count("df.start"), 0, "the clamped value matches the fingerprint, so no restart follows");

    const negative = fakeDb({ vars: { ...STORED_VARS, batch: "-3" } });
    await (await storeWith(negative)).startEmbedder();
    assert.equal(batchStarted(negative), 1);

    const explicitZero = fakeDb({ vars: STORED_VARS });
    await (await storeWith(explicitZero)).startEmbedder({ batch: 0 });
    assert.equal(batchStarted(explicitZero), 1, "an explicit 0 is clamped, not rejected");

    const absent = fakeDb({ vars: { ...STORED_VARS, batch: "lots" } });
    await (await storeWith(absent)).startEmbedder();
    assert.equal(batchStarted(absent), 128, "a non-numeric value means the default");
});

test("startEmbedder keeps the stored pacing when none is given", async () => {
    const db = fakeDb({ vars: { ...STORED_VARS, interval: "30", batch: "64" } });
    await (await storeWith(db)).startEmbedder();
    const [batchStart, retryStart] = db.callsOf("df.start");
    assert.deepEqual(batchStart.params.slice(0, 3), ["batch", 30, 64]);
    assert.deepEqual(retryStart.params.slice(0, 3), ["retry", 30, 1]);
});

/** A store whose two loops are already running, started by `stateVersion`. */
async function runningStore(stateVersion) {
    const db = fakeDb({ vars: STORED_VARS, stateVersion });
    const store = await storeWith(db);
    const labels = labelsOf(store);
    db.instances.push(
        { id: "b0", label: labels.batch, status: "running", created: 0 },
        { id: "r0", label: labels.retry, status: "running", created: 0 },
    );
    return { db, store };
}

test("startEmbedder restarts running loops started by an older or unknown workflow", async () => {
    for (const stateVersion of [null, "0011", "0015:cof", "0016:nocof"]) {
        const { db, store } = await runningStore(stateVersion);
        const st = await store.startEmbedder();
        assert.equal(st.running, true);
        assert.equal(db.count("df.start"), 2, `loops from ${stateVersion} are restarted`);
        assert.deepEqual(db.callsOf("df.cancel").map((c) => c.params[0]).sort(), ["b0", "r0"]);
        assert.deepEqual(db.callsOf("embedder_state_reset")[0].params.slice(1), [EMBED.model], "the reset records the model");
        assert.equal(db.stateVersion, db.workflowVersion);
    }
});

test("startEmbedder leaves current loops alone, staged config included", async () => {
    const { db, store } = await runningStore("0016:cof");
    const st = await store.startEmbedder();
    assert.equal(st.running, true);
    assert.equal(db.count("df.start"), 0);
    assert.equal(db.count("df.cancel"), 0);

    const staged = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };
    await store.configureEmbedder(staged, { restartIfRunning: false });
    assert.equal(db.count("embedder_supersede_loops"), 0, "the running loops' ticks stay current");
    db.calls.length = 0;
    await store.startEmbedder();
    assert.equal(db.count("df.start"), 0, "staged config waits for an explicit restart");
    assert.equal(db.vars.url, staged.url, "the staged config stays stored");
});

test("configureEmbedder supersedes in-flight ticks before it cancels the loops or writes the config", async () => {
    const firstAt = (db, fragment) => db.calls.findIndex((c) => c.sql.includes(fragment));
    const other = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };

    const { db: running, store } = await runningStore("0016:cof");
    await store.configureEmbedder(other);
    assert.equal(running.count("df.start"), 2);
    assert.equal(running.count("embedder_supersede_loops"), 1);
    assert.ok(firstAt(running, "embedder_supersede_loops") < firstAt(running, "df.cancel"), "running loops: before the cancel");
    assert.ok(firstAt(running, "embedder_supersede_loops") < firstAt(running, "df.setvar"), "and before the new vars");

    const stopped = fakeDb({ vars: STORED_VARS });
    await (await storeWith(stopped)).configureEmbedder(other);
    assert.equal(stopped.count("df.start"), 0);
    assert.equal(stopped.count("embedder_supersede_loops"), 1, "a stopped embedder can still have a tick in flight");
    assert.ok(firstAt(stopped, "embedder_supersede_loops") < firstAt(stopped, "df.setvar"));
});

test("embedderStatus reports the workflow generation of running loops only", async () => {
    const state = (workflowVersion) => ({ workflowVersion, currentWorkflowVersion: "0016:cof", pending: 0, failed: {} });

    const { db, store } = await runningStore("0016:cof");
    db.state = state("0016:cof");
    let st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, false);
    assert.equal(st.continueOnFailure, true);
    assert.deepEqual(db.callsOf("embedder_state_read")[0].params, [null], "running loops count against their own model");

    db.state = state("0016:nocof");
    st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, true);
    assert.equal(st.continueOnFailure, false);

    db.state = state(null);
    st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, true, "loops from before 0015 recorded no version");
    assert.equal("continueOnFailure" in st, false);

    await store.stopEmbedder();
    db.state = state("0016:cof");
    db.calls.length = 0;
    st = await store.embedderStatus();
    assert.equal("workflowUpgradeRequired" in st, false, "stopped loops have no generation to report");
    assert.equal("continueOnFailure" in st, false);
    assert.deepEqual(db.callsOf("embedder_state_read")[0].params, [EMBED.model],
        "stopped loops count pending against the model the next start would use");
});

// ─── managed mode (ai.embed in the database) ─────────────────────────────────

test("configuring managed mode stores the alias, clears the HTTP vars, and attaches the check", async () => {
    const db = fakeDb({ vars: { ...STORED_VARS, provider: "http", key: "old-secret", keyhdr: "api-key", bearer: "true" } });
    const store = await storeWith(db);

    const st = await store.configureEmbedder({ ...MANAGED, alias: "  team-embedding  ", tpmBudget: 30_000 }, { verify: true });

    assert.equal(db.count("df.start"), 0, "a stopped embedder only records the config");
    assert.equal(db.vars.provider, "managed");
    assert.equal(db.vars.alias, "team-embedding", "the alias is trimmed");
    assert.equal(db.vars.model, MANAGED.model);
    assert.equal(db.vars.dim, String(DIM));
    assert.equal(db.vars.tpm, "30000");
    for (const name of ["url", "key", "keyhdr", "bearer", "inputfield", "timeout"]) {
        assert.equal(db.vars[name], "", `the HTTP var ${name} is cleared`);
    }
    assert.deepEqual(db.callsOf("embedder_managed_check")[0].params, ["team-embedding", MANAGED.model, DIM, true]);
    assert.equal(st.provider, "managed");
    assert.deepEqual(st.check, CHECK_OK);
    assert.equal(st.configError, null);

    await store.configureEmbedder(MANAGED);
    assert.equal(db.vars.tpm, "60000", "the TPM budget defaults to 60k");
    await store.configureEmbedder({ ...MANAGED, tpmBudget: 2_147_483_647 });
    assert.equal(db.vars.tpm, "2147483647", "the int maximum is accepted");
    assert.equal(db.callsOf("embedder_managed_check")[1].params[3], false, "no live call without verify");
});

test("managed configuration is validated before touching the database", async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, alias: "  " }), /requires \{ provider: 'managed', alias, model, dim \}/);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, model: "" }), /requires \{ provider: 'managed'/);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, dim: 3072 }), /vector\(1536\) column/);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, tpmBudget: 0 }), /tpmBudget must be a positive integer/);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, tpmBudget: 1.5 }), /tpmBudget must be a positive integer/);
    await assert.rejects(() => store.configureEmbedder({ ...MANAGED, tpmBudget: 2_147_483_648 }), /tpmBudget must be at most 2147483647/,
        "the budget is passed to SQL as an int");
    await assert.rejects(() => store.configureEmbedder({ ...EMBED, provider: "openai" }), /unknown provider "openai"/);
    assert.equal(db.calls.length, 0);
});

test("switching between HTTP and managed restarts the loops; a matching managed pair is left alone", async () => {
    const db = fakeDb();
    const store = await storeWith(db, { embedding: EMBED });
    await store.reconcileEmbedder(EMBED);
    const httpFingerprint = db.fingerprint;
    const restartedWith = async (endpoint) => {
        db.calls.length = 0;
        const status = await store.reconcileEmbedder(endpoint);
        return { status, restarted: db.count("df.start") === 2 && db.count("embedder_state_reset") === 1 };
    };

    const toManaged = await restartedWith(MANAGED);
    assert.ok(toManaged.restarted, "HTTP → managed restarts both loops");
    assert.notEqual(db.fingerprint, httpFingerprint);
    assert.equal(db.vars.provider, "managed");
    assert.equal(db.vars.url, "");
    assert.equal(db.count("embedder_managed_check"), 1, "a restart into managed mode checks the alias");
    assert.equal(toManaged.status.provider, "managed");

    const same = await restartedWith(MANAGED);
    assert.ok(!same.restarted, "the same managed config is a match");
    assert.equal(db.count("df.setvar"), 0);
    assert.equal(db.count("embedder_managed_check"), 0, "no check without a restart");

    assert.ok((await restartedWith({ ...MANAGED, alias: "other-alias" })).restarted, "a changed alias restarts");
    assert.ok((await restartedWith({ ...MANAGED, alias: "other-alias", tpmBudget: 20_000 })).restarted,
        "a changed TPM budget restarts");

    const toHttp = await restartedWith(EMBED);
    assert.ok(toHttp.restarted, "managed → HTTP restarts");
    assert.equal(db.vars.provider, "http");
    assert.equal(db.vars.alias, "");
    assert.equal(db.vars.tpm, "");
    assert.equal(db.vars.url, EMBED.url);
    assert.equal(db.count("embedder_managed_check"), 0, "HTTP mode runs no managed check");
    assert.equal(toHttp.status.check, undefined);
    assert.equal(db.fingerprint, httpFingerprint, "the same HTTP config has the same fingerprint");
});

test("managed semantic search embeds the query in SQL under a statement timeout", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, managedRows: [factRow("m", { sim: 0.7 })] });
    const store = await storeWith(db);
    stubFetch(() => { throw new Error("managed mode must not call an HTTP endpoint"); });

    const result = await store.searchFacts("deploy rollback", { mode: "semantic", minSemanticScore: 0.2 });

    assert.equal(result.degraded, undefined);
    assert.deepEqual(result.facts.map((f) => f.key), ["m"]);
    assert.equal(fetchCalls, 0);
    assert.equal(db.count("facts_search_semantic($1::vector"), 0, "no client-side vector search");
    const [call] = db.callsOf("facts_search_semantic_text");
    assert.deepEqual(call.params.slice(0, 4), ["deploy rollback", MANAGED.alias, DIM, MANAGED.model],
        "the alias and model come from the stored vars");
    assert.equal(call.params[10], 0.2);
    const sqls = db.calls.map((c) => c.sql);
    const begin = sqls.indexOf("BEGIN");
    assert.ok(begin >= 0, "the search runs in a transaction");
    assert.equal(sqls[begin + 1], "SET LOCAL statement_timeout = 10000", "the timeout is scoped to that transaction");
    assert.ok(sqls.indexOf("COMMIT") > sqls.indexOf(call.sql));
    assert.equal(db.released, 1, "the connection is released");

    const hybrid = await store.searchFacts("deploy rollback", { mode: "hybrid" });
    assert.equal(hybrid.degraded, undefined);
    assert.equal(db.count("facts_search_semantic_text"), 2, "hybrid uses the managed signal too");
});

test("a failed managed query embed (HZE01 or the statement timeout) serves lexical hits and cools down", async () => {
    for (const [code, message] of [
        ["HZE01", "query embedding failed: RateLimitReached"],
        ["57014", "canceling statement due to statement timeout"],
    ]) {
        const db = fakeDb({
            vars: MANAGED_VARS,
            lexicalRows: [factRow("a", { rank: 0.9 })],
            failOn: { facts_search_semantic_text: Object.assign(new Error(message), { code }) },
        });
        const store = await storeWith(db);

        const result = await store.searchFacts("q", { mode: "semantic" });
        assert.deepEqual(result.degraded, { reason: "embedding_failed", effectiveMode: "lexical" }, code);
        assert.deepEqual(result.facts.map((f) => f.key), ["a"]);
        assert.equal(db.count("facts_search_semantic_text"), 1, `${code} is not retried`);
        assert.ok(db.calls.some((c) => c.sql === "ROLLBACK"), "the failed transaction is rolled back");
        assert.equal(db.released, 1);

        await store.searchFacts("q2", { mode: "hybrid" });
        assert.equal(db.count("facts_search_semantic_text"), 1, "the cooldown skips the managed embed");

        store.queryEmbedFailedAt = Date.now() - 31_000;
        delete db.failOn.facts_search_semantic_text;
        const healed = await store.searchFacts("q3", { mode: "semantic" });
        assert.equal(healed.degraded, undefined, `${code}: the managed embed is tried again after the cooldown`);
        assert.equal(store.queryEmbedFailedAt, undefined);
    }
});

test("other managed search errors throw and do not start the cooldown", async () => {
    const boom = Object.assign(new Error("permission denied for function facts_search_semantic_text"), { code: "42501" });
    const db = fakeDb({ vars: MANAGED_VARS, failOn: { facts_search_semantic_text: boom } });
    const store = await storeWith(db);
    await assert.rejects(() => store.searchFacts("q", { mode: "semantic" }), /permission denied/);
    assert.equal(store.queryEmbedFailedAt, undefined);
    assert.equal(db.released, 1);
});

test("a rejected managed query text (HZE02) serves lexical hits for that query only", async () => {
    const db = fakeDb({
        vars: MANAGED_VARS,
        lexicalRows: [factRow("a", { rank: 0.9 })],
        failOn: { facts_search_semantic_text: Object.assign(new Error("query text rejected: input too long"), { code: "HZE02" }) },
    });
    const store = await storeWith(db);

    const result = await store.searchFacts("q", { mode: "semantic" });
    assert.equal(result.degraded?.effectiveMode, "lexical");
    assert.deepEqual(result.facts.map((f) => f.key), ["a"]);
    assert.equal(store.queryEmbedFailedAt, undefined, "a rejected input does not start the cooldown");
    assert.ok(db.calls.some((c) => c.sql === "ROLLBACK"));
    assert.equal(db.released, 1);

    delete db.failOn.facts_search_semantic_text;
    db.managedRows = [factRow("m", { sim: 0.7 })];
    const next = await store.searchFacts("q2", { mode: "semantic" });
    assert.equal(next.degraded, undefined, "the next query embeds again");
    assert.equal(db.count("facts_search_semantic_text"), 2);
});

test("managed query embeds hold at most half the pool; searches over the limit serve lexical hits", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, lexicalRows: [factRow("a", { rank: 0.9 })], managedRows: [factRow("m", { sim: 0.7 })] });
    let open;
    db.gate = new Promise((resolve) => { open = resolve; });
    const store = await storeWith(db, { poolMax: 2 });

    const first = store.searchFacts("q0", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(db.count("facts_search_semantic_text"), 1));
    const rest = await Promise.all([1, 2, 3, 4].map((i) => store.searchFacts(`q${i}`, { mode: "semantic" })));

    assert.equal(db.count("facts_search_semantic_text"), 1, "a two-connection pool allows one managed embed at a time");
    for (const r of rest) {
        assert.equal(r.degraded?.effectiveMode, "lexical");
        assert.deepEqual(r.facts.map((f) => f.key), ["a"]);
    }
    assert.equal(store.queryEmbedFailedAt, undefined, "being over the limit is not a failure");

    open();
    const done = await first;
    assert.equal(done.degraded, undefined);
    assert.deepEqual(done.facts.map((f) => f.key), ["m"]);
    db.gate = undefined;
    const after = await store.searchFacts("q5", { mode: "semantic" });
    assert.equal(after.degraded, undefined, "the slot is free again");
    assert.equal(db.count("facts_search_semantic_text"), 2);
});

test("a managed search already in flight when another fails does not cancel the cooldown", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, lexicalRows: [factRow("a", { rank: 0.9 })], managedRows: [factRow("m", { sim: 0.7 })] });
    let open;
    db.gate = new Promise((resolve) => { open = resolve; });
    const store = await storeWith(db);

    const inFlight = store.searchFacts("q0", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(db.count("facts_search_semantic_text"), 1));
    db.failOn.facts_search_semantic_text = Object.assign(new Error("query embedding failed: RateLimitReached"), { code: "HZE01" });
    const failed = await store.searchFacts("q1", { mode: "semantic" });
    assert.equal(failed.degraded?.effectiveMode, "lexical");
    delete db.failOn.facts_search_semantic_text;
    open();
    assert.equal((await inFlight).degraded, undefined, "the in-flight search still succeeds");

    db.gate = undefined;
    const next = await store.searchFacts("q2", { mode: "semantic" });
    assert.equal(db.count("facts_search_semantic_text"), 2, "the failure's cooldown still skips the managed embed");
    assert.equal(next.degraded?.effectiveMode, "lexical");
});

test("a managed query embed that fails under the replaced config does not start the cooldown for the new one", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, lexicalRows: [factRow("a", { rank: 0.9 })], managedRows: [factRow("m", { sim: 0.7 })] });
    let fail;
    db.gate = new Promise((_, reject) => { fail = reject; });
    const store = await storeWith(db);

    const inFlight = store.searchFacts("q0", { mode: "semantic" });
    await vi.waitFor(() => assert.equal(db.count("facts_search_semantic_text"), 1));
    db.gate = undefined;
    await store.configureEmbedder({ ...MANAGED, alias: "other-alias" });
    fail(Object.assign(new Error("query embedding failed: model alias \"default-embedding\" does not exist"), { code: "HZE01" }));
    assert.equal((await inFlight).degraded?.effectiveMode, "lexical", "the old alias's failure still degrades its own search");
    assert.equal(store.queryEmbedFailedAt, undefined, "it does not start the cooldown");

    const next = await store.searchFacts("q1", { mode: "semantic" });
    assert.equal(next.degraded, undefined, "the next search embeds with the new alias at once");
    const calls = db.callsOf("facts_search_semantic_text");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].params[1], "other-alias");
});

test("a managed search that waited for a connection skips the embed when a failure started the cooldown", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, lexicalRows: [factRow("a", { rank: 0.9 })] });
    const store = await storeWith(db);
    const connect = db.pool.connect;
    db.pool.connect = async () => {
        store.queryEmbedFailedAt = Date.now();
        return connect();
    };

    const result = await store.searchFacts("q", { mode: "semantic" });
    assert.equal(result.degraded?.effectiveMode, "lexical");
    assert.equal(db.count("facts_search_semantic_text"), 0);
    assert.equal(db.count("BEGIN"), 0, "no transaction is opened");
    assert.equal(db.released, 1, "the connection is released");
});

test("managed mode checks the physical column dimension before it changes anything", async () => {
    const db = fakeDb({ vars: MANAGED_VARS, columnDim: 512 });
    const store = await storeWith(db);
    const changes = () => db.count("df.setvar") + db.count("df.cancel") + db.count("df.start") + db.count("embedder_state_reset");

    await assert.rejects(() => store.configureEmbedder(MANAGED), /managed dim 1536 != facts\.embedding vector\(512\)/);
    await assert.rejects(() => store.reconcileEmbedder(MANAGED), /vector\(512\)/);
    await assert.rejects(() => store.startEmbedder(), /vector\(512\)/);
    assert.equal(changes(), 0);

    db.columnDim = null;
    await assert.rejects(() => store.configureEmbedder(MANAGED), /vector\(\?\)/, "an unreadable column is a mismatch");

    const http = fakeDb({ columnDim: 512 });
    await (await storeWith(http)).configureEmbedder(EMBED);
    assert.equal(http.count("embedder_column_dim"), 0, "HTTP mode keeps its configured-dimension check");
});

test("incomplete managed vars or an unknown stored provider mean no embedder", async () => {
    for (const vars of [{ provider: "managed", model: MANAGED.model, dim: String(DIM) }, { ...STORED_VARS, provider: "bogus" }]) {
        const db = fakeDb({ vars, lexicalRows: [factRow("a", { rank: 0.5 })] });
        const store = await storeWith(db);
        await assert.rejects(() => store.searchFacts("q", { mode: "semantic" }), /requires a configured embedding endpoint/);
        const hybrid = await store.searchFacts("q", { mode: "hybrid" });
        assert.equal(hybrid.degraded, undefined);
        assert.equal(db.count("facts_search_semantic"), 0);
    }
});

test("startEmbedder restarts a managed embedder from its stored alias and budget", async () => {
    const db = fakeDb({ vars: { ...MANAGED_VARS, tpm: "30000" } });
    const store = await storeWith(db);

    const st = await store.startEmbedder({ intervalSeconds: 20, batch: 50 });

    assert.equal(st.running, true);
    assert.equal(st.provider, "managed");
    assert.deepEqual(db.callsOf("df.start").map((c) => c.params.slice(0, 3)), [["batch", 20, 50], ["retry", 20, 1]]);
    assert.equal(db.vars.alias, MANAGED.alias);
    assert.equal(db.vars.tpm, "30000", "the stored TPM budget is kept");
    assert.equal(db.vars.url, "");
    assert.equal(db.count("embedder_managed_check"), 1);

    const missingAlias = fakeDb({ vars: { provider: "managed", model: MANAGED.model, dim: String(DIM) } });
    await assert.rejects(async () => (await storeWith(missingAlias)).startEmbedder(), /managed embedder not configured/);
    const unknown = fakeDb({ vars: { ...STORED_VARS, provider: "bogus" } });
    await assert.rejects(async () => (await storeWith(unknown)).startEmbedder(), /provider "bogus" is not supported/);
    assert.equal(missingAlias.count("df.start") + unknown.count("df.start"), 0);
});

test("a failed managed check is reported and stored, not fatal", async () => {
    const db = fakeDb({
        check: {
            ok: false, managedEmbedAvailable: true, aliasRegistered: false, columnDim: DIM, relabelRows: 12, verified: null,
            errors: ['model alias "default-embedding" is not registered'],
        },
    });
    const store = await storeWith(db);
    const warnings = [];
    console.warn = (msg) => warnings.push(String(msg));

    const st = await store.reconcileEmbedder(MANAGED);
    assert.equal(st.running, true, "the loops still start; a successful tick clears the error");
    assert.equal(st.check.ok, false);
    assert.equal(st.check.aliasRegistered, false);
    assert.equal(st.check.relabelRows, 12);
    assert.equal(st.configError, 'model alias "default-embedding" is not registered');
    assert.ok(warnings.some((w) => /12 embedded facts .* will be re-embedded/.test(w)));
    assert.ok(warnings.some((w) => /managed embedder check failed: model alias/.test(w)));

    db.failOn.embedder_managed_check = new Error("function embedder_managed_check does not exist");
    const again = await store.configureEmbedder({ ...MANAGED, alias: "other-alias" });
    assert.equal(again.running, true, "a check that cannot run does not block the configuration");
    assert.equal(again.check.ok, false);
    assert.match(again.check.errors[0], /check failed: function embedder_managed_check does not exist/);
});

test("embedderStatus reports the provider, the managed config error and the token use", async () => {
    const state = { consecutiveFailures: 0, pending: 0, retryQueued: 0, failed: {}, configError: "alias missing", tokensLastMinute: "1234" };
    const db = fakeDb({ vars: MANAGED_VARS, state });
    const store = await storeWith(db);

    const managed = await store.embedderStatus();
    assert.equal(managed.provider, "managed");
    assert.equal(managed.configError, "alias missing");
    assert.equal(managed.tokensLastMinute, 1234);
    assert.equal(managed.tpmBudget, 60000, "the default budget when none is stored");
    db.vars = { ...MANAGED_VARS, tpm: "25000" };
    assert.equal((await store.embedderStatus()).tpmBudget, 25000);
    db.vars = { ...MANAGED_VARS, tpm: "2147483648" };
    assert.equal((await store.embedderStatus()).tpmBudget, 60000, "an out-of-range stored budget reads as the default");

    db.vars = { ...STORED_VARS };
    const http = await store.embedderStatus();
    assert.equal(http.provider, "http");
    assert.equal(http.configError, null, "a stale managed error does not apply to HTTP");
    assert.equal(http.tpmBudget, undefined);
});
