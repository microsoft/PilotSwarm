/**
 * WO-SEC-14 / WO-SEC-15: rotation of a facts store's identity.
 *
 * A clone or restore of the facts database carries the store id (facts_identity_store) and every
 * readiness stamp. A logical copy into another server is caught by the server identity (facts
 * 0020); a physical or point-in-time restore keeps the system identifier, so it is caught by the
 * deployment pin kept outside the database (PILOTSWARM_IDENTITY_FACTS_STORE_PIN). Every clone or
 * restore must run this rotation, a reconcile and a pin update before it serves traffic
 * (docs/developer/deploy/identity-store-rotation.md).
 *
 * The rotation, in one transaction:
 * 1. facts_identity_store_rotate(): a new store id bound to the live server identity and a new
 *    store generation (facts 0021); every readiness row moves to 'pending' with its stamp cleared.
 *    Reads and identity admission stay closed until each store reconciles again (its timer or its
 *    next initialize); a reconcile that began before the rotation can no longer open a row.
 * 2. Every session catalog registered with this facts store (facts_identity_cms) whose binding
 *    (CMS 0108) is absent or names this facts schema is bound to the new store id and server
 *    identity. A binding for another facts schema is left alone (that catalog stays refused).
 * 3. The new pin entry of the store is returned (`pin`): the deployment must set it before reads open.
 *
 * Authority comes from the database role (WO-SEC-15), not from the caller: only the owner of the
 * identity tables (or a member of it) or a member of the pilotswarm_identity_admin role may
 * EXECUTE the rotation and write the store, readiness and binding tables (facts 0021, CMS 0109).
 * A database refusal (42501) is answered IDENTITY_ADMIN_REQUIRED/403. The viewer must also be an
 * administrator (`isAdmin === true`), checked first; it is never sufficient on its own.
 */

import { IDENTITY_ADMIN_REQUIRED, IdentitySessionError, identityFactsStorePinEntry } from "./identity-sessions.js";

export interface IdentityStoreRotationOptions {
    /** A node-postgres pool on the facts database (used as given, never closed). */
    pool?: any;
    /** Or a connection string: a one-connection pool is opened and closed by the rotation. */
    connectionString?: string;
    /** The facts schema whose store identity is rotated. */
    factsSchema: string;
}

export interface IdentityStoreRotationResult {
    /** The new store id. */
    storeId: string;
    /** CMS schemas whose catalog binding now names the new store id. */
    rebound: string[];
    /** Readiness rows now pending a fresh reconcile. */
    pending: number;
    /**
     * The new PILOTSWARM_IDENTITY_FACTS_STORE_PIN entry of this store (null when the server address
     * is not readable, e.g. a Unix-socket connection: compute it with identityFactsStorePin).
     */
    pin: string | null;
}

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const ROTATION_LOCK = "pilotswarm-identity-store-rotation:";

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Rotate the store identity of `factsSchema` (see the module comment). Throws
 * IdentitySessionError(IDENTITY_ADMIN_REQUIRED, 403) for any viewer that is not an administrator,
 * before any database access.
 */
export async function rotateIdentityFactsStore(
    viewer: { isAdmin?: unknown } | null | undefined,
    opts: IdentityStoreRotationOptions,
): Promise<IdentityStoreRotationResult> {
    if (!viewer || typeof viewer !== "object" || viewer.isAdmin !== true) {
        throw new IdentitySessionError(
            `${IDENTITY_ADMIN_REQUIRED}: rotating the facts store identity is an owner-only operation`,
            IDENTITY_ADMIN_REQUIRED, 403);
    }
    const factsSchema = typeof opts?.factsSchema === "string" ? opts.factsSchema.trim() : "";
    if (!SCHEMA_NAME.test(factsSchema)) {
        throw new Error("rotateIdentityFactsStore: factsSchema must be a plain schema name");
    }
    const { pool, ownPool } = await openPool(opts, "rotateIdentityFactsStore");
    const f = quote(factsSchema);
    try {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ROTATION_LOCK + factsSchema]);
            const { rows: idRows } = await client.query(`SELECT ${f}.facts_identity_store_rotate()::text AS store_id`);
            const storeId = idRows?.[0]?.store_id;
            const { rows: srvRows } = await client.query(`SELECT ${f}.facts_identity_server_identity() AS server_identity`);
            const serverIdentity = srvRows?.[0]?.server_identity;
            if (typeof storeId !== "string" || !storeId || typeof serverIdentity !== "string" || !serverIdentity) {
                throw new Error("rotateIdentityFactsStore: the rotation returned no store identity");
            }
            const { rows: catalogs } = await client.query(
                `SELECT DISTINCT c.cms_schema FROM ${f}.facts_identity_cms c `
                + `WHERE c.cms_schema IS NOT NULL AND to_regclass(format('%I.identity_facts_binding', c.cms_schema)) IS NOT NULL `
                + `ORDER BY c.cms_schema`);
            const rebound: string[] = [];
            for (const row of catalogs ?? []) {
                const cms = String(row.cms_schema);
                const { rows } = await client.query(
                    `INSERT INTO ${quote(cms)}.identity_facts_binding AS b (facts_schema, store_id, server_identity) `
                    + `VALUES ($1, $2::uuid, $3) `
                    + `ON CONFLICT (singleton) DO UPDATE SET store_id = EXCLUDED.store_id, `
                    + `server_identity = EXCLUDED.server_identity, bound_at = now() `
                    + `WHERE b.facts_schema = EXCLUDED.facts_schema RETURNING b.store_id`,
                    [factsSchema, storeId, serverIdentity]);
                if ((rows?.length ?? 0) > 0) rebound.push(cms);
            }
            const { rows: pendingRows } = await client.query(
                `SELECT count(*)::int AS n FROM ${f}.facts_identity_readiness WHERE state = 'pending'`);
            const { rows: pinRows } = await client.query(livePinQuery(f));
            await client.query("COMMIT");
            return {
                storeId, rebound, pending: Number(pendingRows?.[0]?.n ?? 0),
                pin: identityFactsStorePinEntry(factsSchema, pinRows?.[0] ?? null),
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            if (isPrivilegeRefusal(err)) {
                throw new IdentitySessionError(
                    `${IDENTITY_ADMIN_REQUIRED}: rotating the facts store identity requires the owner of the identity `
                    + `tables or the pilotswarm_identity_admin database role`,
                    IDENTITY_ADMIN_REQUIRED, 403);
            }
            throw err;
        } finally {
            client.release();
        }
    } finally {
        if (ownPool) await pool.end().catch(() => {});
    }
}

/**
 * WO-SEC-15: the live PILOTSWARM_IDENTITY_FACTS_STORE_PIN entry of `factsSchema` (store id, server
 * identity and server address as the facts store sees itself), or null when any part is
 * unreadable (an unbound store, an unreadable pg_control_system, a Unix-socket connection).
 * Read-only.
 */
export async function identityFactsStorePin(opts: IdentityStoreRotationOptions): Promise<string | null> {
    const factsSchema = typeof opts?.factsSchema === "string" ? opts.factsSchema.trim() : "";
    if (!SCHEMA_NAME.test(factsSchema)) {
        throw new Error("identityFactsStorePin: factsSchema must be a plain schema name");
    }
    const { pool, ownPool } = await openPool(opts, "identityFactsStorePin");
    try {
        const { rows } = await pool.query(livePinQuery(quote(factsSchema)));
        return identityFactsStorePinEntry(factsSchema, rows?.[0] ?? null);
    } finally {
        if (ownPool) await pool.end().catch(() => {});
    }
}

function livePinQuery(f: string): string {
    return `SELECT (SELECT t.store_id::text FROM ${f}.facts_identity_store t LIMIT 1) AS uuid, `
        + `${f}.facts_identity_server_identity() AS server, `
        + `host(inet_server_addr()) AS host, inet_server_port() AS port`;
}

function isPrivilegeRefusal(err: unknown): boolean {
    const code = (err as { code?: unknown } | null)?.code;
    const message = String((err as { message?: unknown } | null)?.message ?? "");
    return code === "42501" || /permission denied|IDENTITY_ADMIN_REQUIRED/.test(message);
}

async function openPool(opts: IdentityStoreRotationOptions, caller: string): Promise<{ pool: any; ownPool: boolean }> {
    if (opts?.pool) return { pool: opts.pool, ownPool: false };
    const connectionString = typeof opts?.connectionString === "string" ? opts.connectionString.trim() : "";
    if (!connectionString) throw new Error(`${caller}: a pool or a connectionString is required`);
    const { default: pg } = await import("pg");
    return { pool: new pg.Pool({ connectionString, max: 1 }), ownPool: true };
}
