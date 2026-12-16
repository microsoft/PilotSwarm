// Managed embedder under pg_durable (migration 0016): the real loop pair
// embeds through ai.embed, keeps running after an input the model rejects,
// and switches between the http and managed bodies when reconfigured.

import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { makeStore, dropSchemaAndGraph, rawPool, pollUntil } from "../integration/_db.mjs";
import { ALIAS, MODEL, DIM, DENSE_TEXT, managedEmbedding, preflight } from "./_managed.mjs";

// The http side of the mode switch. A reserved .invalid host (RFC 2606) never
// resolves, so the http loop only pauses on a transport error and the
// placeholder key is never sent anywhere.
const PLACEHOLDER_KEY = "managed-live-placeholder";
const httpEndpoint = () => ({
    url: "https://embeddings.invalid/openai/deployments/none/embeddings?api-version=2024-02-01",
    model: MODEL,
    dim: DIM,
    apiKey: PLACEHOLDER_KEY,
});

const SUBJECTS = [
    "query planning", "write-ahead logging", "index bloat", "connection pooling",
    "vector search", "graph traversal", "durable timers", "rate limiting",
];

describe("managed embedder loops (0016, live ai.embed under pg_durable)", () => {
    let store, schema, graph, pool, S;

    beforeAll(async () => {
        await preflight();
        ({ store, schema, graph } = await makeStore({ tag: "mloop", embeddingDim: DIM }));
        pool = rawPool();
        S = `"${schema}"`;
    }, 120_000);
    afterAll(async () => {
        await store?.close();
        await pool?.end();
        if (schema) await dropSchemaAndGraph(schema, graph);
    }, 120_000);

    const vars = async () => {
        const { rows } = await pool.query(
            `SELECT v.suffix, coalesce(df.getvar($1 || v.suffix), '') AS value FROM unnest($2::text[]) AS v(suffix)`,
            [`hz_${schema}_`, ["provider", "url", "key", "alias", "tpm"]]);
        return Object.fromEntries(rows.map((r) => [r.suffix, r.value]));
    };
    const fingerprint = async () => (await pool.query(`SELECT ${S}.embedder_state_fingerprint() AS fp`)).rows[0].fp;
    const batchId = (st) => st.loops?.find((loop) => loop.name === "batch")?.instanceId;
    const embeddedWithModel = async () => (await pool.query(
        `SELECT count(*)::int AS n FROM ${S}.facts
          WHERE embedding IS NOT NULL AND embedding_model = $1 AND vector_dims(embedding) = $2`,
        [MODEL, DIM])).rows[0].n;

    it("the loops embed every fact, mark the two that cannot embed, and keep running", async () => {
        const configured = await store.configureEmbedder(managedEmbedding({ tpmBudget: 30_000 }));
        assert.equal(configured.provider, "managed");
        assert.equal(configured.configError, null);
        assert.equal(configured.check.ok, true);
        const started = await store.startEmbedder({ intervalSeconds: 2, batch: 100 });
        assert.equal(started.running, true);

        const n = 30;
        await store.storeFact([
            ...Array.from({ length: n }, (_, i) => ({
                key: `loop/${i}`,
                value: { text: `Fact ${i} about ${SUBJECTS[i % SUBJECTS.length]} in a durable agent runtime.` },
                shared: true,
            })),
            { key: "loop/oversized", value: { text: "y".repeat(9000) }, shared: true },
            { key: "loop/dense", value: { text: DENSE_TEXT }, shared: true },
        ]);

        const status = await pollUntil(async () => {
            const s = await store.embedderStatus();
            return s.pending === 0 && s.retryQueued === 0 ? s : null;
        }, { timeoutMs: 300_000, everyMs: 2_000, label: "the managed loops to drain the queue" });
        console.log(`  status: ${JSON.stringify({ failed: status.failed, tokens: status.tokensLastMinute, lastError: status.lastError })}`);

        assert.equal(await embeddedWithModel(), n);
        assert.deepEqual(status.failed, { 1001: 2 });
        const { rows: marked } = await pool.query(
            `SELECT key FROM ${S}.facts WHERE last_embed_error = 1001 ORDER BY key`);
        assert.deepEqual(marked.map((r) => r.key), ["loop/dense", "loop/oversized"]);
        assert.equal(status.provider, "managed");
        assert.equal(status.tpmBudget, 30_000);
        assert.equal(status.configError, null);
        assert.equal(status.running, true, "a rejected input does not end either loop");
    });

    it("switching http → managed → http restarts the loops and clears the other mode's vars", async () => {
        await store.configureEmbedder(managedEmbedding());
        const managedStart = await store.startEmbedder({ intervalSeconds: 2, batch: 100 });
        await store.storeFact(SUBJECTS.slice(0, 3).map((subject, i) => ({
            key: `switch/${i}`, value: { text: `Switch-test fact about ${subject}.` }, shared: true,
        })));
        await pollUntil(async () => (await store.embedderStatus()).pending === 0,
            { timeoutMs: 120_000, everyMs: 2_000, label: "the managed loops to embed the switch-test facts" });
        const managedFp = await fingerprint();
        const embedded = await embeddedWithModel();
        assert.ok(embedded >= 3);

        const http = await store.configureEmbedder(httpEndpoint());
        assert.equal(http.running, true);
        assert.notEqual(batchId(http), batchId(managedStart), "the managed loops were replaced");
        const httpFp = await fingerprint();
        assert.notEqual(httpFp, managedFp);
        let v = await vars();
        assert.equal(v.provider, "http");
        assert.ok(v.url.startsWith("https://embeddings.invalid/"));
        assert.equal(v.key, PLACEHOLDER_KEY);
        assert.equal(v.alias, "");
        assert.equal(v.tpm, "");
        const httpStatus = await store.embedderStatus();
        assert.equal(httpStatus.provider, "http");
        assert.equal(httpStatus.configError, null);

        const managed = await store.configureEmbedder(managedEmbedding());
        assert.notEqual(batchId(managed), batchId(http));
        assert.equal(managed.provider, "managed");
        assert.equal(managed.configError, null);
        assert.equal(managed.check.relabelRows, 0, "the http config kept the same model label");
        assert.notEqual(await fingerprint(), httpFp);
        v = await vars();
        assert.deepEqual(v, { provider: "managed", url: "", key: "", alias: ALIAS, tpm: "60000" });
        assert.equal((await store.embedderStatus()).pausedUntil, null, "a pause from the http host does not carry over");

        const back = await store.configureEmbedder(httpEndpoint());
        assert.notEqual(batchId(back), batchId(managed));
        assert.equal(await fingerprint(), httpFp, "the same http config gives the same fingerprint");
        v = await vars();
        assert.equal(v.provider, "http");
        assert.equal(v.key, PLACEHOLDER_KEY);
        assert.equal(v.alias, "");
        assert.equal(v.tpm, "");

        assert.equal(await embeddedWithModel(), embedded, "no vector was dropped or re-embedded by the switches");
        await store.stopEmbedder("managed-live switch test done");
    });
});
