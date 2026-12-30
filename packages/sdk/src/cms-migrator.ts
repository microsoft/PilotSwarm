/**
 * CMS Schema Migrator — thin wrapper over the shared pg-migrator.
 *
 * @module
 */

import { runMigrations, withSchemaMigrationLock, type RunMigrationsOptions } from "./pg-migrator.js";
import { CMS_MIGRATIONS, mixedIdentityHistory, type CmsMigrationOptions } from "./cms-migrations.js";
import { STORE_READER_GENERATION } from "./migrations/reader-floor-0126.js";

export { STORE_READER_GENERATION };
export const STORE_READER_FLOOR_TOO_HIGH = "STORE_READER_FLOOR_TOO_HIGH";

export type { MigrationEntry } from "./pg-migrator.js";
export type { CmsMigrationOptions, IdentityUpgradeDefault } from "./cms-migrations.js";

export const CMS_LOCK_SEED = 0x63_6D_73; // "cms"

/**
 * Apply all pending CMS migrations against the given schema. Internal step of the store lifecycle (store-lifecycle.ts):
 * hosts use initializeNewStore (a new store) or migrateStore (the explicit migration of an existing store), never this
 * directly; runtime start never migrates (verifyCmsStore).
 *
 * Every deployment gets every migration, the identity ones (0127-0130) included: one schema for everyone. The registry
 * gates behaviour, never the schema.
 *
 * Under the migration lock, before any migration runs, a recorded identity version with another name (an interim build's
 * history) refuses the whole run (IDENTITY_SCHEMA_HISTORY_MIXED): such a database is rebuilt, never converted.
 * `options.identityUpgrade` is the compatibility default a populated main-0125 database is bound to once (0127); without
 * it a populated main database stops at 0127 with nothing changed.
 *
 * A store whose reader floor (0126) is above STORE_READER_GENERATION was written by a newer build: it is refused before
 * any migration runs and again after them (STORE_READER_FLOOR_TOO_HIGH), so this build neither changes nor opens it.
 *
 * @param pool    - node-postgres pool
 * @param schema  - target schema name (e.g. "copilot_sessions")
 * @param options - see CmsMigrationOptions
 */
export async function runCmsMigrations(pool: any, schema: string, options: CmsMigrationOptions = {},
    run: Pick<RunMigrationsOptions, "lockedClient" | "beforeEach" | "inTransaction"> = {}): Promise<string[]> {
    const reader = run.lockedClient ?? pool;
    await assertStoreReaderFloor(reader, schema);
    const applied = await runMigrations(pool, schema, CMS_MIGRATIONS(schema, options), CMS_LOCK_SEED, {
        ...run,
        verifyApplied: (applied) => assertNoMixedIdentityHistory(schema, applied),
    });
    await assertStoreReaderFloor(reader, schema);
    return applied;
}

/** Refuse an interim build's identity history (IDENTITY_SCHEMA_HISTORY_MIXED). */
export function assertNoMixedIdentityHistory(schema: string, applied: ReadonlyArray<{ version: string; name: string }>): void {
    const mixed = mixedIdentityHistory(applied);
    if (mixed.length > 0) {
        throw Object.assign(new Error(`IDENTITY_SCHEMA_HISTORY_MIXED: schema ${schema} recorded identity migrations of another build `
            + `(${mixed.slice(0, 12).join(", ")}); it is not migrated. Rebuild it; an interim schema is never converted.`),
            { code: "IDENTITY_SCHEMA_HISTORY_MIXED" });
    }
}

/**
 * Refuse a store this build may not read: its reader floor is above STORE_READER_GENERATION, or the floor table exists
 * without a readable floor. A store without the table (a pre-identity store) passes. The message is fixed.
 */
export async function assertStoreReaderFloor(pool: any, schema: string): Promise<void> {
    const table = `"${schema.replace(/"/g, '""')}".store_reader_floor`;
    const { rows: [present] } = await pool.query("SELECT to_regclass($1) IS NOT NULL AS present", [table]);
    if (present?.present !== true) return;
    const { rows } = await pool.query(`SELECT min_reader_generation FROM ${table} WHERE id = 1`);
    const floor = rows.length === 1 ? Number(rows[0].min_reader_generation) : NaN;
    if (Number.isInteger(floor) && floor >= 1 && floor <= STORE_READER_GENERATION) return;
    throw Object.assign(new Error(`${STORE_READER_FLOOR_TOO_HIGH}: this store requires a newer PilotSwarm than this build `
        + `(store reader generation ${STORE_READER_GENERATION}); it was not opened or changed. Upgrade PilotSwarm to use it.`),
        { code: STORE_READER_FLOOR_TOO_HIGH });
}

/** Run `fn` while holding the CMS schema migration advisory lock. */
export async function withCmsMigrationLock<T>(
    pool: any,
    schema: string,
    fn: (client: any) => Promise<T>,
): Promise<T> {
    return withSchemaMigrationLock(pool, schema, CMS_LOCK_SEED, fn);
}
