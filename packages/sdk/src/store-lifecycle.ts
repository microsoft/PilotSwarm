/**
 * Store lifecycle: who may create or change a PilotSwarm store (the CMS, facts and duroxide queue schemas).
 *
 * - Runtime (worker, client, portal) is verify-only (verifyCmsStore, verifyFactsStore, verifyQueueStore). A store whose
 *   recorded history is absent, empty, partial, unknown or unreadable, that has pending migrations, whose reader floor
 *   is above this build, or whose transition record is not complete is refused with a fixed message. Runtime issues no
 *   DDL.
 * - A new store is created only by initializeNewStore: it proves newness with a plain CREATE SCHEMA per destination
 *   (no IF NOT EXISTS) and stops if any schema exists, then installs the current generation and writes the floor.
 * - An existing store changes only through migrateStore, the explicit operator migration (any host; a CLI runs it as a
 *   job, store-cli.ts). Inside the CMS migration lock it first writes the transition record (target, destinations,
 *   approved roles, fencing token, holder) in one transaction; from then on the store is closed to runtime until the
 *   record is done. The record moves forward only: open -> blocked -> drained -> migrating -> verifying -> done. Each
 *   of blocked and drained needs the live evidence of every destination (operator-supplied checks; PilotSwarm provides
 *   liveExclusionCheck and provisions no role). Every write re-checks the database lock, the caller's external lock (a
 *   cluster Lease, when given) and the fencing token under a row lock; the loss of either lock stops the writes at once.
 *   A resume reacquires both, takes a newer fencing token, recollects all evidence and compares the record. The
 *   opening step (verifying -> done) is one transaction.
 * - The reader floor only rises (0114: GREATEST, guard on UPDATE, DELETE and TRUNCATE); there is no lowering path.
 *
 * @module
 */

import { createRequire } from "node:module";
import { hostname } from "node:os";
import { CMS_MIGRATIONS, mixedIdentityHistory } from "./cms-migrations.js";
import { assertNoMixedIdentityHistory, assertStoreReaderFloor, CMS_LOCK_SEED, runCmsMigrations, STORE_READER_GENERATION } from "./cms-migrator.js";
import { FACTS_MIGRATIONS } from "./facts-migrations.js";
import { runFactsMigrations } from "./facts-migrator.js";
import { hashSchemaName } from "./pg-migrator.js";
import { parsePostgresUrl, resolveAadPostgresUser } from "./pg-pool-factory.js";
import { storeTransitionTableSql } from "./migrations/reader-floor-0114.js";
import { identityUpgradeDefault } from "./identity-upgrade.js";
import { declaredMcpToolIdentities, declaredToolIdentities, identityRegistry, type SealedIdentityRegistry } from "./identity-registry.js";

export const STORE_NOT_INITIALIZED = "STORE_NOT_INITIALIZED";
export const STORE_MIGRATION_PENDING = "STORE_MIGRATION_PENDING";
export const STORE_HISTORY_INVALID = "STORE_HISTORY_INVALID";
export const STORE_HISTORY_UNREADABLE = "STORE_HISTORY_UNREADABLE";
export const STORE_TRANSITION_INCOMPLETE = "STORE_TRANSITION_INCOMPLETE";
export const STORE_NOT_NEW = "STORE_NOT_NEW";
export const STORE_EXCLUSION_FAILED = "STORE_EXCLUSION_FAILED";
export const STORE_TRANSITION_MISMATCH = "STORE_TRANSITION_MISMATCH";
export const STORE_TRANSITION_LOCK_LOST = "STORE_TRANSITION_LOCK_LOST";
export const STORE_MIGRATION_INVALID = "STORE_MIGRATION_INVALID";
export const STORE_TRANSITION_FENCED = "STORE_TRANSITION_FENCED";

/** The transition record's states, in order; it only moves forward. Any state but done keeps the store closed. */
export const STORE_TRANSITION_STATES = Object.freeze(["open", "blocked", "drained", "migrating", "verifying", "done"] as const);
export type StoreTransitionState = typeof STORE_TRANSITION_STATES[number];
const stateIndex = (state: string): number => (STORE_TRANSITION_STATES as readonly string[]).indexOf(state);

/** The transition target of this build: the reader generation its migrations raise the store to. */
export const STORE_TRANSITION_TARGET = `store-generation-${STORE_READER_GENERATION}`;

/**
 * The duroxide queue history this build's duroxide (the package-lock's duroxide) installs: (version, name) of its
 * `_duroxide_migrations`. A queue whose history differs is not served; a duroxide upgrade changes this list and so
 * needs the explicit migration.
 */
export const DUROXIDE_QUEUE_HISTORY: ReadonlyArray<readonly [number, string]> = Object.freeze([
    [1, "0001_initial_schema.sql"], [2, "0002_create_stored_procedures.sql"], [3, "0003_add_attempt_count.sql"],
    [4, "0004_update_stored_procedures_for_attempt_count.sql"], [5, "0005_add_visible_at_to_worker_queue.sql"],
    [6, "0006_use_rust_timestamps.sql"], [7, "0007_add_execution_state_support.sql"], [8, "0008_remove_execution_state.sql"],
    [9, "0009_add_activity_cancellation_support.sql"], [10, "0010_add_deletion_and_pruning_support.sql"],
    [11, "0011_fix_cancellation_ordering.sql"], [12, "0012_require_timestamps.sql"], [13, "0013_add_capability_filtering.sql"],
    [14, "0014_add_session_support.sql"], [15, "0015_add_custom_status.sql"], [16, "0016_add_activity_tags.sql"],
    [17, "0017_retry_orchestration_fetch_on_contention.sql"], [18, "0018_add_kv_store.sql"], [19, "0019_add_kv_last_updated.sql"],
    [20, "0020_add_kv_delta.sql"], [21, "0021_add_get_instance_stats.sql"], [23, "0023_partial_secondary_indexes.sql"],
    [25, "0025_fetch_orchestration_lease_at_claim.sql"], [26, "0026_serialize_orchestration_lock_mutations.sql"],
].map((entry) => Object.freeze(entry as [number, string])));

/** The duroxide tables whose rows carry a lease (locked_until, epoch milliseconds). */
export const DUROXIDE_LEASE_TABLES: readonly string[] = Object.freeze(["orchestrator_queue", "worker_queue", "instance_locks", "sessions"]);

export type StoreKind = "cms" | "facts" | "queue";

function storeError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
    return Object.assign(new Error(`${code}: ${message}`), { code, ...extra });
}

const quoteIdent = (name: string): string => `"${String(name).replace(/"/g, "\"\"")}"`;

/** One recorded migration history, compared with the expected list of this build. */
interface HistoryCheck {
    state: "absent" | "empty" | "complete" | "pending" | "invalid";
    pending: string[];
    unknown: string[];
}

function compareHistory(applied: ReadonlyArray<readonly [string, string]>, expected: ReadonlyArray<readonly [string, string]>): HistoryCheck {
    if (applied.length === 0) return { state: "empty", pending: expected.map(([v]) => v), unknown: [] };
    const want = new Map(expected.map(([v, n]) => [v, n]));
    const have = new Map(applied.map(([v, n]) => [v, n]));
    const unknown = applied.filter(([v, n]) => want.get(v) !== n).map(([v, n]) => `${v}:${n}`);
    if (unknown.length) return { state: "invalid", pending: [], unknown };
    const pending = expected.filter(([v]) => !have.has(v)).map(([v]) => v);
    if (pending.length === 0) return { state: "complete", pending, unknown };
    // Partial history: what is recorded must be a prefix of the expected order; a gap is not a known state.
    const firstPending = expected.findIndex(([v]) => !have.has(v));
    const laterApplied = expected.slice(firstPending).some(([v]) => have.has(v));
    return laterApplied ? { state: "invalid", pending, unknown: pending.map((v) => `${v}:(missing)`) } : { state: "pending", pending, unknown };
}

async function readPgHistory(db: any, schema: string, table: string, versionColumn = "version"): Promise<Array<[string, string]> | null> {
    const { rows: [present] } = await db.query("SELECT to_regclass($1) IS NOT NULL AS present", [`${quoteIdent(schema)}.${quoteIdent(table)}`]);
    if (present?.present !== true) return null;
    const { rows } = await db.query(`SELECT ${versionColumn}::text AS version, name FROM ${quoteIdent(schema)}.${quoteIdent(table)} ORDER BY ${versionColumn}`);
    return rows.map((r: any) => [String(r.version), String(r.name)] as [string, string]);
}

async function readHistory(db: any, kind: StoreKind, schema: string): Promise<Array<[string, string]> | null> {
    return kind === "queue" ? readPgHistory(db, schema, "_duroxide_migrations") : readPgHistory(db, schema, "schema_migrations");
}

function expectedHistory(kind: StoreKind, schema: string): Array<readonly [string, string]> {
    if (kind === "cms") return CMS_MIGRATIONS(schema).map((m) => [m.version, m.name] as const);
    if (kind === "facts") return FACTS_MIGRATIONS(schema).map((m) => [m.version, m.name] as const);
    return DUROXIDE_QUEUE_HISTORY.map(([v, n]) => [String(v), n] as const);
}

const KIND_LABEL: Record<StoreKind, string> = { cms: "session catalog", facts: "facts", queue: "queue" };

async function checkHistory(db: any, kind: StoreKind, schema: string): Promise<HistoryCheck> {
    let applied: Array<[string, string]> | null;
    try {
        applied = await readHistory(db, kind, schema);
    } catch (error) {
        throw storeError(STORE_HISTORY_UNREADABLE, `the ${KIND_LABEL[kind]} store ${schema} could not be read`
            + ` (${(error as { code?: string })?.code ?? "no SQLSTATE"}); it is not served.`, { kind, schema });
    }
    if (applied === null) return { state: "absent", pending: expectedHistory(kind, schema).map(([v]) => v), unknown: [] };
    if (kind === "cms") {
        const mixed = mixedIdentityHistory(applied.map(([version, name]) => ({ version, name })));
        if (mixed.length) return { state: "invalid", pending: [], unknown: mixed };
    }
    return compareHistory(applied, expectedHistory(kind, schema));
}

/** The runtime's refusal for a history that is not exactly this build's. Never DDL. */
function refuseUnlessComplete(kind: StoreKind, schema: string, check: HistoryCheck): void {
    if (check.state === "complete") return;
    if (check.state === "absent" || check.state === "empty") {
        throw storeError(STORE_NOT_INITIALIZED, `the ${KIND_LABEL[kind]} store ${schema} has no migration history; this process`
            + " does not create or migrate stores. Create a new store with the store initializer, or migrate an existing one"
            + " with the explicit migration.", { kind, schema });
    }
    if (check.state === "pending") {
        throw storeError(STORE_MIGRATION_PENDING, `the ${KIND_LABEL[kind]} store ${schema} has pending migrations`
            + ` ${check.pending[0]}..${check.pending.at(-1)} (target ${STORE_TRANSITION_TARGET}); this process does not`
            + " migrate. Run the explicit migration.", { kind, schema, pending: check.pending });
    }
    throw storeError(STORE_HISTORY_INVALID, `the ${KIND_LABEL[kind]} store ${schema} has a migration history this build does`
        + ` not know (${check.unknown.slice(0, 8).join(", ")}); it is not served.`, { kind, schema });
}

async function incompleteTransitions(db: any, schema: string): Promise<Array<{ target: string; state: string; kind: string }>> {
    const { rows: [present] } = await db.query("SELECT to_regclass($1) IS NOT NULL AS present", [`${quoteIdent(schema)}.store_transition`]);
    if (present?.present !== true) return [];
    const { rows } = await db.query(`SELECT target, state, kind FROM ${quoteIdent(schema)}.store_transition WHERE state <> 'done' ORDER BY target`);
    return rows;
}

function refuseIncomplete(schema: string, rows: Array<{ target: string; state: string; kind: string }>): void {
    if (rows.length === 0) return;
    const row = rows[0];
    throw storeError(STORE_TRANSITION_INCOMPLETE, `the store ${schema} has an incomplete ${row.kind} transition to ${row.target}`
        + ` (state ${row.state}); it is not served until the ${row.kind === "initialize" ? "store initializer" : "explicit migration"} completes it.`,
        { schema, target: row.target });
}

/**
 * Runtime check of the session catalog store: the reader floor (P3), the transition record (nothing incomplete) and the
 * exact recorded history of this build. Read-only. Throws a fixed STORE_* refusal.
 */
export async function verifyCmsStore(db: any, schema: string): Promise<void> {
    try {
        await assertStoreReaderFloor(db, schema);
    } catch (error) {
        if ((error as { code?: string })?.code === "STORE_READER_FLOOR_TOO_HIGH") throw error;
        throw storeError(STORE_HISTORY_UNREADABLE, `the session catalog store ${schema} could not be read`
            + ` (${(error as { code?: string })?.code ?? "no SQLSTATE"}); it is not served.`, { kind: "cms", schema });
    }
    let incomplete: Array<{ target: string; state: string; kind: string }>;
    try {
        incomplete = await incompleteTransitions(db, schema);
    } catch (error) {
        throw storeError(STORE_HISTORY_UNREADABLE, `the session catalog store ${schema} could not be read`
            + ` (${(error as { code?: string })?.code ?? "no SQLSTATE"}); it is not served.`, { kind: "cms", schema });
    }
    refuseIncomplete(schema, incomplete);
    refuseUnlessComplete("cms", schema, await checkHistory(db, "cms", schema));
}

/** Runtime check of the facts store: its exact recorded history. Read-only. */
export async function verifyFactsStore(db: any, schema: string): Promise<void> {
    refuseUnlessComplete("facts", schema, await checkHistory(db, "facts", schema));
}

/** Runtime check of the duroxide queue store, before duroxide connects (which would migrate it): exact history. */
export async function verifyQueueStore(db: any, schema: string): Promise<void> {
    refuseUnlessComplete("queue", schema, await checkHistory(db, "queue", schema));
}

// ─── Destinations ──────────────────────────────────────────────────────────

/** One store destination: a database (a pg pool or a connection string) and a schema. */
export interface StoreDestinationInput {
    /** A node-postgres pool; or a connection string (a pool is created and closed here). */
    pool?: any;
    connectionString?: string;
    schema: string;
    useManagedIdentity?: boolean;
    aadUser?: string;
}

export interface StoreDestinations {
    cms: StoreDestinationInput;
    /**
     * The PostgreSQL facts store. null when the facts provider manages its own store (HorizonDB facts: Q-C, not in this
     * lifecycle yet).
     */
    facts: StoreDestinationInput | null;
    /**
     * The configured duroxide queue (PostgreSQL). Its pool is used for checks; duroxide installs it from the URL. null
     * when this host has no queue store (a catalog-only process).
     */
    queue: (StoreDestinationInput & { connectionString: string }) | null;
}

/** A destination as read back from the database it is connected to. */
export interface ResolvedDestination {
    kind: StoreKind;
    server: string;
    database: string;
    schema: string;
}

interface OpenDestination {
    kind: StoreKind;
    schema: string;
    pool: any;
    owned: boolean;
    input: StoreDestinationInput;
}

async function openDestinations(input: StoreDestinations): Promise<OpenDestination[]> {
    const { default: pg } = await import("pg");
    const { buildPgPoolConfig } = await import("./pg-pool-factory.js");
    const out: OpenDestination[] = [];
    for (const kind of ["cms", "facts", "queue"] as const) {
        const d = input[kind];
        if (kind !== "cms" && d === null) continue;
        if (!d || typeof d.schema !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(d.schema)) {
            throw storeError(STORE_MIGRATION_INVALID, `the ${KIND_LABEL[kind]} destination needs a schema name (letters, digits, _).`);
        }
        if (d.pool) { out.push({ kind, schema: d.schema, pool: d.pool, owned: false, input: d }); continue; }
        if (!d.connectionString) throw storeError(STORE_MIGRATION_INVALID, `the ${KIND_LABEL[kind]} destination needs a pool or a connection string.`);
        const pool = new pg.Pool(buildPgPoolConfig({ connectionString: d.connectionString, useManagedIdentity: d.useManagedIdentity, aadUser: d.aadUser, max: 3 }));
        pool.on("error", () => {});
        out.push({ kind, schema: d.schema, pool, owned: true, input: d });
    }
    return out;
}

async function closeDestinations(open: OpenDestination[]): Promise<void> {
    for (const d of open) if (d.owned) await d.pool.end().catch(() => {});
}

async function resolveDestination(d: OpenDestination): Promise<ResolvedDestination> {
    const { rows: [row] } = await d.pool.query(
        "SELECT current_database() AS database, COALESCE(host(inet_server_addr()), 'local') || ':' || COALESCE(inet_server_port()::text, '') AS server");
    // The cluster's own identifier stays the same after a failover; the address does not. A server that does not offer it
    // to this role is named by its address.
    const system = await d.pool.query("SELECT system_identifier::text AS id FROM pg_control_system()").then((r: any) => r.rows[0]?.id, (error: any) => {
        // insufficient_privilege, undefined_function, feature_not_supported. Any other failure must not change the name.
        if (["42501", "42883", "0A000"].includes(String(error?.code))) return null;
        throw error;
    });
    return { kind: d.kind, server: system ? `system:${system}` : String(row.server), database: String(row.database), schema: d.schema };
}

function sameDestination(a: ResolvedDestination, b: ResolvedDestination): boolean {
    return a.server === b.server && a.database === b.database && a.schema === b.schema;
}

function canonicalDestinations(list: ResolvedDestination[]): ResolvedDestination[] {
    return [...list].sort((a, b) => a.kind.localeCompare(b.kind)).map((d) => ({ kind: d.kind, server: d.server, database: d.database, schema: d.schema }));
}

// ─── Exclusion checks (operator-supplied roles; PilotSwarm checks, provisions nothing) ───────────────────────────

export interface ExclusionCheckContext {
    destination: ResolvedDestination;
    /**
     * blocked: the old generation is denied (its roles cannot log in or connect); drained: nothing of it is left
     * (backends, prepared transactions, queue leases); opening: the effective permissions before the store is served
     * again (inside the opening transaction for the session catalog).
     */
    phase: "blocked" | "drained" | "opening";
    /** A connection to the destination's database (from the destination pool). */
    db: any;
    approvedRoles: readonly string[];
    /** pids of this migration's own connections (excluded from the backend check). */
    ownPids: readonly number[];
}

export interface ExclusionCheckResult {
    ok: boolean;
    /** Why it refused (plain text, no secret). */
    reason?: string;
    /** Evidence recorded with the transition (JSON, no secret). */
    evidence: Record<string, unknown>;
}

/** A live-exclusion check run on every destination in each phase, on the first run and on every resume. */
export type StoreExclusionCheck = (context: ExclusionCheckContext) => Promise<ExclusionCheckResult>;

export interface LiveExclusionOptions {
    /** Roles that must not be able to log in or connect (the old generation's runtime logins). */
    deniedRoles?: readonly string[];
    /** Gap between the two backend samples (ms). Default 500. */
    sampleGapMs?: number;
}

/**
 * The live-exclusion check PilotSwarm provides, on the destination's database. Phase blocked: each denied role cannot
 * log in and has no CONNECT. Phase drained: (1) no client backend whose authenticated role (pg_stat_activity.usename)
 * is outside the approved roles, sampled twice; (2) no prepared transaction; (3) on the queue, no unexpired lease (a
 * lease carries no role, so any unexpired lease refuses). Phase opening: nothing (the operator supplies its effective
 * permission checks).
 */
export function liveExclusionCheck(options: LiveExclusionOptions = {}): StoreExclusionCheck {
    const gap = Number.isFinite(options.sampleGapMs) ? Math.max(0, Number(options.sampleGapMs)) : 500;
    const denied = [...new Set(options.deniedRoles ?? [])];
    return async ({ destination, db, approvedRoles, ownPids, phase }) => {
        const approved = new Set(approvedRoles);
        const problems: string[] = [];
        if (phase === "opening") return { ok: true, evidence: { check: "live-exclusion", phase, destination } };
        if (phase === "blocked") {
            const deniedState: Array<{ role: string; exists: boolean; canLogin: boolean | null; connect: boolean | null }> = [];
            for (const role of denied) {
                const { rows: [r] } = await db.query(
                    `SELECT rolcanlogin, has_database_privilege(oid, current_database(), 'CONNECT') AS connect FROM pg_roles WHERE rolname = $1`, [role]);
                deniedState.push({ role, exists: Boolean(r), canLogin: r ? r.rolcanlogin === true : null, connect: r ? r.connect === true : null });
                if (r && (r.rolcanlogin === true || r.connect === true)) problems.push(`denied role ${role} can still ${r.rolcanlogin ? "log in" : "connect"}`);
            }
            return { ok: problems.length === 0, ...(problems.length ? { reason: problems.join("; ") } : {}),
                evidence: { check: "live-exclusion", phase, destination, denied: deniedState } };
        }
        const sample = async () => {
            const { rows } = await db.query(
                `SELECT COALESCE(usename::text, '(unknown)') AS role, count(*)::int AS backends
                   FROM pg_stat_activity
                  WHERE datname = current_database() AND backend_type = 'client backend' AND NOT (pid = ANY($1::int[]))
                  GROUP BY 1 ORDER BY 1`, [[...ownPids]]);
            return Object.fromEntries(rows.map((r: any) => [r.role, r.backends]));
        };
        const samples: Array<{ at: string; roles: Record<string, number> }> = [];
        samples.push({ at: new Date().toISOString(), roles: await sample() });
        await new Promise((resolve) => setTimeout(resolve, gap));
        samples.push({ at: new Date().toISOString(), roles: await sample() });
        const outside = [...new Set(samples.flatMap((s) => Object.keys(s.roles)).filter((role) => !approved.has(role)))].sort();
        if (outside.length) problems.push(`backends of role(s) ${outside.join(", ")} outside the approved roles`);
        const { rows: [prepared] } = await db.query("SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE database = current_database()");
        if (prepared.n > 0) problems.push(`${prepared.n} prepared transaction(s)`);
        const leases: Record<string, number> = {};
        if (destination.kind === "queue") {
            for (const table of DUROXIDE_LEASE_TABLES) {
                const { rows: [present] } = await db.query("SELECT to_regclass($1) IS NOT NULL AS present", [`${quoteIdent(destination.schema)}.${table}`]);
                if (present?.present !== true) continue;
                const { rows: [n] } = await db.query(
                    `SELECT count(*)::int AS n FROM ${quoteIdent(destination.schema)}.${table}
                      WHERE locked_until IS NOT NULL AND locked_until > (extract(epoch FROM clock_timestamp()) * 1000)::bigint`);
                leases[table] = n.n;
                if (n.n > 0) problems.push(`${n.n} unexpired lease(s) in ${table}`);
            }
        }
        return {
            ok: problems.length === 0,
            ...(problems.length ? { reason: problems.join("; ") } : {}),
            evidence: { check: "live-exclusion", phase, destination, samples, preparedTransactions: prepared.n, leases },
        };
    };
}

// ─── Lock and transition record ────────────────────────────────────────────

function lockIds(key: number): { classid: number; objid: number } {
    // pg_try_advisory_lock(bigint) of a 32-bit key: the high word is 0 or 0xFFFFFFFF, the low word the key.
    return { classid: key < 0 ? 4294967295 : 0, objid: key >>> 0 };
}

async function acquireTransitionLock(client: any, schema: string): Promise<number> {
    const key = hashSchemaName(schema, CMS_LOCK_SEED);
    for (;;) {
        const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [key]);
        if (rows[0]?.locked === true) return key;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

async function assertLockHeld(client: any, key: number, schema: string): Promise<void> {
    const { classid, objid } = lockIds(key);
    let held = false;
    try {
        const { rows } = await client.query(
            `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                 AND classid = $1::oid AND objid = $2::oid AND objsubid = 1) AS held`, [classid, objid]);
        held = rows[0]?.held === true;
    } catch {
        held = false;
    }
    if (!held) {
        throw storeError(STORE_TRANSITION_LOCK_LOST, `the migration lock of ${schema} is no longer held; nothing more was written.`
            + " Run the explicit migration again: it reacquires the lock and revalidates.", { schema });
    }
}

async function transitionRows(client: any, schema: string): Promise<any[]> {
    const { rows: [present] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [`${quoteIdent(schema)}.store_transition`]);
    if (present?.present !== true) return [];
    const { rows } = await client.query(`SELECT * FROM ${quoteIdent(schema)}.store_transition ORDER BY target FOR UPDATE`);
    return rows;
}

/** The caller's external lock (the cluster Lease a rollout job holds), with its fencing token. */
export interface StoreLease {
    /** Monotonic lock generation (for a Kubernetes Lease: its transition count). A resume needs a newer one. */
    token: number | bigint | string;
    /** Throws when the external lock is no longer held; called before and inside every write. */
    assertHeld?: () => Promise<void>;
}

interface TransitionWriter {
    client: any;
    key: number;
    schema: string;
    token: bigint;
    lease?: StoreLease;
    onState?: (state: StoreTransitionState) => Promise<void>;
}

/** Both locks: the database migration lock on the writer's connection, and the caller's external lock. */
async function assertHolder(w: TransitionWriter): Promise<void> {
    await assertLockHeld(w.client, w.key, w.schema);
    if (!w.lease?.assertHeld) return;
    try {
        await w.lease.assertHeld();
    } catch (error) {
        throw storeError(STORE_TRANSITION_LOCK_LOST, `the external lock (lease) of the migration of ${w.schema} is no longer held`
            + ` (${String((error as Error)?.message ?? error).slice(0, 200)}); nothing more was written. Run the explicit migration`
            + " again: it reacquires both locks and revalidates.", { schema: w.schema });
    }
}

/** Inside a transaction on `db` (the writer's connection): the record's row lock and the fencing token. */
async function checkFence(w: TransitionWriter, db: any): Promise<StoreTransitionState> {
    const { rows: [row] } = await db.query(
        `SELECT state, fencing_token::text AS token FROM ${quoteIdent(w.schema)}.store_transition WHERE target = $1 FOR UPDATE`, [STORE_TRANSITION_TARGET]);
    if (!row) {
        throw storeError(STORE_TRANSITION_MISMATCH, `the transition record to ${STORE_TRANSITION_TARGET} of ${w.schema} is missing; nothing was written.`,
            { schema: w.schema });
    }
    if (BigInt(row.token) !== w.token) {
        throw storeError(STORE_TRANSITION_FENCED, `the migration of ${w.schema} with fencing token ${w.token} is no longer the holder`
            + ` (the record has ${row.token}); nothing more was written.`, { schema: w.schema, token: String(w.token), recorded: row.token });
    }
    return row.state;
}

/** One write of the record: both locks before, then in one transaction the row lock and fencing token, the change, both locks again. */
async function writeRecord(w: TransitionWriter, change: (state: StoreTransitionState) => Promise<void>): Promise<void> {
    await assertHolder(w);
    await w.client.query("BEGIN");
    try {
        const state = await checkFence(w, w.client);
        await change(state);
        await assertHolder(w);
        await w.client.query("COMMIT");
    } catch (error) {
        await w.client.query("ROLLBACK").catch(() => {});
        // A write that failed because a lock went away reports the lost lock (the transaction is rolled back).
        if ((error as { code?: string })?.code !== STORE_TRANSITION_LOCK_LOST) await assertHolder(w);
        throw error;
    }
}

async function appendEvidence(w: TransitionWriter, entry: Record<string, unknown>): Promise<void> {
    await writeRecord(w, async () => {
        await w.client.query(`UPDATE ${quoteIdent(w.schema)}.store_transition SET evidence = evidence || $2::jsonb, updated_at = now() WHERE target = $1`,
            [STORE_TRANSITION_TARGET, JSON.stringify([entry])]);
    });
}

/** Move the record forward to `to` (a record already there or beyond stays), with its evidence. */
async function advance(w: TransitionWriter, to: StoreTransitionState, entry: Record<string, unknown> = {}): Promise<void> {
    await writeRecord(w, async (state) => {
        if (stateIndex(state) >= stateIndex(to)) return;
        await w.client.query(
            `UPDATE ${quoteIdent(w.schema)}.store_transition SET state = $2, evidence = evidence || $3::jsonb, updated_at = now()${to === "done" ? ", completed_at = now()" : ""} WHERE target = $1`,
            [STORE_TRANSITION_TARGET, to, JSON.stringify([{ at: new Date().toISOString(), state: to, ...entry }])]);
    });
    await w.onState?.(to);
}

/** Run `work` under both locks: a failure while a lock is gone reports the lost lock, not the connection error. */
async function underLocks<T>(w: TransitionWriter, work: () => Promise<T>): Promise<T> {
    await assertHolder(w);
    try {
        return await work();
    } catch (error) {
        if ((error as { code?: string })?.code !== STORE_TRANSITION_LOCK_LOST) await assertHolder(w);
        throw error;
    }
}

/** The fence for one session catalog migration (inside its transaction) and the check before every other write. */
function migrationFence(w: TransitionWriter) {
    return {
        beforeEach: async () => {
            await assertHolder(w);
            const { rows: [row] } = await w.client.query(
                `SELECT fencing_token::text AS token FROM ${quoteIdent(w.schema)}.store_transition WHERE target = $1`, [STORE_TRANSITION_TARGET]);
            if (!row || BigInt(row.token) !== w.token) {
                throw storeError(STORE_TRANSITION_FENCED, `the migration of ${w.schema} with fencing token ${w.token} is no longer the holder`
                    + `${row ? ` (the record has ${row.token})` : ""}; nothing more was written.`, { schema: w.schema });
            }
        },
        inTransaction: async (client: any) => {
            if (client !== w.client) throw storeError(STORE_TRANSITION_LOCK_LOST, `the migration of ${w.schema} left its locked connection; nothing was written.`);
            await checkFence(w, client);
        },
    };
}

function defaultHolder(): string {
    return `${hostname()}:${process.pid}`;
}

function sortedJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortedJson);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((k) => [k, sortedJson((value as Record<string, unknown>)[k])]));
    }
    return value;
}
/** Equal as JSON values (jsonb returns object keys in its own order). */
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(sortedJson(a)) === JSON.stringify(sortedJson(b));

/**
 * The opening step (verifying -> done), one transaction under both locks: the record's row lock and fencing token, the
 * operator's opening checks (effective permissions; the session catalog's inside this transaction), the complete
 * history of every destination, then state done. Any failure or lost lock rolls it back: the record stays verifying
 * and the store stays closed.
 */
async function openStore(w: TransitionWriter, open: OpenDestination[], checks: readonly StoreExclusionCheck[],
    context: { destinations: ResolvedDestination[]; approvedRoles: readonly string[]; ownPids: readonly number[] }): Promise<void> {
    await writeRecord(w, async (state) => {
        if (state !== "verifying") {
            throw storeError(STORE_TRANSITION_MISMATCH, `the transition of ${w.schema} is ${state}, not verifying; it is not opened.`, { schema: w.schema });
        }
        const entries: Array<Record<string, unknown>> = [];
        const failures: string[] = [];
        for (const destination of context.destinations) {
            const d = open.find((o) => o.kind === destination.kind)!;
            const db = d.kind === "cms" ? w.client : d.pool;
            for (const check of checks) {
                const result = await check({ destination, db, approvedRoles: context.approvedRoles, ownPids: context.ownPids, phase: "opening" });
                entries.push({ ...result.evidence, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) });
                if (!result.ok) failures.push(`${destination.kind} ${destination.database}/${destination.schema}: ${result.reason ?? "refused"}`);
            }
            refuseUnlessComplete(d.kind, d.schema, await checkHistory(db, d.kind, d.schema));
        }
        if (failures.length) {
            throw storeError(STORE_EXCLUSION_FAILED, `the store ${w.schema} is not opened (it stays verifying and closed): ${failures.join("; ")}`,
                { schema: w.schema });
        }
        await w.client.query(
            `UPDATE ${quoteIdent(w.schema)}.store_transition SET state = 'done', evidence = evidence || $2::jsonb, updated_at = now(), completed_at = now() WHERE target = $1`,
            [STORE_TRANSITION_TARGET, JSON.stringify([{ at: new Date().toISOString(), state: "done", checks: entries }])]);
    });
    await w.onState?.("done");
}

// ─── New store ─────────────────────────────────────────────────────────────

export interface InitializeNewStoreOptions extends StoreDestinations {
    holder?: string;
}

export interface StoreLifecycleResult {
    target: string;
    state: "done" | "up-to-date" | "dry-run";
    applied: Record<StoreKind, string[]>;
    destinations: ResolvedDestination[];
    pending?: Record<StoreKind, string[]>;
    evidence?: unknown[];
}

/**
 * Install the duroxide queue: duroxide applies its own migrations when it connects. It runs in a child process because
 * duroxide's provider keeps its connections open for the life of the process.
 */
async function installQueue(queue: NonNullable<StoreDestinations["queue"]>): Promise<void> {
    const { spawn } = await import("node:child_process");
    const duroxidePath = createRequire(import.meta.url).resolve("duroxide");
    let args: Record<string, unknown> = { mode: "plain", url: queue.connectionString, schema: queue.schema };
    if (queue.useManagedIdentity) {
        const parsed = parsePostgresUrl(queue.connectionString);
        args = { mode: "entra", host: parsed.host, port: parsed.port, database: parsed.database,
            user: resolveAadPostgresUser(parsed, queue.aadUser), schema: queue.schema };
    }
    const script = `
const { PostgresProvider } = require(${JSON.stringify(duroxidePath)});
const a = JSON.parse(process.env.PS_QUEUE_INSTALL);
(a.mode === "entra" ? PostgresProvider.connectWithSchemaAndEntra(a.host, a.port, a.database, a.user, a.schema)
                    : PostgresProvider.connectWithSchema(a.url, a.schema))
  .then(() => process.exit(0), (e) => { process.stderr.write(String((e && e.message) || e)); process.exit(1); });`;
    await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script], {
            env: { ...process.env, PS_QUEUE_INSTALL: JSON.stringify(args) },
            stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the queue install failed: ${stderr.slice(0, 500) || `exit ${code}`}`))));
    });
}

/**
 * Create a new store: a plain CREATE SCHEMA per destination proves each is new (any existing schema stops it, and the
 * schemas this call created are dropped again, empty); then the transition record (kind initialize) is written, the
 * session catalog, facts and queue are installed to this build's generation (the floor is written by 0114) and the
 * record is set to done. An interrupted initialization stays refused everywhere; drop its schemas and run it again.
 */
export async function initializeNewStore(options: InitializeNewStoreOptions): Promise<StoreLifecycleResult> {
    const open = await openDestinations(options);
    const created: OpenDestination[] = [];
    let lockClient: any = null;
    try {
        const resolved = canonicalDestinations(await Promise.all(open.map(resolveDestination)));
        for (let i = 0; i < resolved.length; i++) {
            for (let j = i + 1; j < resolved.length; j++) {
                if (sameDestination(resolved[i], resolved[j])) {
                    throw storeError(STORE_MIGRATION_INVALID, `the ${resolved[i].kind} and ${resolved[j].kind} destinations are the same schema ${resolved[i].schema}.`);
                }
            }
        }
        for (const d of open) {
            try {
                await d.pool.query(`CREATE SCHEMA ${quoteIdent(d.schema)}`);
                created.push(d);
            } catch (error) {
                if ((error as { code?: string })?.code === "42P06") {
                    for (const c of created.reverse()) await c.pool.query(`DROP SCHEMA ${quoteIdent(c.schema)}`).catch(() => {});
                    created.length = 0;
                    throw storeError(STORE_NOT_NEW, `the ${KIND_LABEL[d.kind]} schema ${d.schema} already exists, so this is not a new`
                        + " store; nothing was created. Use the explicit migration for an existing store.", { kind: d.kind, schema: d.schema });
                }
                throw error;
            }
        }
        const cms = open.find((d) => d.kind === "cms")!;
        lockClient = await cms.pool.connect();
        // A terminated lock connection surfaces as the failed query (a lost lock), not as an unhandled error.
        lockClient.on("error", () => {});
        const key = await acquireTransitionLock(lockClient, cms.schema);
        const holder = options.holder ?? defaultHolder();
        // The record first, in one transaction (state open, fencing token 1): the new store is closed until it is done.
        await lockClient.query("BEGIN");
        try {
            await lockClient.query(storeTransitionTableSql(cms.schema));
            await lockClient.query(
                `INSERT INTO ${quoteIdent(cms.schema)}.store_transition (target, kind, destinations, approved_roles, evidence, state, fencing_token, holder)
                 VALUES ($1, 'initialize', $2::jsonb, '[]'::jsonb, $3::jsonb, 'open', 1, $4)`,
                [STORE_TRANSITION_TARGET, JSON.stringify(resolved),
                    JSON.stringify([{ at: new Date().toISOString(), state: "open", check: "new-store", created: resolved, holder, token: "1" }]), holder]);
            await lockClient.query("COMMIT");
        } catch (error) {
            await lockClient.query("ROLLBACK").catch(() => {});
            throw error;
        }
        const w: TransitionWriter = { client: lockClient, key, schema: cms.schema, token: 1n };
        // A new store has nothing to block or drain: open -> migrating.
        await advance(w, "migrating");
        const fence = migrationFence(w);
        const applied: Record<StoreKind, string[]> = { cms: [], facts: [], queue: [] };
        applied.cms = (await checkHistory(lockClient, "cms", cms.schema)).pending;
        await underLocks(w, async () => {
            await runCmsMigrations(cms.pool, cms.schema, {}, { lockedClient: lockClient, ...fence });
            const facts = open.find((d) => d.kind === "facts");
            if (facts) {
                applied.facts = (await checkHistory(facts.pool, "facts", facts.schema)).pending;
                await runFactsMigrations(facts.pool, facts.schema, { beforeEach: fence.beforeEach });
            }
            if (options.queue) {
                await fence.beforeEach();
                applied.queue = DUROXIDE_QUEUE_HISTORY.map(([v]) => String(v));
                await installQueue(options.queue);
                await fence.beforeEach();
            }
            for (const d of open) refuseUnlessComplete(d.kind, d.schema, await checkHistory(d.kind === "cms" ? lockClient : d.pool, d.kind, d.schema));
        });
        await advance(w, "verifying");
        await openStore(w, open, [], { destinations: resolved, approvedRoles: [], ownPids: [] });
        return { target: STORE_TRANSITION_TARGET, state: "done", applied, destinations: resolved };
    } finally {
        if (lockClient) {
            let broken: unknown = null;
            await lockClient.query("SELECT pg_advisory_unlock_all()").catch((error: unknown) => { broken = error; });
            lockClient.release(broken ? true : undefined);
        }
        await closeDestinations(open);
    }
}

// ─── Explicit migration ────────────────────────────────────────────────────

export interface MigrateStoreOptions extends StoreDestinations {
    /** The roles that may stay connected to the destinations (the migrator's own role is always added). Required. */
    approvedRoles: readonly string[];
    /**
     * Checks run on every destination in each phase (blocked, drained, opening), on the first run and on every resume.
     * Default: liveExclusionCheck().
     */
    checks?: readonly StoreExclusionCheck[];
    /**
     * The caller's external lock (a rollout job's cluster Lease) and its fencing token. Without it the fencing token is
     * the recorded one plus one (the database lock alone). A resume's token must be newer than the recorded one.
     */
    lease?: StoreLease;
    /** Roles the default check requires to be unable to log in or connect (ignored when `checks` is given). */
    deniedRoles?: readonly string[];
    /** The identity registry whose default binds the rows of a main-0113 store (0115). Default: this process's. */
    registry?: SealedIdentityRegistry;
    holder?: string;
    /** Checks and reports only; writes nothing. */
    dryRun?: boolean;
    /** @internal Called after the transition record is written and before the first change (tests: a lost lock). */
    afterRecord?: () => Promise<void>;
    /** @internal Called after each state the record reaches in this run (tests: a lost lock at each state). */
    onState?: (state: StoreTransitionState) => Promise<void>;
}

/**
 * The explicit operator migration of an existing store (CMS, facts, queue). Under the CMS migration lock: refuse a store
 * whose floor is above this build or whose history is unknown; compute what is pending; collect the live-exclusion
 * evidence on every destination it will change (any failure refuses before any change); write the transition record
 * before any change, or on resume compare it (another target, kind, destination set or approved-role set refuses) and
 * append the new evidence; apply the pending migrations, checking before each one that the lock is still held; verify
 * the complete histories; set the record to done.
 */
export async function migrateStore(options: MigrateStoreOptions): Promise<StoreLifecycleResult> {
    if (!Array.isArray(options.approvedRoles) || options.approvedRoles.length === 0
        || options.approvedRoles.some((r) => typeof r !== "string" || r.trim() === "")) {
        throw storeError(STORE_MIGRATION_INVALID, "the explicit migration needs the approved roles (the operator's list of roles that may stay connected).");
    }
    if (options.lease) {
        const raw = String(options.lease.token ?? "");
        if (!/^[0-9]{1,18}$/.test(raw) || BigInt(raw) < 1n) {
            throw storeError(STORE_MIGRATION_INVALID, "the lease fencing token must be a whole number of at least 1.");
        }
    }
    const open = await openDestinations(options);
    let lockClient: any = null;
    const ownPids: number[] = [];
    try {
        const resolved = canonicalDestinations(await Promise.all(open.map(resolveDestination)));
        const cms = open.find((d) => d.kind === "cms")!;
        lockClient = await cms.pool.connect();
        // A terminated lock connection surfaces as the failed query (a lost lock), not as an unhandled error.
        lockClient.on("error", () => {});
        const key = await acquireTransitionLock(lockClient, cms.schema);
        const { rows: [me] } = await lockClient.query("SELECT pg_backend_pid() AS pid, session_user::text AS role");
        ownPids.push(Number(me.pid));
        const approvedRoles = [...new Set([...options.approvedRoles, String(me.role)])].sort();

        await assertStoreReaderFloor(lockClient, cms.schema);
        const pending: Record<StoreKind, string[]> = { cms: [], facts: [], queue: [] };
        for (const d of open) {
            const db = d.kind === "cms" ? lockClient : d.pool;
            const check = await checkHistory(db, d.kind, d.schema);
            if (check.state === "invalid") {
                if (d.kind === "cms") assertNoMixedIdentityHistory(d.schema, (await readHistory(db, "cms", d.schema) ?? []).map(([version, name]) => ({ version, name })));
                refuseUnlessComplete(d.kind, d.schema, check);
            }
            if (check.state === "absent" || check.state === "empty") {
                throw storeError(STORE_NOT_INITIALIZED, `the ${KIND_LABEL[d.kind]} store ${d.schema} has no migration history; the explicit`
                    + " migration changes existing stores only. Create a new store with the store initializer.", { kind: d.kind, schema: d.schema });
            }
            pending[d.kind] = check.pending;
        }
        const rows = await transitionRows(lockClient, cms.schema);
        const other = rows.find((r) => r.state !== "done" && r.target !== STORE_TRANSITION_TARGET);
        if (other) {
            throw storeError(STORE_TRANSITION_MISMATCH, `the store ${cms.schema} has an incomplete transition to ${other.target}, not`
                + ` ${STORE_TRANSITION_TARGET}; this build does not continue it.`, { schema: cms.schema });
        }
        const mine = rows.find((r) => r.target === STORE_TRANSITION_TARGET) ?? null;
        const nothingPending = Object.values(pending).every((list) => list.length === 0);
        if (nothingPending && (!mine || mine.state === "done")) {
            return { target: STORE_TRANSITION_TARGET, state: "up-to-date", applied: { cms: [], facts: [], queue: [] }, destinations: resolved, pending };
        }
        if (mine && mine.kind !== "migrate") {
            throw storeError(STORE_TRANSITION_MISMATCH, `the store ${cms.schema} has an incomplete initialization; drop its schemas and`
                + " initialize again.", { schema: cms.schema });
        }
        if (mine && (!sameJson(mine.destinations, resolved) || !sameJson(mine.approved_roles, approvedRoles))) {
            throw storeError(STORE_TRANSITION_MISMATCH, `the transition to ${STORE_TRANSITION_TARGET} of ${cms.schema} was started for`
                + " another destination set or other approved roles; it is not continued with these. Run it with the recorded ones.",
                { schema: cms.schema });
        }

        // The fencing token: the caller's lease generation, or the recorded one plus one. A resume needs a newer one.
        const recorded = mine ? BigInt(mine.fencing_token) : 0n;
        let token: bigint;
        if (options.lease) {
            token = BigInt(String(options.lease.token));
            if (token <= recorded) {
                throw storeError(STORE_TRANSITION_FENCED, `the fencing token ${token} is not newer than the recorded ${recorded} of the transition`
                    + ` of ${cms.schema}; a resume reacquires the lease and uses its newer token. Nothing was written.`,
                    { schema: cms.schema, token: String(token), recorded: String(recorded) });
            }
        } else {
            token = recorded + 1n;
        }
        const holder = options.holder ?? defaultHolder();
        const w: TransitionWriter = { client: lockClient, key, schema: cms.schema, token, lease: options.lease, onState: options.onState };

        // Live evidence of one phase on every destination (the queue always), with this run's context.
        const checks = options.checks ?? [liveExclusionCheck({ deniedRoles: options.deniedRoles })];
        const collect = async (phase: "blocked" | "drained") => {
            const entries: Array<Record<string, unknown>> = [];
            const failures: string[] = [];
            for (const destination of resolved) {
                const d = open.find((o) => o.kind === destination.kind)!;
                const db = d.kind === "cms" ? lockClient : d.pool;
                for (const check of checks) {
                    const result = await check({ destination, db, approvedRoles, ownPids, phase });
                    entries.push({ ...result.evidence, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) });
                    if (!result.ok) failures.push(`${destination.kind} ${destination.database}/${destination.schema}: ${result.reason ?? "refused"}`);
                }
            }
            return { entries, failures };
        };
        const refuse = (phase: string, failures: string[], evidence: unknown) => storeError(STORE_EXCLUSION_FAILED,
            `the explicit migration of ${cms.schema} is refused at ${phase}`
            + `${options.dryRun ? "" : ` (the store stays closed at state ${phase === "blocked" ? "open or later" : "blocked or later"})`}: ${failures.join("; ")}`,
            { schema: cms.schema, evidence });
        if (options.dryRun) {
            const evidence: Array<Record<string, unknown>> = [];
            for (const phase of ["blocked", "drained"] as const) {
                const { entries, failures } = await collect(phase);
                evidence.push({ at: new Date().toISOString(), phase, checks: entries });
                if (failures.length) throw refuse(phase, failures, evidence);
            }
            return { target: STORE_TRANSITION_TARGET, state: "dry-run", applied: { cms: [], facts: [], queue: [] }, destinations: resolved, pending, evidence };
        }

        // The opening record, one transaction, before any change: from here the store is closed until done.
        await assertHolder(w);
        const opening = { at: new Date().toISOString(), state: mine ? mine.state : "open", resume: Boolean(mine), holder, token: String(token),
            migrator: String(me.role), pending };
        await lockClient.query("BEGIN");
        try {
            await lockClient.query(storeTransitionTableSql(cms.schema));
            if (mine) {
                const { rows: [row] } = await lockClient.query(
                    `SELECT fencing_token::text AS token FROM ${quoteIdent(cms.schema)}.store_transition WHERE target = $1 FOR UPDATE`, [STORE_TRANSITION_TARGET]);
                if (BigInt(row.token) !== recorded) {
                    throw storeError(STORE_TRANSITION_FENCED, `the transition of ${cms.schema} changed holder meanwhile (token ${row.token}); nothing was written.`,
                        { schema: cms.schema });
                }
                await lockClient.query(
                    `UPDATE ${quoteIdent(cms.schema)}.store_transition SET fencing_token = $2, holder = $3, evidence = evidence || $4::jsonb, updated_at = now() WHERE target = $1`,
                    [STORE_TRANSITION_TARGET, String(token), holder, JSON.stringify([opening])]);
            } else {
                await lockClient.query(
                    `INSERT INTO ${quoteIdent(cms.schema)}.store_transition (target, kind, destinations, approved_roles, evidence, state, fencing_token, holder)
                     VALUES ($1, 'migrate', $2::jsonb, $3::jsonb, $4::jsonb, 'open', $5, $6)`,
                    [STORE_TRANSITION_TARGET, JSON.stringify(resolved), JSON.stringify(approvedRoles), JSON.stringify([opening]), String(token), holder]);
            }
            await assertHolder(w);
            await lockClient.query("COMMIT");
        } catch (error) {
            await lockClient.query("ROLLBACK").catch(() => {});
            throw error;
        }
        await options.afterRecord?.();
        if (!mine) await options.onState?.("open");

        // blocked, then drained: the live evidence of every destination, recollected on every run (a resume too).
        const evidence: Array<Record<string, unknown>> = [];
        for (const phase of ["blocked", "drained"] as const) {
            const { entries, failures } = await underLocks(w, () => collect(phase));
            const entry = { at: new Date().toISOString(), phase, ok: failures.length === 0, checks: entries };
            evidence.push(entry);
            if (failures.length) {
                await appendEvidence(w, entry);
                throw refuse(phase, failures, evidence);
            }
            await advance(w, phase, { checks: entries });
            if (mine && stateIndex(mine.state) >= stateIndex(phase)) await appendEvidence(w, entry);
        }

        // migrating: every migration checks both locks and the fencing token (the catalog's inside its transaction).
        await advance(w, "migrating", { pending });
        const fence = migrationFence(w);
        const registry = options.registry ?? identityRegistry();
        const tools = [...declaredToolIdentities().values(), ...[...declaredMcpToolIdentities().values()].flatMap((server) => [...server.values()])];
        await underLocks(w, async () => {
            await runCmsMigrations(cms.pool, cms.schema, { identityUpgrade: identityUpgradeDefault(registry, { tools }) }, { lockedClient: lockClient, ...fence });
            const facts = open.find((d) => d.kind === "facts");
            if (facts) await runFactsMigrations(facts.pool, facts.schema, { beforeEach: fence.beforeEach });
            if (pending.queue.length && options.queue) {
                await fence.beforeEach();
                await installQueue(options.queue);
                await fence.beforeEach();
            }
            for (const d of open) refuseUnlessComplete(d.kind, d.schema, await checkHistory(d.kind === "cms" ? lockClient : d.pool, d.kind, d.schema));
        });
        await advance(w, "verifying");
        await openStore(w, open, checks, { destinations: resolved, approvedRoles, ownPids });
        return { target: STORE_TRANSITION_TARGET, state: "done", applied: pending, destinations: resolved, evidence };
    } finally {
        if (lockClient) {
            let broken: unknown = null;
            await lockClient.query("SELECT pg_advisory_unlock_all()").catch((error: unknown) => { broken = error; });
            lockClient.release(broken ? true : undefined);
        }
        await closeDestinations(open);
    }
}

/** Read-only status for operators: each destination's history state and the transition records. */
export async function storeStatus(options: StoreDestinations): Promise<Record<string, unknown>> {
    const open = await openDestinations(options);
    try {
        const out: Record<string, unknown> = { target: STORE_TRANSITION_TARGET, generation: STORE_READER_GENERATION };
        for (const d of open) {
            const check = await checkHistory(d.pool, d.kind, d.schema);
            out[d.kind] = { schema: d.schema, state: check.state, pending: check.pending, unknown: check.unknown };
        }
        const cms = open.find((d) => d.kind === "cms")!;
        const { rows: [present] } = await cms.pool.query("SELECT to_regclass($1) IS NOT NULL AS present", [`${quoteIdent(cms.schema)}.store_transition`]);
        out.transitions = present?.present === true
            ? (await cms.pool.query(`SELECT target, kind, state, holder, started_at, completed_at FROM ${quoteIdent(cms.schema)}.store_transition ORDER BY target`)).rows
            : [];
        return out;
    } finally {
        await closeDestinations(open);
    }
}
