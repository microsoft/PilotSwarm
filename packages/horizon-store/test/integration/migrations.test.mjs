// §6 Migrations (MG1–MG6 per 06-provider-test-plan §3): fresh apply with
// catalog assertions, idempotency, advisory-lock concurrency, partial-chain
// resume, trigger semantics at the DB level, unknown-future-version refusal,
// and MG7: upgrade from a populated 0014 store through an interrupted 0016.

import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { HAS_DB, DB_URL, uniqueNames, dropSchemaAndGraph, rawPool } from "./_db.mjs";

describe.skipIf(!HAS_DB)("migrations (MG1–MG7)", () => {
    let pool, api;
    const cleanups = [];

    beforeAll(async () => {
        api = await import("../../dist/src/index.js");
        pool = rawPool();
    });
    afterAll(async () => {
        for (const fn of cleanups.reverse()) await fn().catch(() => {});
        await pool?.end();
    });

    const tokens = (names) => ({ schema: names.schema, graphName: names.graph, embeddingDim: 4 });
    const factMigrations = (names) => api.loadMigrations(tokens(names)).filter((m) => !api.isGraphOwnedMigration(m.version));
    const factMigrationVersions = (names) => factMigrations(names).map((m) => m.version);
    const freshNames = (tag) => {
        const names = uniqueNames(tag);
        cleanups.push(() => dropSchemaAndGraph(names.schema, names.graph));
        return names;
    };

    it("MG1 fresh apply: versions recorded in order; expected objects exist (catalog-level)", async () => {
        const names = freshNames("mg1");
        await api.runMigrations(pool, names.schema, factMigrations(names), api.HORIZON_FACTS_LOCK_SEED);

        const { rows: vers } = await pool.query(
            `SELECT version FROM "${names.schema}".schema_migrations ORDER BY version`);
        assert.deepEqual(vers.map((r) => r.version), factMigrationVersions(names));

        const { rows: cols } = await pool.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'facts'`,
            [names.schema]);
        const colSet = new Set(cols.map((r) => r.column_name));
        for (const c of ["scope_key", "last_crawled_at", "embedding", "embedding_model", "last_embed_error", "search_text",
                         "embed_attempts", "embed_retry_after"]) {
            assert.ok(colSet.has(c), `column ${c} exists`);
        }
        assert.ok(!colSet.has("content_hash"), "content_hash removed from minimal schema");
        assert.ok(!colSet.has("last_embedded_hash"), "last_embedded_hash removed from minimal schema");
        assert.ok(!colSet.has("embedded_at"), "embedded_at removed from minimal schema");
        assert.ok(!colSet.has("last_embed_error_at"), "last_embed_error_at removed from minimal schema");
        assert.ok(!colSet.has("embed_retry_at"), "embed_retry_at removed from minimal schema");

        const { rows: procs } = await pool.query(
            `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1`,
            [names.schema]);
        const procSet = new Set(procs.map((r) => r.proname));
        for (const p of ["facts_store", "facts_read", "facts_delete", "facts_delete_session", "facts_stats",
                         "facts_search_lexical", "facts_search_semantic", "facts_similar",
                         "facts_read_uncrawled", "facts_set_crawled_by_keys", "facts_set_crawled_by_prefix", "facts_like_prefix",
                         "facts_touch", "embedder_workflow",
                         "facts_acl", "embed_error_code", "embed_error_label",
                         "embed_error_class", "embed_retry_after_seconds", "embed_backoff_seconds",
                         "embed_http_prepare", "embed_http_apply", "embed_record_failure", "embed_record_success",
                         "embedder_workflow_version", "embedder_state_fingerprint", "embedder_state_reset",
                         "embedder_state_read", "facts_requeue_embed_failures",
                         "embed_managed_error_code", "embed_managed_tick", "embedder_managed_workflow",
                         "facts_search_semantic_text", "embed_registry_alias", "embedder_managed_check",
                         "embed_managed_dimensions", "embed_managed_superseded", "embedder_supersede_loops"]) {
            assert.ok(procSet.has(p), `proc ${p} exists`);
        }
        for (const p of ["embedder_state_reset", "embedder_state_read", "embedder_workflow",
                         "embed_managed_tick", "embed_managed_superseded"]) {
            assert.equal(procs.filter((r) => r.proname === p).length, 1, `${p} is replaced in place: one signature`);
        }
        const { rows: stateRows } = await pool.query(`SELECT id FROM "${names.schema}".embedder_state`);
        assert.deepEqual(stateRows.map((r) => r.id), [1], "embedder_state is a seeded singleton");
        const { rows: stateCols } = await pool.query(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'embedder_state'`,
            [names.schema]);
        assert.ok(stateCols.some((r) => r.column_name === "config_error"), "embedder_state records a managed config error");
        const { rows: ledger } = await pool.query(
            `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'embedder_token_usage'`,
            [names.schema]);
        assert.equal(ledger.length, 1, "the managed token ledger exists");
        assert.ok(!procSet.has("facts_embedding_failures"), "embedding failure state is internal, not a public proc");
        assert.ok(!procSet.has("facts_store_batch"), "batch mode is part of facts_store, not a separate proc");
        assert.ok(!procSet.has("facts_delete_pattern"), "pattern mode is part of facts_delete, not a separate proc");
        assert.ok(!procSet.has("embedder_batch_workflow"), "batch is an embedder_workflow mode, not a separate proc");
        assert.ok(!procSet.has("embedder_retry_workflow"), "retry is an embedder_workflow mode, not a separate proc");

        const { rows: trig } = await pool.query(
            `SELECT tgname FROM pg_trigger tr JOIN pg_class c ON c.oid = tr.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT tr.tgisinternal`,
            [names.schema]);
        assert.ok(trig.some((r) => r.tgname === "facts_touch"), "facts_touch trigger installed");

        const { rows: g } = await pool.query(`SELECT 1 FROM ag_catalog.ag_graph WHERE name = $1`, [names.graph]);
        assert.equal(g.length, 0, "facts migrations do not create the AGE graph");

        const { rows: idx } = await pool.query(
            `SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [names.schema]);
        assert.ok(idx.some((r) => r.indexname === "idx_facts_embedding"), "ANN index exists");
        assert.ok(idx.some((r) => r.indexname === "idx_facts_lexical"), "BM25 index exists");
        assert.ok(idx.some((r) => r.indexname === "idx_facts_embed_retry"), "retry-lane index exists");
        assert.ok(idx.some((r) => r.indexname === "idx_embedder_token_usage_at"), "token-ledger index exists");
    });

    it("MG2 idempotent re-run is a no-op", async () => {
        const names = freshNames("mg2");
        const migs = factMigrations(names);
        await api.runMigrations(pool, names.schema, migs, api.HORIZON_FACTS_LOCK_SEED);
        const { rows: before } = await pool.query(
            `SELECT version, applied_at FROM "${names.schema}".schema_migrations ORDER BY version`);
        await api.runMigrations(pool, names.schema, migs, api.HORIZON_FACTS_LOCK_SEED);
        const { rows: after } = await pool.query(
            `SELECT version, applied_at FROM "${names.schema}".schema_migrations ORDER BY version`);
        assert.deepEqual(after, before, "version rows unchanged (incl. applied_at)");
    });

    it("MG3 two concurrent initializers don't corrupt the schema (advisory lock)", async () => {
        const names = freshNames("mg3");
        const mk = () => api.HorizonDBFactStore.create({
            connectionString: DB_URL, schema: names.schema, graphName: names.graph, embeddingDim: 4 });
        const [s1, s2] = await Promise.all([mk(), mk()]);
        await Promise.all([s1.initialize(), s2.initialize()]);
        await s1.close(); await s2.close();
        const { rows } = await pool.query(
            `SELECT version FROM "${names.schema}".schema_migrations ORDER BY version`);
        // The FACT provider runs all non-graph-owned migrations; 0003 (AGE
        // bootstrap) and 0013 (graph namespace registry) belong to
        // HorizonDBGraphStore and are not recorded in the facts schema.
        assert.deepEqual(rows.map((r) => r.version),
            factMigrationVersions(names),
            "facts store records exactly the non-graph-owned migrations");
    });

    it("MG4 partial-chain resume: only the missing tail is applied", async () => {
        const names = freshNames("mg4");
        const migs = factMigrations(names);
        await api.runMigrations(pool, names.schema, migs.slice(0, 3), api.HORIZON_FACTS_LOCK_SEED);
        await api.runMigrations(pool, names.schema, migs, api.HORIZON_FACTS_LOCK_SEED);
        const { rows } = await pool.query(
            `SELECT version FROM "${names.schema}".schema_migrations ORDER BY version`);
        assert.deepEqual(rows.map((r) => r.version), migs.map((m) => m.version));
    });

    it("MG5 trigger semantics (direct SQL probes)", async () => {
        const names = freshNames("mg5");
        await api.runMigrations(pool, names.schema, factMigrations(names), api.HORIZON_FACTS_LOCK_SEED);
        const T = `"${names.schema}".facts`;

        await pool.query(
            `INSERT INTO ${T} (scope_key, key, value, shared, transient) VALUES ('shared:k/1', 'k/1', '{"text":"v1"}', true, false)`);
        let { rows } = await pool.query(`SELECT last_crawled_at FROM ${T} WHERE scope_key = 'shared:k/1'`);
        assert.equal(rows[0].last_crawled_at, null, "new row is uncrawled");

        await pool.query(`UPDATE ${T} SET last_crawled_at = now(), embedding = '[1,0,0,0]'::vector, embedding_model = 'seeded-4', last_embed_error = 1001,
                                          embed_attempts = 3, embed_retry_after = now() + interval '1 hour' WHERE scope_key = 'shared:k/1'`);
        await pool.query(`UPDATE ${T} SET value = '{"text":"v2"}' WHERE scope_key = 'shared:k/1'`);
        ({ rows } = await pool.query(`SELECT last_crawled_at, embedding IS NULL AS embedding_cleared, embedding_model, last_embed_error,
                                             embed_attempts, embed_retry_after FROM ${T} WHERE scope_key = 'shared:k/1'`));
        assert.equal(rows[0].last_crawled_at, null, "content change resets crawl stamp");
        assert.equal(rows[0].embedding_cleared, true, "content change clears stale embedding");
        assert.equal(rows[0].embedding_model, null, "content change clears embedding model");
        assert.equal(rows[0].last_embed_error, null, "content change clears terminal embedding error");
        assert.equal(rows[0].embed_attempts, 0, "content change resets retry attempts");
        assert.equal(rows[0].embed_retry_after, null, "content change clears the retry time");

        await pool.query(`UPDATE ${T} SET last_crawled_at = now() WHERE scope_key = 'shared:k/1'`);
        await pool.query(`UPDATE ${T} SET value = '{"text":"v2"}' WHERE scope_key = 'shared:k/1'`); // identical
        ({ rows } = await pool.query(`SELECT last_crawled_at FROM ${T} WHERE scope_key = 'shared:k/1'`));
        assert.notEqual(rows[0].last_crawled_at, null, "identical-content write keeps the stamp");

        // CHECK constraint parity (B14): shared+transient rejected.
        await assert.rejects(() => pool.query(
            `INSERT INTO ${T} (scope_key, key, value, shared, transient) VALUES ('shared:k/bad', 'k/bad', '{}', true, true)`));
    });

    it("MG6 unknown future version → refuses loudly, never repairs", async () => {
        const names = freshNames("mg6");
        const migs = factMigrations(names);
        await api.runMigrations(pool, names.schema, migs, api.HORIZON_FACTS_LOCK_SEED);
        await pool.query(
            `INSERT INTO "${names.schema}".schema_migrations (version, name) VALUES ('9999', 'from_the_future')`);
        await assert.rejects(
            () => api.runMigrations(pool, names.schema, migs, api.HORIZON_FACTS_LOCK_SEED),
            /9999.*newer deployment|newer deployment.*9999/s);
    });

    it("MG7 upgrade from a populated 0014 store: a failed 0016 rolls back whole, and the next start finishes with facts, vectors and retries intact", async () => {
        const names = freshNames("mg7");
        const migs = factMigrations(names);
        const through = (v) => migs.filter((m) => m.version <= v);
        const versions = async () => (await pool.query(
            `SELECT version FROM "${names.schema}".schema_migrations ORDER BY version`)).rows.map((r) => r.version);
        const T = `"${names.schema}".facts`;

        await api.runMigrations(pool, names.schema, through("0014"), api.HORIZON_FACTS_LOCK_SEED);
        await pool.query(
            `INSERT INTO ${T} (scope_key, key, value, shared, transient) VALUES
               ('shared:up/embedded', 'up/embedded', '{"text":"a"}', true, false),
               ('shared:up/pending',  'up/pending',  '{"text":"b"}', true, false),
               ('shared:up/retry',    'up/retry',    '{"text":"c"}', true, false),
               ('shared:up/terminal', 'up/terminal', '{"text":"d"}', true, false)`);
        await pool.query(`UPDATE ${T} SET embedding = '[1,0,0,0]'::vector, embedding_model = 'text-embedding-3-small' WHERE key = 'up/embedded'`);
        await pool.query(`UPDATE ${T} SET last_embed_error = -1 WHERE key = 'up/retry'`);
        await pool.query(`UPDATE ${T} SET last_embed_error = 1001 WHERE key = 'up/terminal'`);
        const snapshot = async () => (await pool.query(
            `SELECT key, value, etag, embedding::text AS embedding, embedding_model, last_embed_error FROM ${T} ORDER BY key`)).rows;
        const before = await snapshot();

        // The deployment stops while 0016 runs: its transaction rolls back whole.
        const m16 = migs.find((m) => m.version === "0016");
        await assert.rejects(
            () => api.runMigrations(pool, names.schema,
                [...through("0015"), { ...m16, sql: `${m16.sql}\nSELECT 1 / 0;` }], api.HORIZON_FACTS_LOCK_SEED),
            /division by zero/);
        assert.deepEqual(await versions(), through("0015").map((m) => m.version), "0015 is recorded, 0016 is not");
        const { rows: left } = await pool.query(
            `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = 'embed_managed_tick'
             UNION ALL
             SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'embedder_state' AND column_name = 'workflow_generation'`,
            [names.schema]);
        assert.equal(left.length, 0, "no 0016 object survives the rollback");
        assert.deepEqual(await snapshot(), before, "0015 leaves the existing facts as they were");

        // The next start of this build finishes the upgrade.
        const store = await api.HorizonDBFactStore.create({
            connectionString: DB_URL, schema: names.schema, graphName: names.graph, embeddingDim: 4 });
        try {
            await store.initialize();
            assert.deepEqual(await versions(), factMigrationVersions(names), "the restart applies 0016");
            assert.deepEqual(await snapshot(), before, "facts, vectors and failure states survive the upgrade");
            const { rows: retry } = await pool.query(`SELECT embed_attempts, embed_retry_after FROM ${T} WHERE key = 'up/retry'`);
            assert.deepEqual(retry[0], { embed_attempts: 0, embed_retry_after: null }, "the queued retry is due at once");
            const { count } = await store.readFacts({ keyPattern: "up/%" }, { unrestricted: true });
            assert.equal(count, 4, "the upgraded store reads the old facts");
            await store.storeFact({ key: "up/new", value: { text: "e" }, shared: true, agentId: "mg7" });
            const { rows: fresh } = await pool.query(`SELECT embedding, last_embed_error FROM ${T} WHERE key = 'up/new'`);
            assert.deepEqual(fresh[0], { embedding: null, last_embed_error: null }, "a new fact waits for the embedder");
            assert.deepEqual(await store.requeueEmbedFailures({ codes: [1001] }), { requeued: 1 }, "a 0014 terminal failure can be requeued");
        } finally {
            await store.close();
        }
    });
});
