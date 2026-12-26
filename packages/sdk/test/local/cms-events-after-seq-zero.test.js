/**
 * Integration tests for CMS migration 0110 (session_events_after_seq_zero):
 * - afterSeq = 0 returns the first page (oldest first) on both 3-arg and 4-arg overloads
 * - afterSeq omitted / undefined (and negative) returns the latest page (newest limit, ordered ascending)
 * - forward paging from 0 drains a multi-page session completely from first event to last
 * - 0109 -> 0110 upgrade is idempotent and handles quote-bearing schema names
 */

import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv, ensureTestCatalogSchema } from "../helpers/local-env.js";
import { PgSessionCatalogProvider, PilotSwarmManagementClient } from "../../src/index.ts";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const CMS_LOCK_SEED = 0x63_6D_73;

function qId(ident) {
    return `"${String(ident).replace(/"/g, "\"\"")}"`;
}

async function seedEvents(store, schema, sessionId, count) {
    const client = new pg.Client({ connectionString: store });
    try {
        await client.connect();
        await client.query(
            `INSERT INTO ${qId(schema)}.session_events (session_id, event_type, data, worker_node_id)
             SELECT
               $1,
               CASE WHEN gs % 2 = 0 THEN 'assistant.message' ELSE 'user.message' END,
               jsonb_build_object('ordinal', gs),
               'worker-a'
             FROM generate_series(1, $2::int) AS gs`,
            [sessionId, count],
        );
    } finally {
        await client.end().catch(() => {});
    }
}

describe("CMS migration 0110 — getSessionEvents after_seq = 0 forward paging", () => {
    it("reads a multi-page session from first event to last with forward paging only (unfiltered 3-arg and filtered 4-arg)", async () => {
        const env = getEnv();
        await ensureTestCatalogSchema(env.cmsSchema, { store: env.store });
        const catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });

        try {
            await catalog.initialize();
            await mgmt.start();

            const sessionId = `after-seq-zero-${Date.now()}`;
            await catalog.createSession(sessionId, { model: "gpt-5.4", ...rootBinding() });
            await seedEvents(env.store, env.cmsSchema, sessionId, 100);

            // 1. Unfiltered (3-arg overload): omitted afterSeq returns latest 40 (ordinals 61..100)
            const latestPage = await catalog.getSessionEvents(sessionId, undefined, 40);
            expect(latestPage).toHaveLength(40);
            expect(latestPage.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 40 }, (_, i) => i + 61),
            );

            // Negative afterSeq still falls through to latest page
            const negativePage = await catalog.getSessionEvents(sessionId, -1, 40);
            expect(negativePage.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 40 }, (_, i) => i + 61),
            );

            // 2. Unfiltered (3-arg overload): afterSeq = 0 returns first 40 (ordinals 1..40)
            const firstPage = await catalog.getSessionEvents(sessionId, 0, 40);
            expect(firstPage).toHaveLength(40);
            expect(firstPage.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 40 }, (_, i) => i + 1),
            );

            // 3. Full forward-paging drain from 0 to end through PilotSwarmManagementClient (100 events, limit 40)
            const drained = [];
            let cursor = 0;
            let pages = 0;
            for (;;) {
                const page = await mgmt.getSessionEvents(sessionId, cursor, 40);
                pages += 1;
                if (page.length === 0) break;
                for (let i = 1; i < page.length; i += 1) {
                    expect(page[i].seq).toBeGreaterThan(page[i - 1].seq);
                }
                if (drained.length > 0) {
                    expect(page[0].seq).toBeGreaterThan(drained[drained.length - 1].seq);
                }
                drained.push(...page);
                cursor = page[page.length - 1].seq;
                expect(pages).toBeLessThanOrEqual(5);
            }
            expect(pages).toBe(4); // 40 + 40 + 20 + 0
            expect(drained).toHaveLength(100);
            expect(drained.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 100 }, (_, i) => i + 1),
            );

            // 4. Type-filtered (4-arg overload): 50 user.message rows (odd ordinals 1, 3, ..., 99), limit 20
            const filteredLatest = await catalog.getSessionEvents(sessionId, undefined, 20, ["user.message"]);
            expect(filteredLatest).toHaveLength(20);
            expect(filteredLatest.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 20 }, (_, i) => 61 + i * 2),
            );

            const filteredFirst = await catalog.getSessionEvents(sessionId, 0, 20, ["user.message"]);
            expect(filteredFirst).toHaveLength(20);
            expect(filteredFirst.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 20 }, (_, i) => 1 + i * 2),
            );

            // Full forward-paging drain with eventTypes filter
            const filteredDrained = [];
            let fCursor = 0;
            for (;;) {
                const page = await mgmt.getSessionEvents(sessionId, fCursor, 20, ["user.message"]);
                if (page.length === 0) break;
                filteredDrained.push(...page);
                fCursor = page[page.length - 1].seq;
            }
            expect(filteredDrained).toHaveLength(50);
            expect(filteredDrained.map((e) => e.data.ordinal)).toEqual(
                Array.from({ length: 50 }, (_, i) => 1 + i * 2),
            );
        } finally {
            await mgmt.stop();
            await catalog.close();
        }
    }, TIMEOUT);

    it("upgrades 0109 to 0110 idempotently and escapes quote-bearing schema names", async () => {
        const env = getEnv();
        const pool = new pg.Pool({ connectionString: env.store, max: 2 });
        const schema = `ps_test_mig0110_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const quotedSchema = `ps_test_q"0110_${randomUUID().replaceAll("-", "").slice(0, 8)}`;

        try {
            // Apply through 0109 first
            const upTo0109 = CMS_MIGRATIONS(schema).filter((m) => m.version <= "0109");
            await runMigrations(pool, schema, upTo0109, CMS_LOCK_SEED);

            await pool.query(
                `INSERT INTO ${qId(schema)}.sessions (session_id, state) VALUES ($1, 'idle')`,
                ["s-upgrade"],
            );
            await seedEvents(env.store, schema, "s-upgrade", 10);

            // Pre-0110 behavior: after_seq = 0 returns the latest 4 rows (7..10)
            const pre0110 = await pool.query(
                `SELECT (data->>'ordinal')::int AS ordinal FROM ${qId(schema)}.cms_get_session_events($1, 0, 4)`,
                ["s-upgrade"],
            );
            expect(pre0110.rows.map((r) => r.ordinal)).toEqual([7, 8, 9, 10]);

            // Upgrade to 0110 and re-run 0110 SQL directly to prove idempotency
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0110"), CMS_LOCK_SEED);
            const m0110 = CMS_MIGRATIONS(schema).find((m) => m.version === "0110");
            expect(m0110).toBeDefined();
            await pool.query(m0110.sql);

            const { rows: migRows } = await pool.query(
                `SELECT version, name FROM ${qId(schema)}.schema_migrations WHERE version = '0110'`,
            );
            expect(migRows).toEqual([{ version: "0110", name: "session_events_after_seq_zero" }]);

            // Post-0110 behavior: after_seq = 0 returns oldest 4 (1..4); NULL returns latest 4 (7..10)
            const post0110Zero = await pool.query(
                `SELECT (data->>'ordinal')::int AS ordinal FROM ${qId(schema)}.cms_get_session_events($1, 0, 4)`,
                ["s-upgrade"],
            );
            expect(post0110Zero.rows.map((r) => r.ordinal)).toEqual([1, 2, 3, 4]);

            const post0110Null = await pool.query(
                `SELECT (data->>'ordinal')::int AS ordinal FROM ${qId(schema)}.cms_get_session_events($1, NULL, 4)`,
                ["s-upgrade"],
            );
            expect(post0110Null.rows.map((r) => r.ordinal)).toEqual([7, 8, 9, 10]);

            // Quote-bearing schema executes migration 0110 cleanly
            await pool.query(`CREATE SCHEMA ${qId(quotedSchema)}`);
            await pool.query(`CREATE TABLE ${qId(quotedSchema)}.session_events (seq BIGSERIAL PRIMARY KEY, session_id TEXT, event_type TEXT, data JSONB, worker_node_id TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
            const quoted0110 = CMS_MIGRATIONS(quotedSchema).find((m) => m.version === "0110");
            await pool.query(quoted0110.sql);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(schema)} CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS ${qId(quotedSchema)} CASCADE`).catch(() => {});
            await pool.end().catch(() => {});
        }
    }, TIMEOUT);
});
