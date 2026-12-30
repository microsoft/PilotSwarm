/**
 * Shared PostgreSQL Schema Migrator — versioned SQL migrations with advisory locks.
 *
 * Extracted from the CMS-specific migrator so that both the CMS and Facts
 * schemas can reuse the same ordered, transactional migration runner.
 *
 * @module
 */

// Poll interval while waiting for the advisory migration lock (ms).
const LOCK_POLL_INTERVAL_MS = 100;
const CONCURRENT_INDEX_BUILD = /^(\s*(?:--[^\n]*\n\s*)*CREATE\s+(?:UNIQUE\s+)?INDEX)\s+CONCURRENTLY\s+/i;
/** lock_not_available (a NOWAIT lock or lock_timeout) and deadlock_detected: a migration transaction is retried. */
const LOCK_CONFLICT_CODES = new Set(["55P03", "40P01"]);
const LOCK_CONFLICT_RETRY_MS = 500;
const LOCK_CONFLICT_ATTEMPTS = 120;

// A migration's session settings end with it. One connection runs every pending
// migration and then goes back to the pool, and CMS migrations 0036 and 0070 run
// a session-level `SET lock_timeout = '5s'`. Kept, that limit cut short 0088's
// CREATE INDEX CONCURRENTLY, which waits for every older transaction in the
// database, and every later catalog query on the pooled connection. The runner
// reads the connection's settings before the first migration, including any its
// pool's connect hook set, and puts back each one a migration changed (RESET ALL
// would also drop the hook's). Per-transaction settings (transaction_isolation
// and the like) cannot be set outside their transaction and do not outlive it.
// A setting the session itself had set gets its value back. Any other setting
// a migration set is RESET: set back by value it would stay a session setting,
// and a later configuration reload would no longer reach the pooled connection.
// A setting no session SET touched (a reload changed it) is left alone.
const READ_SESSION_SETTINGS =
    "SELECT name, setting, source FROM pg_settings WHERE context IN ('user', 'superuser') AND name NOT LIKE 'transaction\\_%'";
const CHANGED_SESSION_SETTINGS =
    "SELECT b.name, b.setting, b.source FROM unnest($1::text[], $2::text[], $3::text[]) AS b(name, setting, source) "
    + "JOIN pg_settings AS s ON s.name = b.name "
    + "WHERE (s.setting IS DISTINCT FROM b.setting OR s.source IS DISTINCT FROM b.source) "
    + "AND (s.source = 'session' OR b.source = 'session')";

/** `RESET` takes the setting name as an identifier; custom settings are dotted (`ext.name`). */
function resetSettingStatement(name: string): string {
    return `RESET ${name.split(".").map((part) => `"${part.replace(/"/g, "\"\"")}"`).join(".")}`;
}

interface MigrationEntryBase {
    version: string;
    name: string;
    /**
     * Opt-in breaking-schema marker: when set, older binaries whose
     * newest known migration is strictly below this version are refused with
     * INCOMPATIBLE_SCHEMA. Ordinary additive migrations omit this so rollbacks
     * and rolling upgrades continue to work.
     */
    minCompatibleVersion?: string;
}

export type MigrationEntry = MigrationEntryBase & (
    | {
        /** Transactional SQL run inside one BEGIN/COMMIT block. */
        sql: string;
        steps?: never;
    }
    | {
        /**
         * Non-transactional, individually autocommitted SQL statements.
         * Every step must be idempotent: partial success leaves the version
         * unrecorded and the next run starts again from step one.
         */
        steps: string[];
        sql?: never;
    }
);

/** Validate migration definitions before acquiring a connection or lock. */
export function validateMigrationEntries(migrations: MigrationEntry[]): void {
    const versions = new Set<string>();
    for (const migration of migrations as Array<MigrationEntry & { sql?: unknown; steps?: unknown }>) {
        const label = migration?.version ? `Migration ${migration.version}` : "Migration entry";
        if (!migration || typeof migration.version !== "string" || !migration.version.trim()) {
            throw new Error(`${label} requires a non-empty version`);
        }
        if (versions.has(migration.version)) {
            throw new Error(`Duplicate migration version: ${migration.version}`);
        }
        versions.add(migration.version);
        if (typeof migration.name !== "string" || !migration.name.trim()) {
            throw new Error(`${label} requires a non-empty name`);
        }

        const hasSql = typeof migration.sql === "string";
        const hasSteps = Array.isArray(migration.steps);
        if (hasSql === hasSteps) {
            throw new Error(`${label} must define exactly one execution mode: sql or steps`);
        }
        if (hasSql && !migration.sql!.trim()) {
            throw new Error(`${label} sql must be non-empty`);
        }
        if (hasSteps) {
            if (migration.steps!.length === 0) {
                throw new Error(`${label} steps must contain at least one statement`);
            }
            if (migration.steps!.some((step) => typeof step !== "string" || !step.trim())) {
                throw new Error(`${label} steps must contain only non-empty SQL strings`);
            }
        }
    }
}

/**
 * Run all pending migrations against the given schema.
 *
 * Uses a PostgreSQL advisory lock keyed on `lockSeed` + schema name to
 * serialize concurrent workers. Each migration runs in its own transaction
 * (or as autocommit steps — see MigrationEntry.steps).
 *
 * @param pool      - node-postgres pool
 * @param schema    - target schema name (e.g. "copilot_sessions", "pilotswarm_facts")
 * @param migrations - ordered list of migrations to apply
 * @param lockSeed  - unique seed per system so different schemas don't block each other
 * @param verifyApplied - optional: checks the recorded (version, name) rows under the lock, before any migration runs;
 *                    a throw stops the run with nothing applied. Or an options object (RunMigrationsOptions).
 */
export interface RunMigrationsOptions {
    verifyApplied?: (applied: Array<{ version: string; name: string }>) => void;
    /**
     * A connection that already holds this schema's migration lock (the store lifecycle's transition lock). The run
     * uses it, does not take or release the lock and does not release the connection.
     */
    lockedClient?: any;
    /** Called before each pending migration; a throw stops the run before that migration (a lost transition lock). */
    beforeEach?: (migration: MigrationEntry) => Promise<void>;
    /**
     * Called on the migration's own connection inside its transaction, after BEGIN and before the migration's SQL (for
     * a stepped migration: inside the transaction that records it); a throw rolls the migration back (a fenced writer).
     */
    inTransaction?: (client: any, migration: MigrationEntry) => Promise<void>;
}

export async function runMigrations(
    pool: any,
    schema: string,
    migrations: MigrationEntry[],
    lockSeed: number,
    verifyOrOptions?: ((applied: Array<{ version: string; name: string }>) => void) | RunMigrationsOptions,
): Promise<string[]> {
    validateMigrationEntries(migrations);
    const options: RunMigrationsOptions = typeof verifyOrOptions === "function" ? { verifyApplied: verifyOrOptions } : (verifyOrOptions ?? {});
    const verifyApplied = options.verifyApplied;
    const borrowed = options.lockedClient ?? null;
    const lockKey = hashSchemaName(schema, lockSeed);
    const client = borrowed ?? await pool.connect();
    const newlyApplied: string[] = [];
    // Review CI-114: a ROLLBACK or the unlock that fails (HorizonDB answered a ROLLBACK after a lock timeout with a server
    // error) leaves this connection in an aborted transaction, and maybe still holding the migration lock. It is then
    // discarded, never handed back to the pool, so no later query gets it and its session lock goes with it.
    let unusable: unknown = null;
    const rollback = () => client.query("ROLLBACK").catch((error: unknown) => { unusable ??= error; });
    let restoreSettings: (() => Promise<unknown>) | null = null;
    try {
        // Acquire the migration lock by POLLING pg_try_advisory_lock rather
        // than blocking on pg_advisory_lock. A worker blocked inside
        // pg_advisory_lock holds an open transaction for the entire wait, and
        // CREATE INDEX CONCURRENTLY (used by hardened migrations such as CMS
        // 0029) waits for every concurrent transaction to finish — so the lock
        // holder's CIC and the blocked waiter deadlock. Polling lets a waiter
        // sleep with NO open transaction between attempts, so the holder's CIC
        // can complete. Same session-level lock, released by pg_advisory_unlock.
        for (; borrowed === null;) {
            const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [lockKey]);
            if (rows[0]?.locked === true) break;
            await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
        }

        const { rows: settings } = await client.query(READ_SESSION_SETTINGS);
        const settingNames = (settings ?? []).map((row: any) => row.name);
        const settingValues = (settings ?? []).map((row: any) => row.setting);
        const settingSources = (settings ?? []).map((row: any) => row.source);
        restoreSettings = async () => {
            const { rows: changed } = await client.query(CHANGED_SESSION_SETTINGS, [settingNames, settingValues, settingSources]);
            for (const row of changed ?? []) {
                if (row.source === "session") {
                    await client.query("SELECT set_config($1, $2, false)", [row.name, row.setting]);
                } else {
                    await client.query(resetSettingStatement(row.name));
                }
            }
        };

        // CREATE INDEX CONCURRENTLY waits for every older transaction in the database, also one that never touches this
        // schema: on HorizonDB the built-in pg_durable worker held a first start for minutes. In a schema with no
        // relation yet, this run creates every table and nobody else writes to them, so a plain build is safe there.
        const { rows: relations } = await client.query(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 LIMIT 1", [schema]);
        const plainIndexBuilds = relations.length === 0;

        await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);

        const migrationsTable = `"${schema}".schema_migrations`;
        await client.query(`
            CREATE TABLE IF NOT EXISTS ${migrationsTable} (
                version                TEXT PRIMARY KEY,
                name                   TEXT NOT NULL,
                applied_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
                min_compatible_version TEXT
            )
        `);
        await client.query(
            `ALTER TABLE ${migrationsTable} ADD COLUMN IF NOT EXISTS min_compatible_version TEXT`,
        );

        const { rows: applied } = await client.query(
            `SELECT version, name, min_compatible_version FROM ${migrationsTable} ORDER BY version`,
        );
        verifyApplied?.(applied.map((r: any) => ({ version: String(r.version), name: String(r.name) })));
        const appliedSet = new Set(applied.map((r: any) => r.version));

        if (migrations.length > 0 && applied.length > 0) {
            const maxKnown = migrations[migrations.length - 1].version;
            const requiredMin = applied
                .map((r: any) => (typeof r.min_compatible_version === "string" && r.min_compatible_version.trim()
                    ? r.min_compatible_version.trim()
                    : null))
                .filter((v: string | null): v is string => v !== null && v > maxKnown)
                .sort();
            if (requiredMin.length > 0) {
                const highestRequired = requiredMin[requiredMin.length - 1];
                throw new Error(
                    `INCOMPATIBLE_SCHEMA: database schema "${schema}" requires minimum migration compatibility "${highestRequired}", which is newer than this binary's latest known migration "${maxKnown}". Upgrade this worker/client before connecting.`,
                );
            }
        }

        for (const migration of migrations) {
            if (appliedSet.has(migration.version)) continue;
            await options.beforeEach?.(migration);
            const minCompat = migration.minCompatibleVersion ?? null;

            if (migration.steps) {
                // Autocommit path: no BEGIN wrapper. On a mid-way failure the
                // version stays unrecorded and the (idempotent) steps re-run
                // on the next attempt.
                for (const step of migration.steps) {
                    try {
                        await client.query(plainIndexBuilds ? step.replace(CONCURRENT_INDEX_BUILD, "$1 ") : step);
                    } catch (err) {
                        // A failed step can leave the connection inside an
                        // aborted explicit transaction (a step's own BEGIN);
                        // roll it back so the pooled connection stays usable.
                        await rollback();
                        throw err;
                    }
                }
                // The bookkeeping INSERT runs under the connection's own settings, not a step's.
                await restoreSettings();
                if (options.inTransaction) {
                    try {
                        await client.query("BEGIN");
                        await options.inTransaction(client, migration);
                        await client.query(`INSERT INTO ${migrationsTable} (version, name) VALUES ($1, $2)`, [migration.version, migration.name]);
                        await client.query("COMMIT");
                    } catch (err) {
                        await rollback();
                        throw err;
                    }
                    continue;
                }
                await client.query(
                    minCompat !== null
                        ? `INSERT INTO ${migrationsTable} (version, name, min_compatible_version) VALUES ($1, $2, $3)`
                        : `INSERT INTO ${migrationsTable} (version, name) VALUES ($1, $2)`,
                    minCompat !== null ? [migration.version, migration.name, minCompat] : [migration.version, migration.name],
                );
                newlyApplied.push(migration.version);
                continue;
            }

            for (let attempt = 1; ; attempt++) {
                try {
                    await client.query("BEGIN");
                    await options.inTransaction?.(client, migration);
                    await client.query(migration.sql);
                    await client.query(
                        minCompat !== null
                            ? `INSERT INTO ${migrationsTable} (version, name, min_compatible_version) VALUES ($1, $2, $3)`
                            : `INSERT INTO ${migrationsTable} (version, name) VALUES ($1, $2)`,
                        minCompat !== null ? [migration.version, migration.name, minCompat] : [migration.version, migration.name],
                    );
                    await client.query("COMMIT");
                    newlyApplied.push(migration.version);
                    break;
                } catch (err) {
                    await rollback();
                    // A migration that takes its locks NOWAIT fails at once while live traffic holds them, instead of
                    // queueing behind that traffic and closing a lock cycle with it; it is retried after a pause.
                    const code = (err as { code?: string } | null)?.code;
                    if (unusable !== null || !LOCK_CONFLICT_CODES.has(code ?? "") || attempt >= LOCK_CONFLICT_ATTEMPTS) throw err;
                    await new Promise((resolve) => setTimeout(resolve, LOCK_CONFLICT_RETRY_MS));
                }
            }
            await restoreSettings();
        }
        return newlyApplied;
    } finally {
        if (unusable === null && restoreSettings) {
            await restoreSettings().catch((error: unknown) => { unusable = error; });
        }
        if (borrowed !== null) {
            if (unusable !== null) throw unusable;
        } else {
            if (unusable === null) {
                await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch((error: unknown) => { unusable = error; });
            }
            // node-postgres: release(error) closes the connection instead of returning it to the pool.
            client.release(unusable === null ? undefined : (unusable instanceof Error ? unusable : new Error(String(unusable))));
        }
    }
}

/**
 * Execute `fn` while holding the schema-scoped PostgreSQL advisory migration lock,
 * using the same non-blocking `pg_try_advisory_lock` polling loop as `runMigrations`.
 */
export async function withSchemaMigrationLock<T>(
    pool: any,
    schema: string,
    lockSeed: number,
    fn: (client: any) => Promise<T>,
): Promise<T> {
    const lockKey = hashSchemaName(schema, lockSeed);
    const client = await pool.connect();
    let unusable: unknown = null;
    try {
        for (;;) {
            const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [lockKey]);
            if (rows[0]?.locked === true) break;
            await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
        }
        return await fn(client);
    } finally {
        if (unusable === null) {
            await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch((error: unknown) => { unusable = error; });
        }
        client.release(unusable === null ? undefined : (unusable instanceof Error ? unusable : new Error(String(unusable))));
    }
}

/** Stable 32-bit hash of a schema name combined with a per-system seed. */
export function hashSchemaName(schema: string, seed: number): number {
    let hash = seed;
    for (let i = 0; i < schema.length; i++) {
        hash = ((hash << 5) - hash + schema.charCodeAt(i)) | 0;
    }
    return hash;
}
