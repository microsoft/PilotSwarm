/**
 * Commit 4 (plan rev 7, correction 3): runtime is verify-only. A worker, client or portal opens the session catalog,
 * the facts store and the duroxide queue only when each has exactly this build's recorded history; an absent schema,
 * an empty, partial, unknown or unreadable history, or pending migrations are refused with a fixed message, and the
 * runtime issues no DDL (the schema and its catalog are unchanged afterwards). A store with an incomplete transition
 * record is refused too, whatever the lock state.
 *
 * Imports only modules that exist before the change, so it fails at the base for the behaviour (runtime migrates).
 * Disposable schemas, plain CREATE SCHEMA. Run: npx vitest run test/local/store-runtime-verify-only.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { FACTS_MIGRATIONS } from "../../src/facts-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { createFactStoreForUrl } from "../../src/facts-store.ts";
import { getDuroxideStorageProvider } from "../../src/storage-providers.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const CMS_SEED = 0x63_6d_73;
const FACTS_SEED = 0x66_61_63;
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);
const created = [];
let pool = null;
const getPool = () => (pool ??= new pg.Pool({ connectionString: getEnv().store, max: 4 }));

afterAll(async () => {
    if (!pool) return;
    for (const schema of created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {});
    await pool.end();
});

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

/** A schema name of this run; `make` creates it (plain CREATE SCHEMA). */
async function schemaName(make = true) {
    const schema = `rvo_${tag()}`;
    created.push(schema);
    if (make) await getPool().query(`CREATE SCHEMA "${schema}"`);
    return schema;
}

/** Everything the runtime could change in a schema: its objects, their versions and its recorded history. */
async function state(schema) {
    const q = async (sql) => (await getPool().query(sql, [schema])).rows;
    const [ns] = await q("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1");
    const [rels] = await q(`SELECT count(*)::int AS n, COALESCE(max(c.xmin::text::bigint), 0)::text AS x
                              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1`);
    const [procs] = await q(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1`);
    let history = null;
    for (const table of ["schema_migrations", "_duroxide_migrations"]) {
        const [present] = await q(`SELECT to_regclass(quote_ident($1) || '.${table}') IS NOT NULL AS p`);
        if (present.p) history = (await getPool().query(`SELECT * FROM "${schema}".${table} ORDER BY 1`)).rows.map((r) => `${r.version}:${r.name}`);
    }
    return { schema: ns.n, rels, procs: procs.n, history };
}

const catalogInit = async (schema) => {
    const catalog = await PgSessionCatalog.create(getEnv().store, schema);
    try { await catalog.initialize(); } finally { await catalog.close?.(); }
};
const factsInit = async (schema) => {
    const store = await createFactStoreForUrl(getEnv().store, schema, { provider: "pg" });
    try { await store.initialize(); } finally { await store.close?.(); }
};
const queueOpen = (schema) => getDuroxideStorageProvider("postgres").createDuroxideProvider({ url: getEnv().store, schema, provider: "postgres" });

const OPENERS = [["session catalog", "cms", catalogInit], ["facts", "facts", factsInit], ["queue", "queue", queueOpen]];
const NOT_INITIALIZED = (label, schema) => new RegExp(`^STORE_NOT_INITIALIZED: the ${label} store ${schema} has no migration history; this process does not create or migrate stores\\.`);

describe("runtime start is verify-only: no store is created or migrated by a worker, client or portal", () => {
    for (const [label, kind, open] of OPENERS) {
        it(`RV1 ${kind}: an absent schema is refused and stays absent`, { timeout: TIMEOUT }, async () => {
            const schema = await schemaName(false);
            const error = await caught(() => open(schema));
            expect(error?.code).toBe("STORE_NOT_INITIALIZED");
            expect(String(error?.message)).toMatch(NOT_INITIALIZED(label, schema));
            expect((await state(schema)).schema).toBe(0);
        });

        it(`RV2 ${kind}: an empty schema, or an empty history table, is refused; nothing is created`, { timeout: TIMEOUT }, async () => {
            const empty = await schemaName();
            const before = await state(empty);
            expect((await caught(() => open(empty)))?.code).toBe("STORE_NOT_INITIALIZED");
            expect(await state(empty)).toEqual(before);
            const emptyHistory = await schemaName();
            const table = kind === "queue" ? "_duroxide_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ)"
                : "schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())";
            await getPool().query(`CREATE TABLE "${emptyHistory}".${table}`);
            const before2 = await state(emptyHistory);
            expect((await caught(() => open(emptyHistory)))?.code).toBe("STORE_NOT_INITIALIZED");
            expect(await state(emptyHistory)).toEqual(before2);
        });
    }

    it("RV3: a partial session catalog or facts history is pending and refused with the pending versions; nothing applied", { timeout: TIMEOUT }, async () => {
        const cms = await schemaName();
        await runMigrations(getPool(), cms, CMS_MIGRATIONS(cms).filter((m) => m.version <= "0050"), CMS_SEED);
        const before = await state(cms);
        const error = await caught(() => catalogInit(cms));
        expect(error?.code).toBe("STORE_MIGRATION_PENDING");
        expect(String(error?.message)).toMatch(new RegExp(`^STORE_MIGRATION_PENDING: the session catalog store ${cms} has pending migrations 0051\\.\\.0116 \\(target store-generation-2\\); this process does not migrate\\. Run the explicit migration\\.$`));
        expect(await state(cms)).toEqual(before);

        const facts = await schemaName();
        const all = FACTS_MIGRATIONS(facts);
        await runMigrations(getPool(), facts, all.slice(0, Math.max(1, all.length - 1)), FACTS_SEED);
        const factsBefore = await state(facts);
        expect((await caught(() => factsInit(facts)))?.code).toBe("STORE_MIGRATION_PENDING");
        expect(await state(facts)).toEqual(factsBefore);
    });

    it("RV4: main's history through 0112 (no identity migration yet) is pending and refused; the store is not upgraded", { timeout: TIMEOUT }, async () => {
        const cms = await schemaName();
        await runMigrations(getPool(), cms, CMS_MIGRATIONS(cms).filter((m) => m.version <= "0112"), CMS_SEED);
        await getPool().query(`SELECT "${cms}".cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL, NULL, 'private')`, ["main-row"]);
        const before = await state(cms);
        const error = await caught(() => catalogInit(cms));
        expect(String(error?.message)).toMatch(/^STORE_MIGRATION_PENDING: .* has pending migrations 0113\.\.0116 /);
        expect(await state(cms)).toEqual(before);
        expect((await getPool().query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'sessions' AND column_name LIKE 'identity%'`, [cms])).rows).toEqual([]);
    });

    it("RV5: an unknown or out-of-order history is refused as invalid; an unreadable one as unreadable", { timeout: TIMEOUT }, async () => {
        const cms = await schemaName();
        await runMigrations(getPool(), cms, CMS_MIGRATIONS(cms).filter((m) => m.version <= "0112"), CMS_SEED);
        await getPool().query(`INSERT INTO "${cms}".schema_migrations (version, name) VALUES ('0999', 'from-elsewhere')`);
        expect(String((await caught(() => catalogInit(cms)))?.message)).toMatch(/^STORE_HISTORY_INVALID: the session catalog store \S+ has a migration history this build does not know \(0999:from-elsewhere\); it is not served\.$/);
        const gap = await schemaName();
        await runMigrations(getPool(), gap, CMS_MIGRATIONS(gap).filter((m) => m.version <= "0112"), CMS_SEED);
        await getPool().query(`DELETE FROM "${gap}".schema_migrations WHERE version = '0050'`);
        expect((await caught(() => catalogInit(gap)))?.code).toBe("STORE_HISTORY_INVALID");
        const unreadable = await schemaName();
        await getPool().query(`CREATE TABLE "${unreadable}".schema_migrations (id INT)`);
        const before = await state(unreadable);
        expect(String((await caught(() => factsInit(unreadable)))?.message)).toMatch(/^STORE_HISTORY_UNREADABLE: the facts store \S+ could not be read \(42703\); it is not served\.$/);
        expect(await state(unreadable)).toEqual(before);
    });

    it("RV5b: a queue with a short, non-empty duroxide history is pending and refused before duroxide connects; nothing is applied", { timeout: TIMEOUT }, async () => {
        const queue = await schemaName();
        await getPool().query(`CREATE TABLE "${queue}"._duroxide_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
        await getPool().query(`INSERT INTO "${queue}"._duroxide_migrations (version, name) VALUES (1, '0001_initial_schema.sql'), (2, '0002_create_stored_procedures.sql')`);
        const before = await state(queue);
        expect(before.history).toEqual(["1:0001_initial_schema.sql", "2:0002_create_stored_procedures.sql"]);
        const error = await caught(() => queueOpen(queue));
        expect(error?.code).toBe("STORE_MIGRATION_PENDING");
        expect(String(error?.message)).toMatch(new RegExp(`^STORE_MIGRATION_PENDING: the queue store ${queue} has pending migrations 3\\.\\.26 \\(target store-generation-2\\); this process does not migrate\\. Run the explicit migration\\.$`));
        expect(await state(queue)).toEqual(before);
    });
});
