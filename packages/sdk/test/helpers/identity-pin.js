/**
 * WO-SEC-15 test helper: the deployment pin of a facts store identity
 * (PILOTSWARM_IDENTITY_FACTS_STORE_PIN), computed from the live database.
 *
 * The pin is a ';'-separated list of entries
 *   schema=<facts schema>,uuid=<store id>,server=<system identifier>/<database oid>,addr=<host>:<port>
 * A facts schema may have several entries (one per address it is served from).
 */

export const PIN_ENV = "PILOTSWARM_IDENTITY_FACTS_STORE_PIN";

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** The live pin entry of `factsSchema` on `db` (a pg Pool or client); null when not computable. */
export async function liveIdentityPinEntry(db, factsSchema) {
    const f = quote(factsSchema);
    const { rows } = await db.query(
        `SELECT (SELECT t.store_id::text FROM ${f}.facts_identity_store t LIMIT 1) AS uuid, `
        + `${f}.facts_identity_server_identity() AS server, `
        + `host(inet_server_addr()) AS host, inet_server_port() AS port`);
    const r = rows?.[0];
    if (!r?.uuid || !r?.server || !r?.host || r?.port == null) return null;
    return `schema=${factsSchema},uuid=${r.uuid},server=${r.server},addr=${r.host}:${r.port}`;
}

const entriesOf = (value) => String(value ?? "").split(";").map((e) => e.trim()).filter(Boolean);
const schemaOf = (entry) => /(?:^|,)\s*schema=([^,]*)/.exec(entry)?.[1]?.trim() ?? null;

/** Replace (or, with add: true, extend) the pin entries of `factsSchema` in process.env. */
export function setIdentityPinEntries(factsSchema, entries, { add = false } = {}) {
    const keep = entriesOf(process.env[PIN_ENV]).filter((e) => add || schemaOf(e) !== factsSchema);
    const next = [...keep, ...entries.filter(Boolean)];
    if (next.length) process.env[PIN_ENV] = next.join(";");
    else delete process.env[PIN_ENV];
}

/** Remove every pin entry of `factsSchema`. */
export function clearIdentityPin(factsSchema) {
    setIdentityPinEntries(factsSchema, []);
}

/** Pin `factsSchema` to its live identity on `db` (replacing its entries unless add: true). */
export async function pinIdentityStore(db, factsSchema, { add = false } = {}) {
    const entry = await liveIdentityPinEntry(db, factsSchema);
    if (!entry) throw new Error(`no live identity to pin for facts schema ${factsSchema}`);
    setIdentityPinEntries(factsSchema, [entry], { add });
    return entry;
}

const pinPools = new Map();

/**
 * For tests that predate WO-SEC-15: after every initialize() of `store`, pin its facts schema to
 * the live identity on `url` (the deployment step an operator performs once the store exists).
 * A store that cannot be pinned (no schema, unbound, unreadable) stays unpinned and refused.
 */
export function pinOnInitialize(store, url, factsSchema, { add = false } = {}) {
    const init = store.initialize.bind(store);
    const pin = async () => {
        let db = pinPools.get(url);
        if (!db) {
            const { default: pg } = await import("pg");
            db = new pg.Pool({ connectionString: url, max: 1, allowExitOnIdle: true });
            pinPools.set(url, db);
        }
        await pinIdentityStore(db, factsSchema, { add });
    };
    store.initialize = async (...args) => {
        // WO-SEC-16: the reconcile checks the pin in its own transaction, so a store whose schema
        // already exists is pinned before it reconciles, and again once it has initialized.
        await pin().catch(() => {});
        const result = await init(...args);
        try {
            await pin();
            // Refresh this store's readiness view now that the pin exists (read live).
            await store.identityReadiness?.();
        } catch {
            // Not pinnable: the store stays refused (PIN_MISSING / PIN_MISMATCH).
        }
        return result;
    };
    return store;
}

/** Close the pools opened by pinOnInitialize. */
export async function closePinPools() {
    const pools = [...pinPools.values()];
    pinPools.clear();
    await Promise.all(pools.map((p) => p.end().catch(() => {})));
}
