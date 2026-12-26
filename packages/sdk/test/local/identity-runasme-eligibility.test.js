/**
 * Run-as-me eligibility snapshot on PostgreSQL: migration 0116 (identity_eligibility) and its store.
 *
 * identity_eligibility holds at most one row: the last snapshot a worker published. Each write replaces the
 * whole document (last writer wins). Reading returns it, or null when nothing was published or the table does not
 * exist (a schema older than 0116), so the portal fails closed. Every deployment applies 0116, identity sessions on or
 * off. Synthetic values only.
 */
import { describe, it, expect } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { createPgRunAsMeEligibilityStore } from "../../src/identity-eligibility-store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const snap = (hash, eligible) => ({ schema: 1, catalogHash: hash, workerVersion: "0.0.0-test", computedAt: "2026-12-14T00:00:00.000Z",
    agents: { reader: { eligible, unsupported: eligible ? [] : [{ kind: "tool", name: "read_facts", reason: "the fact store is off for this identity" }] } } });

describe("migration 0116: identity_eligibility holds the last published snapshot", () => {
    it("exists on every deployment; a write replaces the document; a read returns it or null", { timeout: 240000 }, async () => {
        const pool = new pg.Pool({ connectionString: getEnv().store, max: 2 });
        const on = `iranel_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const off = `iranel_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        try {
            const names = (list) => list.map((m) => `${m.version}:${m.name}`);
            expect(names(CMS_MIGRATIONS(on))).toContain("0116:identity_eligibility");

            await runMigrations(pool, on, CMS_MIGRATIONS(on), SEED);
            const store = createPgRunAsMeEligibilityStore({ pool, schema: on });
            expect(await store.read()).toBeNull();
            await store.write(snap("a", true));
            expect(await store.read()).toEqual(snap("a", true));
            await store.write(snap("b", false));
            expect(await store.read()).toEqual(snap("b", false));
            const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${on}".identity_eligibility`);
            expect(rows[0].n).toBe(1);

            // A schema older than 0116 has no table: the read is null, not an error.
            await runMigrations(pool, off, CMS_MIGRATIONS(off).filter((m) => m.version < "0116"), SEED);
            expect(await createPgRunAsMeEligibilityStore({ pool, schema: off }).read()).toBeNull();
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS "${on}" CASCADE`).catch(() => {});
            await pool.query(`DROP SCHEMA IF EXISTS "${off}" CASCADE`).catch(() => {});
            await pool.end();
        }
    });
});
