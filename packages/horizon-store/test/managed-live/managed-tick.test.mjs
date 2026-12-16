// Managed embedder tick (migration 0016) against live ai.embed.
//
// Each test calls embed_managed_tick directly, one df.sql step at a time, so
// every outcome is checked without waiting on a durable loop. managed-loops
// runs the same tick under pg_durable.

import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { makeStore, dropSchemaAndGraph, rawPool, aclOf } from "../integration/_db.mjs";
import {
    ALIAS, MODEL, DIM, DIM_ARG, BAD_ALIAS, DENSE_TEXT, UNDERCOUNTED_TEXT, managedEmbedding, preflight,
} from "./_managed.mjs";

const TOPICS = [
    ["topics/vacuum", "Tune autovacuum thresholds so the planner keeps fresh table statistics."],
    ["topics/cake", "Bake a chocolate cake: cream butter and sugar, fold in cocoa and flour, bake at 180C."],
    ["topics/k8s", "Kubernetes schedules pods onto nodes that satisfy their CPU and memory requests."],
    ["topics/tide", "Spring tides happen when the sun and the moon line up with the earth."],
];

describe("managed embedder tick (0016, live ai.embed)", () => {
    let store, schema, graph, pool, S;

    beforeAll(async () => {
        await preflight();
        ({ store, schema, graph } = await makeStore({ tag: "mtick", embeddingDim: DIM }));
        pool = rawPool();
        S = `"${schema}"`;
    }, 120_000);
    afterAll(async () => {
        await store?.close();
        await pool?.end();
        if (schema) await dropSchemaAndGraph(schema, graph);
    }, 120_000);

    beforeEach(async () => {
        await pool.query(`DELETE FROM ${S}.facts`);
        await pool.query(`DELETE FROM ${S}.embedder_token_usage`);
        await pool.query(`SELECT ${S}.embedder_state_reset(NULL)`);
        await pool.query(
            `UPDATE ${S}.embedder_state
                SET last_error_code = NULL, last_error_at = NULL, last_error_detail = NULL, last_success_at = NULL
              WHERE id = 1`);
    });

    const seed = (facts) => store.storeFact(facts.map(([key, text]) => ({ key, value: { text }, shared: true })));
    const tick = async (lane = "batch", { alias = ALIAS, budget = 60_000, items = 100 } = {}) => (await pool.query(
        `SELECT ${S}.embed_managed_tick($1, $2, $3, $4, 16000, $5, $6) AS r`,
        [lane, alias, MODEL, DIM, items, budget])).rows[0].r;
    const drain = async (max = 12, opts = {}) => {
        const results = [];
        for (let i = 0; i < max; i++) {
            const r = await tick("batch", opts);
            results.push(r);
            if (r.skipped === "idle") return results;
        }
        assert.fail(`the batch lane still had work after ${max} ticks: ${JSON.stringify(results)}`);
    };
    const rows = async () => (await pool.query(
        `SELECT key, embedding IS NOT NULL AS embedded, vector_dims(embedding) AS dims,
                embedding_model, last_embed_error
           FROM ${S}.facts ORDER BY id`)).rows;
    const state = async () => (await pool.query(
        `SELECT *, coalesce(paused_until > clock_timestamp(), false) AS paused
           FROM ${S}.embedder_state WHERE id = 1`)).rows[0];
    const brief = (r) => r.skipped ?? `${r.picked}/${r.stored}/${r.code ?? "ok"}`;

    it("classifier: the errors ai.embed raises today map to the intended codes", async () => {
        const failure = async (input, alias) => {
            try {
                await pool.query(`SELECT * FROM ai.embed($1::text[], model => $2, retry_attempts => 1)`, [input, alias]);
            } catch (err) {
                const { rows: r } = await pool.query(
                    `SELECT ${S}.embed_managed_error_code($1, $2) AS code`, [err.code, err.message]);
                return { code: r[0].code, state: err.code, message: err.message };
            }
            assert.fail(`ai.embed accepted ${JSON.stringify(input).slice(0, 60)} with alias ${alias}`);
        };
        // The tick never sends empty or NULL items (a fact's key and value are
        // NOT NULL), but the classifier must still read these as input errors.
        const cases = [
            ["unknown alias", ["pilotswarm"], BAD_ALIAS, 1404],
            ["empty string", [""], ALIAS, 1400],
            ["NULL item", ["pilotswarm", null], ALIAS, 1400],
            ["empty array", [], ALIAS, 1400],
            ["over the token limit", [DENSE_TEXT], ALIAS, 1001],
        ];
        for (const [label, input, alias, code] of cases) {
            const f = await failure(input, alias);
            console.log(`  ${label}: ${f.state} ${f.message.slice(0, 120)} -> ${f.code}`);
            assert.equal(f.code, code, `${label}: ${f.state} ${f.message}`);
        }
    });

    it("one call stores each fact's own vector with the model label and records its tokens", async () => {
        await seed(TOPICS);
        const r = await tick();
        console.log(`  tick: ${JSON.stringify(r)}`);
        assert.equal(r.code, null);
        assert.equal(r.picked, TOPICS.length);
        assert.equal(r.stored, TOPICS.length);
        assert.ok(r.tokens > 0);
        for (const row of await rows()) {
            assert.equal(row.embedded, true, row.key);
            assert.equal(row.dims, DIM, row.key);
            assert.equal(row.embedding_model, MODEL, row.key);
            assert.equal(row.last_embed_error, null, row.key);
        }

        // WITH ORDINALITY kept the order: each stored vector is nearest to a
        // fresh embedding of its own text.
        const { rows: cmp } = await pool.query(
            `WITH f AS (
                 SELECT key, embedding, row_number() OVER (ORDER BY id) AS ord,
                        coalesce(key, '') || E'\\n' || coalesce(value::text, '') AS txt
                   FROM ${S}.facts),
             e AS (
                 SELECT x.embedding::vector AS v, x.ord
                   FROM ai.embed((SELECT array_agg(txt ORDER BY ord) FROM f),
                                 model => $1, dimensions => $2::int, retry_attempts => 1)
                        WITH ORDINALITY AS x(embedding, ord))
             SELECT f.key, f.ord,
                    (SELECT e.ord FROM e ORDER BY f.embedding <=> e.v LIMIT 1) AS nearest
               FROM f ORDER BY f.ord`,
            [ALIAS, DIM_ARG]);
        for (const c of cmp) assert.equal(Number(c.nearest), Number(c.ord), `${c.key} is stored on its own row`);

        const { rows: [ledger] } = await pool.query(
            `SELECT count(*)::int AS n, coalesce(sum(tokens), 0)::int AS t FROM ${S}.embedder_token_usage`);
        assert.deepEqual(ledger, { n: 1, t: r.tokens });
        assert.equal((await store.embedderStatus()).tokensLastMinute, r.tokens);
        assert.equal((await tick()).skipped, "idle");
    });

    it("over 8000 characters is marked 1001 without a call; a fact the model rejects is split out and marked 1001", async () => {
        await seed([
            ["mix/a", "Logical replication slots retain WAL until a subscriber confirms it."],
            ["mix/b", "A bloom filter answers set membership with false positives but no false negatives."],
            ["mix/oversized", "x".repeat(9000)],
            ["mix/c", "Raft elects a leader with randomized election timeouts."],
            ["mix/dense", DENSE_TEXT],
            ["mix/d", "A sourdough starter needs regular feeding to stay active."],
        ]);
        const { rows: [len] } = await pool.query(
            `SELECT char_length(key || E'\\n' || value::text) AS n FROM ${S}.facts WHERE key = 'mix/dense'`);
        assert.ok(Number(len.n) <= 8000, `the dense fact (${len.n} chars) must pass the character guard`);

        // Each failed split is charged its whole estimate, about 62k tokens in
        // all here, so one minute's default budget would stop the drain. The
        // budget has its own test below.
        const results = await drain(12, { budget: 1_000_000 });
        console.log(`  ticks: ${results.map(brief).join(" ")}`);
        assert.equal(results[0].marked, 1, "the oversized fact is marked before the first call");
        assert.equal(results[0].code, 1001, "the first call includes the dense fact and fails as a whole");

        const byKey = Object.fromEntries((await rows()).map((r) => [r.key, r]));
        assert.equal(byKey["mix/oversized"].last_embed_error, 1001);
        assert.equal(byKey["mix/dense"].last_embed_error, 1001);
        for (const key of ["mix/a", "mix/b", "mix/c", "mix/d"]) {
            assert.equal(byKey[key].embedded, true, key);
            assert.equal(byKey[key].last_embed_error, null, key);
        }
        assert.equal((await state()).paused, false, "an input error does not pause the embedder");
    });

    it("a fact the estimate undercounts is rejected alone, marked 1001 and charged the model's 8192-token limit", async () => {
        await seed([["dense/undercounted", UNDERCOUNTED_TEXT]]);
        const { rows: [est] } = await pool.query(
            `SELECT char_length(t) AS chars, ceil(octet_length(t) / 2.0)::int AS tokens
               FROM (SELECT key || E'\\n' || value::text AS t FROM ${S}.facts) x`);
        assert.ok(est.chars <= 8000 && est.tokens < 8192, `the estimate ${JSON.stringify(est)} must pass both guards`);

        const r = await tick();
        console.log(`  tick: ${JSON.stringify(r)}`);
        assert.deepEqual([r.picked, r.stored, r.code], [1, 0, 1001]);
        assert.equal(r.tokens, est.tokens, "the tick reports its estimate");
        const { rows: charged } = await pool.query(`SELECT tokens FROM ${S}.embedder_token_usage`);
        assert.deepEqual(charged.map((x) => x.tokens), [8192], "the ledger is charged the model's input limit instead");
        assert.equal((await rows())[0].last_embed_error, 1001);
        assert.equal((await state()).paused, false);
    });

    it("an unknown alias pauses the embedder as 1404, sets configError and leaves the facts pending", async () => {
        await seed(TOPICS.slice(0, 2));
        const configured = await store.configureEmbedder(managedEmbedding({ alias: BAD_ALIAS }));
        assert.equal(configured.provider, "managed");
        if (configured.check.aliasRegistered !== null) {
            assert.equal(configured.check.aliasRegistered, false);
            assert.match(configured.configError ?? "", /not registered/);
        }

        const r = await tick("batch", { alias: BAD_ALIAS });
        console.log(`  tick: ${JSON.stringify(r)}`);
        assert.equal(r.code, 1404);
        assert.equal(r.stored, 0);
        const st = await state();
        assert.equal(st.paused, true);
        assert.equal(st.last_error_code, 1404);
        assert.match(st.config_error ?? "", /42704/);

        const status = await store.embedderStatus();
        assert.equal(status.lastError?.code, 1404);
        assert.ok(status.configError, "embedderStatus reports the configuration error");
        assert.ok(status.pausedUntil);
        assert.equal(status.pending, 2, "the facts stay pending, not failed");
        assert.deepEqual(status.failed, {});
        assert.equal((await tick()).skipped, "paused");

        await pool.query(`UPDATE ${S}.embedder_state SET paused_until = NULL WHERE id = 1`);
        const ok = await tick();
        assert.equal(ok.stored, 2);
        assert.equal((await state()).config_error, null, "a stored batch clears configError");
    });

    it("token budget: a spent minute skips without a call; a tiny budget still embeds one fact", async () => {
        await seed(TOPICS.slice(0, 3));
        await pool.query(`INSERT INTO ${S}.embedder_token_usage (tokens) VALUES (60000)`);
        const spent = await tick();
        assert.equal(spent.skipped, "budget");
        assert.equal(Number(spent.tokensLastMinute), 60_000);
        assert.equal((await rows()).filter((r) => r.embedded).length, 0);

        await pool.query(`DELETE FROM ${S}.embedder_token_usage`);
        const first = await tick("batch", { budget: 1 });
        assert.equal(first.picked, 1, "the first fact is taken even when it alone exceeds the budget");
        assert.equal(first.stored, 1);
        const second = await tick("batch", { budget: 1 });
        assert.equal(second.skipped, "budget");
        assert.equal((await rows()).filter((r) => r.embedded).length, 1);
        assert.equal((await store.embedderStatus()).tokensLastMinute, first.tokens);
    });

    it("one call takes at most 100 facts, whatever the batch size asks for", async () => {
        await seed(Array.from({ length: 101 }, (_, i) => [`tiny/${String(i).padStart(3, "0")}`, `Tiny fact ${i}.`]));
        const first = await tick("batch", { items: 128 });
        assert.deepEqual([first.picked, first.stored, first.code], [100, 100, null]);
        const second = await tick("batch", { items: 128 });
        assert.deepEqual([second.picked, second.stored, second.code], [1, 1, null]);
        assert.equal((await rows()).filter((r) => r.embedded).length, 101);
        const { rows: [ledger] } = await pool.query(
            `SELECT count(*)::int AS n, sum(tokens)::int AS t FROM ${S}.embedder_token_usage`);
        assert.deepEqual(ledger, { n: 2, t: first.tokens + second.tokens });
    });

    it("retry lane: a spent budget leaves the queue alone; the next tick embeds only the due fact and resets it", async () => {
        await seed([["retry/due", TOPICS[0][1]], ["retry/later", TOPICS[1][1]]]);
        await pool.query(
            `UPDATE ${S}.facts SET last_embed_error = -1, embed_attempts = 2,
                    embed_retry_after = CASE key WHEN 'retry/due' THEN clock_timestamp() - interval '1 second'
                                                 ELSE clock_timestamp() + interval '1 hour' END`);
        const queue = async () => (await pool.query(
            `SELECT key, embedding IS NOT NULL AS embedded, embedding_model, last_embed_error, embed_attempts,
                    embed_retry_after IS NULL AS no_retry_at, embed_retry_after > clock_timestamp() AS later
               FROM ${S}.facts ORDER BY key`)).rows;
        const before = await queue();
        await pool.query(`INSERT INTO ${S}.embedder_token_usage (tokens) VALUES (60000)`);
        assert.equal((await tick("retry")).skipped, "budget");
        assert.deepEqual(await queue(), before, "a budget skip changes no fact");

        await pool.query(`DELETE FROM ${S}.embedder_token_usage`);
        const r = await tick("retry");
        assert.deepEqual([r.picked, r.stored, r.code], [1, 1, null]);
        const [due, later] = await queue();
        assert.deepEqual(due, {
            key: "retry/due", embedded: true, embedding_model: MODEL, last_embed_error: null,
            embed_attempts: 0, no_retry_at: true, later: null,
        });
        assert.deepEqual(later, before[1], "the fact not yet due is untouched");
        assert.equal((await tick("retry")).skipped, "idle");
    });

    it("search: the database embeds the query; an unusable alias serves flagged lexical hits", async () => {
        await seed(TOPICS);
        await drain();
        const configured = await store.configureEmbedder(managedEmbedding(), { verify: true });
        assert.equal(configured.configError, null);
        assert.equal(configured.check.ok, true);
        assert.equal(configured.check.managedEmbedAvailable, true);
        assert.equal(configured.check.verified, true);
        assert.equal(configured.check.columnDim, DIM);
        assert.equal(configured.check.relabelRows, 0);

        const reader = aclOf("managed-live-reader");
        const semantic = await store.searchFacts("how do I make a sweet dessert", { mode: "semantic", limit: 3 }, reader);
        console.log(`  semantic: ${semantic.facts.map((f) => `${f.key}=${f.score.toFixed(3)}`).join(" ")}`);
        assert.equal(semantic.degraded, undefined);
        assert.equal(semantic.facts[0]?.key, "topics/cake");
        const hybrid = await store.searchFacts("chocolate cake", { limit: 3 }, reader);
        assert.equal(hybrid.degraded, undefined);
        assert.equal(hybrid.facts[0]?.key, "topics/cake");

        await store.configureEmbedder(managedEmbedding({ alias: BAD_ALIAS }));
        const fallback = await store.searchFacts("chocolate cake", { limit: 3 }, reader);
        assert.deepEqual(fallback.degraded, { reason: "embedding_failed", effectiveMode: "lexical" });
        assert.equal(fallback.facts[0]?.key, "topics/cake");
        // Within the query-embed cooldown an explicit semantic search is also
        // served lexically rather than throwing.
        const semanticFallback = await store.searchFacts("chocolate cake", { mode: "semantic", limit: 3 }, reader);
        assert.equal(semanticFallback.degraded?.reason, "embedding_failed");
    });
});
