/**
 * Migration 0088 (workflow), the Workflow schema migration (0089 then renames its owner-side objects), on PostgreSQL:
 * - A fresh create records 0088 once, and its steps run again change nothing (the catalog snapshot of
 *   helpers/schema-snapshot.js: relations, ordered live columns, constraints, indexes, functions, triggers, views,
 *   sequences, types, policies, comments, privileges and seeded rows).
 * - The lookups by parent_session_id (the chat-ended and deletion triggers, the child budget) use its index.
 * - Review DS2-004: a concurrent build that failed leaves an invalid index. A run again takes no lock on sessions until
 *   its drop of that leftover, which a transaction holding sessions makes fail fast (lock_timeout 5 s) with 0088
 *   unrecorded; once nothing blocks, the retry rebuilds the index valid and records 0088 once.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { defaultRootIdentity } from "../helpers/root-identity-sql.mjs";
import { schemaSnapshot, snapshotDifferences } from "../helpers/schema-snapshot.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { childBudgetCountSql } from "../../src/child-budget.ts";
import { workflowMigration } from "../../src/migrations/workflow-0088.ts";
import { runMigrations } from "../../src/pg-migrator.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 240_000;
const CMS_LOCK_SEED = 0x63_6D_73;

describe("migration 0088: the Workflow schema in one migration", () => {
    it("a fresh create records 0088 once, and a run again changes nothing", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const pool = new pg.Pool({ connectionString: env.store, max: 1 });
        const tag = randomUUID().replace(/-/g, "").slice(0, 12);
        const fresh = `wf0088_${tag}_fresh`;
        const query = (sql, params) => pool.query(sql, params);
        try {
            // Through 0088 only: migration 0089 then renames what 0088 made (workflow-migration-0089.test.js).
            const through0088 = CMS_MIGRATIONS(fresh).filter(item => item.version <= "0088");
            await runMigrations(pool, fresh, through0088, CMS_LOCK_SEED);

            const before = await schemaSnapshot(query, fresh);
            // Not vacuous: the Workflow tables, functions and both triggers on sessions are there.
            expect(before.relations.filter(relation => relation.relkind === "r" && relation.relname.startsWith("workflow_"))).toHaveLength(23);
            expect(before.triggers.filter(trigger => trigger.relname === "sessions").map(trigger => trigger.tgname))
                .toEqual(["workflow_chat_ended", "workflow_session_deleted"]);
            expect(before.indexes.find(index => index.index === "idx_<schema>_sessions_parent")).toMatchObject({ table: "sessions", indisvalid: true });

            const ledger = await pool.query(`SELECT version, name FROM "${fresh}".schema_migrations WHERE version > '0087' ORDER BY version`);
            expect(ledger.rows).toEqual([{ version: "0088", name: "workflow" }]);
            for (const step of workflowMigration(fresh)) await pool.query(step);
            await runMigrations(pool, fresh, through0088, CMS_LOCK_SEED);
            expect(snapshotDifferences(before, await schemaSnapshot(query, fresh))).toEqual({});
            expect((await pool.query(`SELECT count(*)::int AS n FROM "${fresh}".schema_migrations WHERE version > '0087'`)).rows[0].n).toBe(1);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${fresh}" CASCADE`).catch(() => {});
            await pool.end();
        }
    });

    it("the trigger lookups and the child budget count by parent_session_id use its index", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const direct = new pg.Pool({ connectionString: env.store, max: 1 });
        const s = `"${env.cmsSchema}"`;
        const index = `idx_${env.cmsSchema}_sessions_parent`;
        try {
            // 20,000 sessions under 500 parents; the chat of interest has 40 children, 10 of them Workflows.
            // The parents first, as live roots: a child inherits its identity from its parent.
            await direct.query(`INSERT INTO ${s}.sessions (session_id, state) SELECT 'parent-' || p, 'running'
                  FROM generate_series(0, 499) AS p CROSS JOIN LATERAL ${defaultRootIdentity("('parent-' || p)")}`);
            await direct.query(`INSERT INTO ${s}.sessions (session_id, parent_session_id, session_kind, state)
                SELECT 'child-' || g, 'parent-' || (g % 500), CASE WHEN g % 4 = 0 THEN 'workflow' ELSE 'agent' END, 'running'
                  FROM generate_series(1, 20000) AS g`);
            await direct.query(`ANALYZE ${s}.sessions`);
            const plan = async sql => (await direct.query(`EXPLAIN ${sql}`)).rows.map(row => row["QUERY PLAN"]).join("\n");
            // The chat-ended trigger's lookup: a chat's live Workflow sessions.
            const triggerLookup = await plan(`SELECT session_id FROM ${s}.sessions
                WHERE parent_session_id = 'parent-7' AND session_kind = 'workflow' AND deleted_at IS NULL FOR UPDATE`);
            expect(triggerLookup).toContain(index);
            expect(triggerLookup).not.toMatch(/Seq Scan on sessions/);
            // The shared child budget's count (spawn_agent and a Workflow's Start).
            const budget = await plan(childBudgetCountSql(s).replace("$1", "'parent-7'").replace("$2", "'none'"));
            expect(budget).toContain(index);
            expect(budget).not.toMatch(/Seq Scan on sessions c\b/);
        } finally {
            await direct.end();
            await catalog.close();
        }
    });

    it("an invalid leftover index: a blocked drop fails fast and 0088 stays unrecorded; the retry rebuilds it valid", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const direct = new pg.Pool({ connectionString: env.store, max: 3 });
        // A schema at 0088 (0089 renames what 0088 made, so 0088's steps run again only before it).
        const schema = `wf0088_${randomUUID().replace(/-/g, "").slice(0, 12)}_leftover`;
        await runMigrations(direct, schema, CMS_MIGRATIONS(schema).filter(item => item.version <= "0088"), CMS_LOCK_SEED);
        const s = `"${schema}"`;
        const index = `idx_${schema}_sessions_parent`;
        const entry = CMS_MIGRATIONS(schema).find(item => item.version === "0088");
        const state = async () => (await direct.query(`SELECT i.indisvalid AS valid, i.indisunique AS unique FROM pg_index i
            JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
            [schema, index])).rows;
        const recorded = async () => (await direct.query(`SELECT count(*)::int AS n FROM ${s}.schema_migrations WHERE version = '0088'`)).rows[0].n;
        const blocker = await direct.connect();
        try {
            // A failed concurrent build: a unique build over duplicate parents fails and leaves the index invalid; 0088 unrecorded.
            await direct.query(`DROP INDEX ${s}.${index}`);
            await direct.query(`DELETE FROM ${s}.schema_migrations WHERE version = '0088'`);
            await direct.query(`INSERT INTO ${s}.sessions (session_id, parent_session_id) VALUES ('dup-1', 'dup-parent'), ('dup-2', 'dup-parent')`);
            await expect(direct.query(`CREATE UNIQUE INDEX CONCURRENTLY ${index} ON ${s}.sessions(parent_session_id)`)).rejects.toThrow();
            expect(await state()).toEqual([{ valid: false, unique: true }]);

            // A transaction that holds sessions: the first step (everything but the index) runs past it, since it takes no
            // lock on sessions when sessions already has what it adds; the drop fails within its lock timeout.
            await blocker.query("BEGIN");
            await blocker.query(`SELECT 1 FROM ${s}.sessions LIMIT 1`);
            // Bounded here too: a step with no lock timeout would wait on the blocker for ever (then it is let go, so the
            // suite's teardown does not wait on it as well).
            const outcome = await Promise.race([
                runMigrations(direct, schema, [entry], CMS_LOCK_SEED).then(() => "applied", error => error),
                new Promise(resolve => setTimeout(() => resolve("still waiting on the lock after 15 s"), 15_000)),
            ]);
            if (typeof outcome === "string") await blocker.query("ROLLBACK");
            expect(outcome).toMatchObject({ code: "55P03" });
            expect(await recorded()).toBe(0);
            expect(await state()).toEqual([{ valid: false, unique: true }]);

            // Nothing blocks: the retry drops the leftover, builds the index valid and records 0088 once.
            await blocker.query("COMMIT");
            await runMigrations(direct, schema, [entry], CMS_LOCK_SEED);
            expect(await state()).toEqual([{ valid: true, unique: false }]);
            expect(await recorded()).toBe(1);
        } finally {
            await blocker.query("ROLLBACK").catch(() => {});
            blocker.release();
            await direct.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
            await direct.end();
        }
    });
});
