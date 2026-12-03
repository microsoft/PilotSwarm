/**
 * Facts Schema Migrator — thin wrapper over the shared pg-migrator.
 *
 * @module
 */

import { runMigrations } from "./pg-migrator.js";
import { FACTS_MIGRATIONS } from "./facts-migrations.js";

const FACTS_LOCK_SEED = 0x66_61_63; // "fac"

/**
 * Run all pending Facts migrations against the given schema.
 *
 * @param pool   - node-postgres pool
 * @param schema - target schema name (e.g. "pilotswarm_facts")
 */
export async function runFactsMigrations(pool: any, schema: string): Promise<{ created: boolean }> {
    // WO-SEC-14: a facts schema binds its store identity to this server only when it is created
    // here (facts_identity_store_rotate, facts 0020); an existing schema is never bound implicitly.
    return runMigrations(pool, schema, FACTS_MIGRATIONS(schema), FACTS_LOCK_SEED, {
        afterCreate: `SELECT "${schema}".facts_identity_store_rotate()`,
    });
}
