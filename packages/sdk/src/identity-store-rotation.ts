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
 * 2. WO-SEC-16: the rotation is a maintenance operation scoped to ONE configured pair: the facts
 *    schema and the session catalog (`cmsSchema`) the deployment serves. The catalog must already
 *    be registered with this facts store (facts_identity_cms), else nothing changes. Only that
 *    catalog's binding (CMS 0108), when absent or naming this facts schema, is bound to the new
 *    store id and server identity. Every other catalog keeps its old binding and stays refused
 *    until its own maintenance rotation.
 * 3. The new pin entry of the store is returned (`pin`): the deployment must set it before reads open.
 *
 * Authority comes from the database role (WO-SEC-15), not from the caller: only the owner of the
 * identity tables (or a member of it) or a member of the pilotswarm_identity_admin role may
 * EXECUTE the rotation and write the store, readiness and binding tables (facts 0021, CMS 0109).
 * A database refusal (42501) is answered IDENTITY_ADMIN_REQUIRED/403. The viewer must also be an
 * administrator (`isAdmin === true`), checked first; it is never sufficient on its own.
 */

import {
    IDENTITY_ADMIN_REQUIRED,
    IDENTITY_FACTS_STORE_PIN_ENV,
    IdentitySessionError,
    identityFactsStorePinEntry,
    identityFactsStorePinJson,
} from "./identity-sessions.js";

export interface IdentityStoreRotationOptions {
    /** A node-postgres pool on the facts database (used as given, never closed). */
    pool?: any;
    /** Or a connection string: a one-connection pool is opened and closed by the rotation. */
    connectionString?: string;
    /** The facts schema whose store identity is rotated. */
    factsSchema: string;
    /** WO-SEC-16: the configured session catalog (CMS schema) rebound to the new store identity. */
    cmsSchema?: string;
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
    const cmsSchema = typeof opts?.cmsSchema === "string" ? opts.cmsSchema.trim() : "";
    if (!SCHEMA_NAME.test(cmsSchema)) {
        throw new Error("rotateIdentityFactsStore: cmsSchema must be a plain schema name (the configured session catalog)");
    }
    const { pool, ownPool } = await openPool(opts, "rotateIdentityFactsStore");
    const f = quote(factsSchema);
    try {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ROTATION_LOCK + factsSchema]);
            // WO-SEC-17: only the deployment's approved (facts store, session catalog) pair rotates.
            const { rows: approved } = await client.query(
                `SELECT d.cms_schema FROM ${f}.facts_identity_deployment d WHERE d.singleton IS TRUE`);
            if (approved?.[0]?.cms_schema !== cmsSchema) {
                throw new Error(`rotateIdentityFactsStore: session catalog ${cmsSchema} is not the deployment's approved catalog `
                    + `for facts schema ${factsSchema} (pilotswarm identity set-deployment); nothing was rotated`);
            }
            const { rows: registered } = await client.query(
                `SELECT EXISTS (SELECT 1 FROM ${f}.facts_identity_cms c WHERE c.cms_schema = $1) AS known`, [cmsSchema]);
            if (registered?.[0]?.known !== true) {
                // WO-SEC-16: a flag-on store that was never bound (bootstrap without pg_control_system)
                // cannot register its catalog: the trusted reconcile refuses without a pin, and no pin
                // exists before the first rotation. The maintenance operation registers the configured
                // catalog itself, only while the store is unbound (no server identity) and only when it
                // is a session catalog whose binding is absent or already names this facts schema. The next trusted reconcile attaches it.
                const c = quote(cmsSchema);
                const { rows: shape } = await client.query(
                    `SELECT to_regclass(format('%I.identity_facts_binding', $1::text)) IS NOT NULL AS binding, `
                    + `EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass(format('%I.sessions', $1::text)) `
                    + `AND a.attname = 'identity_mode' AND NOT a.attisdropped) AS sessions`, [cmsSchema]);
                const { rows: unbound } = await client.query(
                    `SELECT NOT EXISTS (SELECT 1 FROM ${f}.facts_identity_store WHERE server_identity IS NOT NULL) AS unbound`);
                let claims = false;
                if (unbound?.[0]?.unbound === true && shape?.[0]?.binding === true && shape?.[0]?.sessions === true) {
                    const { rows: b } = await client.query(`SELECT facts_schema FROM ${c}.identity_facts_binding`);
                    claims = (b?.length ?? 0) === 0 || b.every((r: { facts_schema?: unknown }) => r.facts_schema === factsSchema);
                }
                if (!claims) {
                    throw new Error(`rotateIdentityFactsStore: session catalog ${cmsSchema} is not registered with facts schema `
                        + `${factsSchema}; nothing was rotated`);
                }
                await client.query(
                    `INSERT INTO ${f}.facts_identity_cms (cms_schema) VALUES ($1) ON CONFLICT (cms_schema) DO NOTHING`, [cmsSchema]);
            }
            const { rows: idRows } = await client.query(`SELECT ${f}.facts_identity_store_rotate()::text AS store_id`);
            const storeId = idRows?.[0]?.store_id;
            const { rows: srvRows } = await client.query(`SELECT ${f}.facts_identity_server_identity() AS server_identity`);
            const serverIdentity = srvRows?.[0]?.server_identity;
            if (typeof storeId !== "string" || !storeId || typeof serverIdentity !== "string" || !serverIdentity) {
                throw new Error("rotateIdentityFactsStore: the rotation returned no store identity");
            }
            const { rows: catalogs } = await client.query(
                `SELECT c.cms_schema FROM ${f}.facts_identity_cms c `
                + `WHERE c.cms_schema = $1 AND to_regclass(format('%I.identity_facts_binding', c.cms_schema)) IS NOT NULL`,
                [cmsSchema]);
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
            if (rebound.length !== 1) {
                // WO-SEC-17: the rotation commits only when it rebinds exactly the approved catalog.
                throw new Error(`rotateIdentityFactsStore: expected exactly one binding row for session catalog ${cmsSchema} `
                    + `naming facts schema ${factsSchema}, rebound ${rebound.length}; nothing was rotated`);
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

/**
 * WO-SEC-17: record the trusted deployment binding of `factsSchema` (facts 0023,
 * facts_identity_set_deployment): the pin entry the facts routines check, the identity flag and the
 * one approved session catalog. Maintenance role only (the database refuses any other role).
 * `pin` null records an unpinned flag-off deployment; a pin must match the live store.
 */
export async function setIdentityFactsDeployment(
    opts: IdentityStoreRotationOptions & { pin: string | null; flag: boolean },
): Promise<void> {
    const factsSchema = plainSchema(opts?.factsSchema, "setIdentityFactsDeployment", "factsSchema");
    const cmsSchema = plainSchema(opts?.cmsSchema, "setIdentityFactsDeployment", "cmsSchema");
    if (typeof opts.flag !== "boolean") throw new Error("setIdentityFactsDeployment: flag must be true or false");
    const pinJson = opts.pin ? identityFactsStorePinJson(factsSchema, { [IDENTITY_FACTS_STORE_PIN_ENV]: opts.pin }) : "[]";
    if (opts.pin && pinJson === "[]") {
        throw new Error(`setIdentityFactsDeployment: the pin has no entry for facts schema ${factsSchema}`);
    }
    await maintenanceCall(opts, "setIdentityFactsDeployment",
        `SELECT ${quote(factsSchema)}.facts_identity_set_deployment($1::jsonb, $2, $3)`, [pinJson, opts.flag, cmsSchema]);
}

/**
 * WO-SEC-17: reconcile the deployment's approved pair and mark its readiness, in one trusted
 * transaction that reads catalog, pin and flag from the stored deployment binding (facts 0023
 * facts_identity_reconcile_and_mark()). Maintenance role only. Returns the readiness state.
 */
export async function reconcileIdentityFacts(opts: IdentityStoreRotationOptions): Promise<string> {
    const factsSchema = plainSchema(opts?.factsSchema, "reconcileIdentityFacts", "factsSchema");
    const rows = await maintenanceCall(opts, "reconcileIdentityFacts",
        `SELECT ${quote(factsSchema)}.facts_identity_reconcile_and_mark() AS state`, []);
    return String(rows?.[0]?.state ?? "refused");
}

/**
 * WO-SEC-17: record, once, that `factsSchema` never held identity data (facts 0024,
 * facts_identity_classify_never_held()). Until then the store counts as held
 * (IDENTITY_FACTS_STORE_UNCLASSIFIED). The database refuses a store with any trace of identity
 * data (IDENTITY_FACTS_STORE_HELD) and any role but the maintenance role.
 */
export async function classifyIdentityFactsNeverHeld(opts: { connectionString?: string; pool?: any; factsSchema: string }): Promise<string> {
    const factsSchema = plainSchema(opts?.factsSchema, "classifyIdentityFactsNeverHeld", "factsSchema");
    const rows = await maintenanceCall(opts as IdentityStoreRotationOptions, "classifyIdentityFactsNeverHeld",
        `SELECT ${quote(factsSchema)}.facts_identity_classify_never_held() AS state`, []);
    return String(rows?.[0]?.state ?? "");
}

function plainSchema(value: unknown, caller: string, name: string): string {
    const v = typeof value === "string" ? value.trim() : "";
    if (!SCHEMA_NAME.test(v)) throw new Error(`${caller}: ${name} must be a plain schema name`);
    return v;
}

async function maintenanceCall(opts: IdentityStoreRotationOptions, caller: string, text: string, params: unknown[]): Promise<any[]> {
    const { pool, ownPool } = await openPool(opts, caller);
    try {
        const { rows } = await pool.query(text, params);
        return rows ?? [];
    } catch (err) {
        if (isPrivilegeRefusal(err) && /permission denied/i.test(String((err as Error)?.message ?? ""))) {
            throw new IdentitySessionError(
                `${IDENTITY_ADMIN_REQUIRED}: ${caller} is a maintenance operation (pilotswarm_identity_admin)`,
                IDENTITY_ADMIN_REQUIRED, 403);
        }
        throw err;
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
