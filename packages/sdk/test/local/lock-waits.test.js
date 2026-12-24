/**
 * helpers/lock-waits.mjs: which waits a test may count as its own.
 *
 * A CREATE INDEX CONCURRENTLY of another file waits for the transaction that a
 * test holds open. That wait is forced here first, then the test's own one.
 *
 * In a full run the build waits for each open snapshot, one after the other, so
 * it can stand behind another file's for a long time. Before that it waits for
 * the transactions that wrote to its own table. That is the same kind of wait,
 * and here only the test's own transaction is one of them.
 *
 * Run: npx vitest run test/local/lock-waits.test.js
 */
import pg from "pg";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { WAITS_ON_LOCK_OF_1 } from "../helpers/lock-waits.mjs";

const getEnv = useSuiteEnv(import.meta.url);

describe("waits for a lock that the test holds", () => {
    it("does not count an index build of another file, and counts the statement that needs the row", { timeout: 60_000 }, async () => {
        const env = getEnv();
        const pool = new pg.Pool({ connectionString: env.store, max: 5 });
        const [holder, builder, contender] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
        const pidOf = async (client) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const [holderPid, builderPid, contenderPid] = await Promise.all([holder, builder, contender].map(pidOf));
        const waiters = async (condition) => (await pool.query(`SELECT pid FROM pg_stat_activity WHERE ${condition} ORDER BY pid`, [holderPid])).rows.map((row) => row.pid);
        const blockedByHolder = "$1 = ANY(pg_blocking_pids(pid))";
        const schema = `"${env.cmsSchema}_locks"`;
        let building = Promise.resolve();
        let updating = Promise.resolve();
        try {
            await pool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.mine (id int); INSERT INTO ${schema}.mine VALUES (1); CREATE TABLE ${schema}.other_file (id int)`);
            await holder.query(`BEGIN; INSERT INTO ${schema}.other_file VALUES (1); SELECT id FROM ${schema}.mine FOR UPDATE`);

            building = builder.query(`CREATE INDEX CONCURRENTLY ON ${schema}.other_file (id)`).catch((error) => error);
            await expect.poll(() => waiters(blockedByHolder), { timeout: 15_000 }).toContain(builderPid);
            expect(await waiters(WAITS_ON_LOCK_OF_1)).toEqual([]);

            updating = contender.query(`UPDATE ${schema}.mine SET id = 2`);
            await expect.poll(() => waiters(WAITS_ON_LOCK_OF_1), { timeout: 15_000 }).toEqual([contenderPid]);
        } finally {
            await holder.query("ROLLBACK");
            // The rest of the build can wait for older snapshots of other files. It is not needed.
            await pool.query("SELECT pg_cancel_backend($1)", [builderPid]);
            await Promise.all([building, updating]);
            await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            for (const client of [holder, builder, contender]) client.release();
            await pool.end();
        }
    });
});
