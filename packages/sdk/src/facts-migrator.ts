/**
 * Facts Schema Migrator — thin wrapper over the shared pg-migrator.
 *
 * @module
 */

import { runMigrations } from "./pg-migrator.js";
import { FACTS_MIGRATIONS } from "./facts-migrations.js";
import { identityFlagOn } from "./identity-sessions.js";

const FACTS_LOCK_SEED = 0x66_61_63; // "fac"

/**
 * Run all pending Facts migrations against the given schema.
 *
 * @param pool   - node-postgres pool
 * @param schema - target schema name (e.g. "pilotswarm_facts")
 */
export async function runFactsMigrations(pool: any, schema: string): Promise<{ created: boolean }> {
    // WO-SEC-14: a facts schema binds its store identity to this server only when it is created
    // here (facts_identity_store_rotate); an existing schema is never bound implicitly.
    // WO-SEC-15: the binding never breaks the bootstrap. With the identity flag off it is skipped;
    // with the flag on it runs only when the server identity (pg_control_system) is readable, and
    // any error leaves the store unbound. An unbound store keeps identity facts reads closed until
    // the owner's rotation (identity-store-rotation.md) binds it.
    const s = `"${schema.replace(/"/g, '""')}"`;
    const afterCreate = identityFlagOn(process.env)
        ? `DO $$ BEGIN IF ${s}.facts_identity_server_identity() IS NOT NULL THEN PERFORM ${s}.facts_identity_store_rotate(); END IF; `
          + `EXCEPTION WHEN others THEN NULL; END $$`
        : undefined;
    return runMigrations(pool, schema, FACTS_MIGRATIONS(schema), FACTS_LOCK_SEED, afterCreate ? { afterCreate } : {});
}
