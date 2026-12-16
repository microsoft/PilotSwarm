// DB-less unit tests for the #408 embedder changes: lexical fallback when the
// query cannot be embedded, the query-embed cooldown, the boot-time reconcile
// keyed on the workflow fingerprint, and requeue argument validation.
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
        workflowVersion: seed.workflowVersion ?? "0015:cof",
        stateVersion: seed.stateVersion ?? null,
        stateModel: null,
        state: seed.state ?? null,
        lexicalRows: seed.lexicalRows ?? [],
        semanticRows: seed.semanticRows ?? [],
        failOn: seed.failOn ?? {},
        calls: [],
        seq: 0,
    };
    db.count = (fragment) => db.calls.filter((c) => c.sql.includes(fragment)).length;
    db.callsOf = (fragment) => db.calls.filter((c) => c.sql.includes(fragment));
    const query = async (sql, params = []) => {
        db.calls.push({ sql, params });
        for (const [fragment, error] of Object.entries(db.failOn)) {
            if (sql.includes(fragment)) throw error;
        }
        if (sql.includes("pg_advisory")) return { rows: [] };
        if (sql.includes("df.getvar")) {
            return { rows: params[1].map((suffix) => ({ suffix, value: db.vars[suffix] ?? null })) };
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
        if (sql.includes("facts_search_lexical")) return { rows: db.lexicalRows };
        if (sql.includes("facts_search_semantic")) return { rows: db.semanticRows };
        throw new Error(`fakeDb: unexpected statement: ${sql}`);
    };
    db.pool = {
        query,
        connect: async () => ({ query, release() {} }),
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
    db.workflowVersion = "0016";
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
    for (const stateVersion of [null, "0011", "0015:nocof"]) {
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
    const { db, store } = await runningStore("0015:cof");
    const st = await store.startEmbedder();
    assert.equal(st.running, true);
    assert.equal(db.count("df.start"), 0);
    assert.equal(db.count("df.cancel"), 0);

    const staged = { ...EMBED, url: "https://embed-2.example/v1/embeddings" };
    await store.configureEmbedder(staged, { restartIfRunning: false });
    db.calls.length = 0;
    await store.startEmbedder();
    assert.equal(db.count("df.start"), 0, "staged config waits for an explicit restart");
    assert.equal(db.vars.url, staged.url, "the staged config stays stored");
});

test("embedderStatus reports the workflow generation of running loops only", async () => {
    const state = (workflowVersion) => ({ workflowVersion, currentWorkflowVersion: "0015:cof", pending: 0, failed: {} });

    const { db, store } = await runningStore("0015:cof");
    db.state = state("0015:cof");
    let st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, false);
    assert.equal(st.continueOnFailure, true);
    assert.deepEqual(db.callsOf("embedder_state_read")[0].params, [null], "running loops count against their own model");

    db.state = state("0015:nocof");
    st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, true);
    assert.equal(st.continueOnFailure, false);

    db.state = state(null);
    st = await store.embedderStatus();
    assert.equal(st.workflowUpgradeRequired, true, "loops from before 0015 recorded no version");
    assert.equal("continueOnFailure" in st, false);

    await store.stopEmbedder();
    db.state = state("0015:cof");
    db.calls.length = 0;
    st = await store.embedderStatus();
    assert.equal("workflowUpgradeRequired" in st, false, "stopped loops have no generation to report");
    assert.equal("continueOnFailure" in st, false);
    assert.deepEqual(db.callsOf("embedder_state_read")[0].params, [EMBED.model],
        "stopped loops count pending against the model the next start would use");
});
