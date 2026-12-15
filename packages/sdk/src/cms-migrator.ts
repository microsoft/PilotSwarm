/**
 * CMS Schema Migrator — thin wrapper over the shared pg-migrator.
 *
 * @module
 */

import { runMigrations } from "./pg-migrator.js";
import { CMS_MIGRATIONS } from "./cms-migrations.js";

export type { MigrationEntry } from "./pg-migrator.js";

const CMS_LOCK_SEED = 0x63_6D_73; // "cms"

/**
 * Run all pending CMS migrations against the given schema.
 *
 * Every deployment gets every migration, Run-as-me's identity migrations (0111-0114) included: one schema for
 * everyone. The additions are inert until PILOTSWARM_IDENTITY_SESSIONS is on (sessions default to identity_mode
 * 'managed', the listing functions return the managed sessions they returned before, and the identity tables stay
 * empty). The flag gates behaviour only, never the schema; gating the schema would let a later flag flip replay 0111
 * over newer core bodies of the functions it redefines, because the migrator applies any unapplied version.
 *
 * @param pool   - node-postgres pool
 * @param schema - target schema name (e.g. "copilot_sessions")
 */
export async function runCmsMigrations(pool: any, schema: string): Promise<void> {
    await runMigrations(pool, schema, CMS_MIGRATIONS(schema), CMS_LOCK_SEED);
}
