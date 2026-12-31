/**
 * CMS Schema Migrator — thin wrapper over the shared pg-migrator.
 *
 * @module
 */

import { runMigrations, withSchemaMigrationLock } from "./pg-migrator.js";
import { CMS_MIGRATIONS } from "./cms-migrations.js";

export type { MigrationEntry } from "./pg-migrator.js";

const CMS_LOCK_SEED = 0x63_6D_73; // "cms"

/**
 * Run all pending CMS migrations against the given schema.
 *
 * @param pool   - node-postgres pool
 * @param schema - target schema name (e.g. "copilot_sessions")
 */
export async function runCmsMigrations(pool: any, schema: string): Promise<string[]> {
    return runMigrations(pool, schema, CMS_MIGRATIONS(schema), CMS_LOCK_SEED);
}

/** Run `fn` while holding the CMS schema migration advisory lock. */
export async function withCmsMigrationLock<T>(
    pool: any,
    schema: string,
    fn: (client: any) => Promise<T>,
): Promise<T> {
    return withSchemaMigrationLock(pool, schema, CMS_LOCK_SEED, fn);
}
