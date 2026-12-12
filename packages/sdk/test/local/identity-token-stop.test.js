/**
 * Run-as-me emergency stop on PostgreSQL (M5-03): migration 0112 and the catalog token store.
 *
 * identity_token_stop holds one row (id 1), seeded not stopped at generation 0. The store's setStop moves the
 * generation on with every change and records who, when and why; getStop reads it back. The dispatch check (isCurrent,
 * the same statement as the revoke generations) refuses with IDENTITY_TOKEN_STOPPED while the stop is on or the row is
 * missing, and so does the broker's assertCurrent; after a resume both accept again. Synthetic values only.
 */
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { cmsMigrationsFor } from "../../src/cms-migrator.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { identityTokenStopMigration } from "../../src/migrations/identity-token-stop-0112.ts";
import { createPgIdentityTokenStore } from "../../src/identity-token-store.ts";
import { createIdentityTokenBroker } from "../../src/identity-token-broker.ts";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const ALICE = { provider: "entra", subject: "oid-alice" };
const ADA = { provider: "entra", subject: "oid-ada" };

describe("migration 0112: identity_token_stop, the operator's emergency stop of user tokens", () => {
    it("creates the one-row table seeded not stopped at generation 0, only with identity sessions on", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const schema = `itstop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const T = `"${schema}".identity_token_stop`;
        try {
            const names = (list) => list.map((m) => `${m.version}:${m.name}`);
            expect(names(cmsMigrationsFor(schema, { includeIdentity: true }))).toContain("0112:identity_token_stop");
            expect(names(cmsMigrationsFor(schema, {}))).not.toContain("0112:identity_token_stop");

            await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
            const { rows: applied } = await pool.query(`SELECT version FROM "${schema}".schema_migrations WHERE version = '0112'`);
            expect(applied.map((r) => r.version)).toEqual(["0112"]);

            const cols = (await pool.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
                WHERE table_schema = $1 AND table_name = 'identity_token_stop' ORDER BY ordinal_position`, [schema])).rows;
            expect(cols.map((c) => c.column_name)).toEqual(["id", "stopped", "generation", "changed_by_provider", "changed_by_subject", "reason", "changed_at"]);
            const type = Object.fromEntries(cols.map((c) => [c.column_name, c.data_type]));
            expect([type.stopped, type.generation, type.changed_at]).toEqual(["boolean", "bigint", "timestamp with time zone"]);
            const nullable = Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable === "YES"]));
            expect([nullable.stopped, nullable.generation, nullable.reason]).toEqual([false, false, true]);

            const seeded = async () => (await pool.query(`SELECT id, stopped, generation::int AS generation, changed_by_provider, changed_by_subject, reason, changed_at FROM ${T}`)).rows;
            expect(await seeded()).toEqual([{ id: 1, stopped: false, generation: 0, changed_by_provider: null, changed_by_subject: null, reason: null, changed_at: null }]);

            // Idempotent: a re-run neither duplicates nor resets the row.
            await pool.query(`UPDATE ${T} SET stopped = true, generation = 3 WHERE id = 1`);
            await pool.query(identityTokenStopMigration(schema));
            expect((await seeded()).map((r) => [r.id, r.stopped, r.generation])).toEqual([[1, true, 3]]);

            // One row only, and the reason is bounded.
            await expect(pool.query(`INSERT INTO ${T} (id, stopped) VALUES (2, true)`)).rejects.toThrow();
            await expect(pool.query(`UPDATE ${T} SET reason = $1 WHERE id = 1`, ["r".repeat(201)])).rejects.toThrow();
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.end();
        }
    });

    it("the store sets and reads the stop, and the dispatch check refuses while it is on", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const schema = `itstops_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
            await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
            const store = createPgIdentityTokenStore({ pool, schema });
            const broker = createIdentityTokenBroker({ store, keyProvider: null, resources: {}, recordEvent: async () => {} });
            const lease = { rootSessionId: `root-${randomUUID()}`, owner: ALICE, generation: 0, ownerGeneration: 0 };

            expect(await store.getStop()).toEqual({ stopped: false, generation: 0, changedAt: null, changedBy: null, reason: null });
            expect(await store.isCurrent(lease)).toBe(true);
            await expect(broker.assertCurrent(lease)).resolves.toBeUndefined();

            const stopped = await store.setStop({ stopped: true, by: ADA, reason: "incident 42" });
            expect(stopped).toMatchObject({ stopped: true, generation: 1, changedBy: ADA, reason: "incident 42" });
            expect(Number.isFinite(stopped.changedAt) && stopped.changedAt > 0).toBe(true);
            expect(await store.getStop()).toEqual(stopped);

            await expect(store.isCurrent(lease)).rejects.toMatchObject({ code: "IDENTITY_TOKEN_STOPPED" });
            await expect(broker.assertCurrent(lease)).rejects.toMatchObject({ code: "IDENTITY_TOKEN_STOPPED" });

            const resumed = await store.setStop({ stopped: false, by: ADA });
            expect(resumed).toMatchObject({ stopped: false, generation: 2, changedBy: ADA, reason: null });
            expect(await store.isCurrent(lease)).toBe(true);
            await expect(broker.assertCurrent(lease)).resolves.toBeUndefined();
            // The stop revokes nothing: a lease from before it is still current; a revoked one is still refused.
            expect(await store.isCurrent({ ...lease, generation: 1 })).toBe(false);

            await expect(store.setStop({ stopped: "yes", by: ADA })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
            expect((await store.getStop()).generation).toBe(2);

            // A missing row fails closed; the next set writes it again.
            await pool.query(`DELETE FROM "${schema}".identity_token_stop`);
            await expect(store.getStop()).rejects.toThrow();
            await expect(store.isCurrent(lease)).rejects.toMatchObject({ code: "IDENTITY_TOKEN_STOPPED" });
            await store.setStop({ stopped: false, by: ADA });
            expect((await store.getStop()).stopped).toBe(false);
            expect(await store.isCurrent(lease)).toBe(true);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await pool.end();
        }
    });
});
