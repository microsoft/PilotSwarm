/**
 * A first install builds its indexes without CONCURRENTLY: such a build waits for every older transaction in the
 * database, and on HorizonDB the built-in pg_durable worker holds one for about 37 seconds at a time. Each test keeps
 * such a transaction open. Everything after the first install (an upgrade, a retry) still builds concurrently.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 300_000; // up to five builds that each wait about 37 s on HorizonDB
const CMS_LOCK_SEED = 0x63_6D_73;
const concurrentBuilds = statements => statements.filter(sql => /INDEX\s+CONCURRENTLY\s+IF/.test(sql));

async function withSchema(body) {
    const store = getEnv().store;
    const schema = `mig_first_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const statements = [];
    const pools = [];
    let limit = "20s";
    /** One worker's pool; its statements are recorded, and none may wait longer than 20 s until allowWaits. */
    const worker = () => {
        const pool = new pg.Pool({ connectionString: store, max: 1 });
        pool.on("connect", client => {
            const query = client.query.bind(client);
            query(`SET statement_timeout = '${limit}'`).catch(() => {});
            client.query = (sql, ...rest) => { statements.push(String(sql?.text ?? sql)); return query(sql, ...rest); };
        });
        pools.push(pool);
        return pool;
    };
    /** From here index builds may wait (see above): no limit, also on the connection the pool opens after a failed query. */
    const allowWaits = pool => { limit = "0"; return pool.query("SET statement_timeout = 0"); };
    const holder = new pg.Client({ connectionString: store });
    await holder.connect();
    try {
        await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1");
        await body({ schema, statements, worker, holder, allowWaits });
    } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await holder.end().catch(() => {});
        await pools[0]?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        await Promise.all(pools.map(pool => pool.end()));
    }
}

const indexes = async (pool, schema) => (await pool.query(
    `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY 1`, [schema])).rows;

describe("migration runner: a first install", () => {
    it("does not wait for another transaction; an upgrade still builds concurrently", { timeout: TIMEOUT }, async () => {
        await withSchema(async ({ schema, statements, worker, holder, allowWaits }) => {
            const pool = worker();
            const migrations = CMS_MIGRATIONS(schema);
            await runMigrations(pool, schema, migrations, CMS_LOCK_SEED);
            expect(concurrentBuilds(statements)).toEqual([]);
            expect((await indexes(pool, schema)).filter(index => !index.valid)).toEqual([]);

            await holder.query("COMMIT");
            await allowWaits(pool);
            const later = { version: "9999", name: "later index",
                steps: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS later_by_state ON "${schema}".sessions (state)`] };
            expect(await runMigrations(pool, schema, [...migrations, later], CMS_LOCK_SEED)).toEqual(["9999"]);
            expect(concurrentBuilds(statements)).toHaveLength(1);
        });
    });

    it("runs once when several workers start together", { timeout: TIMEOUT }, async () => {
        await withSchema(async ({ schema, statements, worker }) => {
            const migrations = CMS_MIGRATIONS(schema);
            const workers = [worker(), worker(), worker(), worker()];
            const applied = await Promise.all(workers.map(pool => runMigrations(pool, schema, migrations, CMS_LOCK_SEED)));
            expect(applied.map(versions => versions.length).sort((a, b) => a - b)).toEqual([0, 0, 0, migrations.length]);
            expect(concurrentBuilds(statements)).toEqual([]);
            expect((await indexes(workers[0], schema)).filter(index => !index.valid)).toEqual([]);
        });
    });

    it("that stopped halfway is finished by a retry, which builds concurrently and replaces an invalid index", { timeout: TIMEOUT }, async () => {
        await withSchema(async ({ schema, statements, worker, holder, allowWaits }) => {
            const pool = worker();
            const migrations = CMS_MIGRATIONS(schema);
            const at = migrations.findIndex(migration => migration.name === "tools_sandbox_cleanup_workflow");
            const buildsIndex = migrations[at].steps.findIndex(step => /sessions_by_system_ref\s+ON/.test(step));
            const stopped = migrations.with(at, { ...migrations[at], steps: migrations[at].steps.with(buildsIndex, "SELECT stopped_here()") });
            await expect(runMigrations(pool, schema, stopped, CMS_LOCK_SEED)).rejects.toThrow(/stopped_here/);
            expect(concurrentBuilds(statements)).toEqual([]);
            await holder.query("COMMIT");
            await allowWaits(pool);

            // A concurrent build that failed leaves an invalid index of that name.
            await pool.query(`INSERT INTO "${schema}".schema_migrations (version, name) VALUES ('x1', 'dup'), ('x2', 'dup')`);
            await expect(pool.query(`CREATE UNIQUE INDEX CONCURRENTLY sessions_by_system_ref ON "${schema}".schema_migrations (name)`)).rejects.toThrow();
            await pool.query(`DELETE FROM "${schema}".schema_migrations WHERE version IN ('x1', 'x2')`);
            expect(await indexes(pool, schema)).toContainEqual({ name: "sessions_by_system_ref", valid: false });

            await runMigrations(pool, schema, migrations, CMS_LOCK_SEED);
            expect(concurrentBuilds(statements).length).toBeGreaterThan(0);
            const after = await indexes(pool, schema);
            expect(after.filter(index => !index.valid)).toEqual([]);
            const { rows } = await pool.query("SELECT tablename FROM pg_indexes WHERE schemaname = $1 AND indexname = 'sessions_by_system_ref'", [schema]);
            expect(rows).toEqual([{ tablename: "sessions" }]);
        });
    });
});
