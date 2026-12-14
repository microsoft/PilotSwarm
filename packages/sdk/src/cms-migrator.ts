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
 * @param pool   - node-postgres pool
 * @param schema - target schema name (e.g. "copilot_sessions")
 */
export async function runCmsMigrations(
    pool: any,
    schema: string,
    opts: { includeIdentity?: boolean } = {},
): Promise<void> {
    await runMigrations(pool, schema, cmsMigrationsFor(schema, opts), CMS_LOCK_SEED);
}

/** Run-as-me's CMS migrations: they run only when identity sessions are turned on. */
const IDENTITY_MIGRATION_NAMES = new Set(["identity_sessions", "identity_signin_pending", "identity_token_stop", "identity_runasme_eligibility"]);

/** The CMS migrations to run: every one, or every one but Run-as-me's when identity sessions are off. */
export function cmsMigrationsFor(schema: string, opts: { includeIdentity?: boolean } = {}) {
    const migrations = CMS_MIGRATIONS(schema);
    return opts.includeIdentity === true
        ? migrations
        : migrations.filter((migration) => !IDENTITY_MIGRATION_NAMES.has(migration.name));
}
