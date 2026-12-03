/**
 * Identity sessions (S1): a session created under its owner's identity
 * context (sessions.identity_mode = 'user', migration 0106). The identity is
 * bound at creation and never changes; the session cannot be shared, and it
 * can only be reached by its owner (portal) or from its own spawn tree
 * (agent tools). Children inherit the identity.
 *
 * Gate: PILOTSWARM_IDENTITY_SESSIONS ("1" | "true") enables CREATING identity
 * sessions, unless the platform refuses identity mode (WO-SEC-7: managed
 * identity database auth, or a facts store outside the session catalog's
 * database; see identityPlatformRefusal). Isolation of rows that already are identity sessions applies
 * regardless of the gate (fail closed).
 */

export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const IDENTITY_SESSIONS_DISABLED = "IDENTITY_SESSIONS_DISABLED";
export const IDENTITY_SESSIONS_ENV = "PILOTSWARM_IDENTITY_SESSIONS";
/** WO-DEV-18: the fact store (facts, graph, curated-skill search) is off in identity sessions for the MVP. */
export const IDENTITY_FACTS_DISABLED = "IDENTITY_FACTS_DISABLED";

export type SessionIdentityMode = "managed" | "user";

export class IdentitySessionError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(message: string, code: string = IDENTITY_SESSION_DENIED, status = 403) {
        super(message);
        this.name = "IdentitySessionError";
        this.code = code;
        this.status = status;
    }
}

/** True when the PILOTSWARM_IDENTITY_SESSIONS flag itself is on ("1" | "true"); see identitySessionsEnabled. */
export function identityFlagOn(env: Record<string, string | undefined> | null | undefined): boolean {
    const value = String(env?.[IDENTITY_SESSIONS_ENV] ?? "").trim().toLowerCase();
    return value === "1" || value === "true";
}

/**
 * WO-SEC-7 (owner rule: no cluster managed identity in identity mode). Identity
 * mode refuses to enable, and identity sessions refuse to start, when:
 * - the platform database uses managed identity (Entra) auth
 *   (PILOTSWARM_USE_MANAGED_IDENTITY, or the useManagedIdentity option seen by
 *   the session catalog); or
 * - the facts store cannot enforce identity ownership by joining the CMS
 *   sessions table: the Horizon facts provider, or a facts store URL that
 *   differs from the session catalog URL.
 */
export const IDENTITY_PLATFORM_MI_ENV = "PILOTSWARM_USE_MANAGED_IDENTITY";
export const IDENTITY_PLATFORM_MI_REASON = "the platform database uses managed identity (Entra) auth";
export const IDENTITY_PLATFORM_HORIZON_FACTS_REASON =
    "the facts store uses the Horizon provider, which cannot enforce identity ownership against the session catalog";
export const IDENTITY_PLATFORM_SEPARATE_FACTS_REASON =
    "the facts store is a separate database from the session catalog, so it cannot enforce identity ownership";

/** Same truthiness as storage-config.ts boolFromEnv. */
const PLATFORM_TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function envValue(env: Record<string, string | undefined> | null | undefined, name: string): string | undefined {
    const value = env?.[name];
    const t = typeof value === "string" ? value.trim() : "";
    return t ? t : undefined;
}

function firstEnv(env: Record<string, string | undefined> | null | undefined, ...names: string[]): string | undefined {
    for (const name of names) {
        const value = envValue(env, name);
        if (value) return value;
    }
    return undefined;
}

function isHorizonProvider(value: string | undefined | null): boolean {
    const t = String(value ?? "").trim().toLowerCase();
    return t === "horizon" || t === "horizondb";
}

/** The resolved runtime storage settings this check reads (RuntimeStorageConfig). */
export interface IdentityPlatformStorage {
    provider?: string;
    url?: string;
    sessionCatalogUrl?: string;
    factStoreUrl?: string;
    useManagedIdentity?: boolean;
}

/** Refusal reason for resolved storage settings (the options path), or null. */
export function identityPlatformRefusalForStorage(
    runtime: IdentityPlatformStorage | null | undefined,
    duroxide?: { useManagedIdentity?: boolean } | null,
): string | null {
    if (!runtime) return null;
    if (runtime.useManagedIdentity === true || duroxide?.useManagedIdentity === true) return IDENTITY_PLATFORM_MI_REASON;
    if (isHorizonProvider(runtime.provider)) return IDENTITY_PLATFORM_HORIZON_FACTS_REASON;
    const factsUrl = runtime.factStoreUrl?.trim();
    const cmsUrl = (runtime.sessionCatalogUrl ?? runtime.url)?.trim();
    if (factsUrl && factsUrl !== cmsUrl) return IDENTITY_PLATFORM_SEPARATE_FACTS_REASON;
    return null;
}

/** Refusal reason from the environment (mirrors resolveStorageConfig's env resolution), or null. */
function identityPlatformRefusalFromEnv(env: Record<string, string | undefined> | null | undefined): string | null {
    const mi = envValue(env, IDENTITY_PLATFORM_MI_ENV)?.toLowerCase();
    if (mi !== undefined && PLATFORM_TRUE_VALUES.has(mi)) return IDENTITY_PLATFORM_MI_REASON;
    const explicitProvider = envValue(env, "PILOTSWARM_RUNTIME_PROVIDER");
    const horizon = explicitProvider
        ? isHorizonProvider(explicitProvider)
        : !!envValue(env, "HORIZON_DATABASE_URL");
    if (horizon) return IDENTITY_PLATFORM_HORIZON_FACTS_REASON;
    const factsUrl = firstEnv(env, "PILOTSWARM_FACTSTORE_URL", "PILOTSWARM_RUNTIME_FACTS_URL");
    if (factsUrl) {
        const cmsUrl = firstEnv(env, "PILOTSWARM_SESSION_CATALOG_URL", "PILOTSWARM_RUNTIME_SESSION_CATALOG_URL",
            "PILOTSWARM_RUNTIME_URL", "DATABASE_URL");
        if (factsUrl !== cmsUrl) return IDENTITY_PLATFORM_SEPARATE_FACTS_REASON;
    }
    return null;
}

/** A session catalog that reports how the platform reaches its database (PgSessionCatalog). */
export interface IdentityPlatformCatalog {
    /** True when the catalog's pool authenticates with managed identity (Entra). */
    readonly platformUsesManagedIdentity?: boolean;
    /** A refusal recorded by the worker from its resolved storage settings (recordIdentityPlatformRefusal). */
    identityPlatformRefusalReason?: string | null;
}

/** Refusal reason the catalog reports, or null. Duck-typed: legacy doubles report nothing. */
export function catalogIdentityPlatformRefusal(catalog: unknown): string | null {
    if (!catalog || typeof catalog !== "object") return null;
    const c = catalog as IdentityPlatformCatalog & { usesManagedIdentity?: () => boolean };
    if (c.platformUsesManagedIdentity === true) return IDENTITY_PLATFORM_MI_REASON;
    if (typeof c.usesManagedIdentity === "function" && c.usesManagedIdentity() === true) return IDENTITY_PLATFORM_MI_REASON;
    const recorded = typeof c.identityPlatformRefusalReason === "string" ? c.identityPlatformRefusalReason.trim() : "";
    return recorded || null;
}

/** Record on the catalog a refusal derived from resolved storage settings (worker boot). Never clears one. */
export function recordIdentityPlatformRefusal(
    catalog: unknown,
    storage: { runtime?: IdentityPlatformStorage | null; duroxide?: { useManagedIdentity?: boolean } | null } | null | undefined,
): void {
    if (!catalog || typeof catalog !== "object") return;
    const reason = identityPlatformRefusalForStorage(storage?.runtime, storage?.duroxide);
    if (!reason) return;
    const c = catalog as IdentityPlatformCatalog;
    if (catalogIdentityPlatformRefusal(c)) return;
    try {
        c.identityPlatformRefusalReason = reason;
    } catch {
        // A frozen catalog double cannot record; the env check still applies.
    }
}

/**
 * WO-SEC-9 / WO-SEC-10: a facts store in this process could not reconcile
 * identity protection with its session catalog (PgFactStore.initialize:
 * facts_identity_reconcile returned FALSE or failed), or the facts schema's
 * durable identity readiness (facts migration 0016) is not positive — another
 * process's reconcile failed — so identity facts may be unprotected or legacy
 * orphan facts unquarantined. Identity mode is refused for the whole process
 * (fail closed); managed sessions are unaffected.
 */
export const IDENTITY_FACTS_NOT_RECONCILED = "IDENTITY_FACTS_NOT_RECONCILED";
/** WO-SEC-14: the facts store (or the catalog's binding) belongs to another server: a clone or restore not yet rotated. */
export const IDENTITY_FACTS_STORE_COPIED = "IDENTITY_FACTS_STORE_COPIED";
/** WO-SEC-14: the facts store has no server identity (an upgraded store not yet rotated). */
export const IDENTITY_FACTS_STORE_UNBOUND = "IDENTITY_FACTS_STORE_UNBOUND";
/** WO-SEC-14: the session catalog was not bound to a facts store when it was created. */
export const IDENTITY_FACTS_CATALOG_UNBOUND = "IDENTITY_FACTS_CATALOG_UNBOUND";
/** WO-SEC-14: an owner-only identity operation (store rotation) was called without the owner. */
export const IDENTITY_ADMIN_REQUIRED = "IDENTITY_ADMIN_REQUIRED";
/** WO-SEC-15: the deployment carries no identity pin for this facts store (PILOTSWARM_IDENTITY_FACTS_STORE_PIN). */
export const IDENTITY_FACTS_STORE_PIN_MISSING = "IDENTITY_FACTS_STORE_PIN_MISSING";
/** WO-SEC-15: the live facts store (store id, server identity or address) is not the pinned one. */
export const IDENTITY_FACTS_STORE_PIN_MISMATCH = "IDENTITY_FACTS_STORE_PIN_MISMATCH";
/**
 * WO-SEC-15: the deployment pin of each facts store, kept outside the database so a physical or
 * point-in-time restore (which carries the store id, the stamps and the system identifier) cannot
 * satisfy it. A ';'-separated list of entries
 *   schema=<facts schema>,uuid=<store id>,server=<system identifier>/<database oid>,addr=<host>:<port>
 * where addr is host(inet_server_addr()):inet_server_port() as the facts store sees itself.
 */
export const IDENTITY_FACTS_STORE_PIN_ENV = "PILOTSWARM_IDENTITY_FACTS_STORE_PIN";
/**
 * WO-SEC-16: the facts store has held identity data (facts migration 0022's marker), so with the
 * identity flag off its reads stay closed; writes need the deployment pin.
 */
export const IDENTITY_FACTS_STORE_HELD = "IDENTITY_FACTS_STORE_HELD";
/**
 * WO-SEC-16: the role a facts store runs as is privileged on the identity control plane (a
 * superuser, the owner of the identity control tables, or a member of the owner or of
 * pilotswarm_identity_admin). Identity stores run as a member of pilotswarm_identity_runtime only.
 */
export const IDENTITY_RUNTIME_ROLE_PRIVILEGED = "IDENTITY_RUNTIME_ROLE_PRIVILEGED";
/**
 * WO-SEC-17: the facts store has no trusted deployment binding (facts_identity_deployment, written
 * only by the maintenance role with `pilotswarm identity set-deployment`). Every facts routine refuses.
 */
export const IDENTITY_FACTS_DEPLOYMENT_UNSET = "IDENTITY_FACTS_DEPLOYMENT_UNSET";
/** WO-SEC-17: this worker's identity flag does not match the facts store's deployment binding. */
export const IDENTITY_FACTS_DEPLOYMENT_MISMATCH = "IDENTITY_FACTS_DEPLOYMENT_MISMATCH";
/**
 * WO-SEC-17: the facts store has no affirmative "never held identity data" classification (facts
 * 0024, recorded only by the maintenance role with `pilotswarm identity classify-never-held`). An
 * unclassified store counts as held: flag-off managed reads refuse and writes need the pin.
 */
export const IDENTITY_FACTS_STORE_UNCLASSIFIED = "IDENTITY_FACTS_STORE_UNCLASSIFIED";
/**
 * WO-SEC-17: the role a session catalog runs as is privileged (a superuser, the owner of the CMS
 * schema or of a table in it, a member of pilotswarm_identity_admin, or able to write the identity
 * binding). Catalogs run as a LOGIN member of pilotswarm_cms_runtime and migrate with a separate
 * migration credential (PILOTSWARM_CMS_MIGRATION_DATABASE_URL).
 */
export const IDENTITY_CMS_ROLE_PRIVILEGED = "IDENTITY_CMS_ROLE_PRIVILEGED";
/** WO-SEC-17: the role catalogs run as (CMS 0110); granted to the worker's runtime LOGIN. */
export const IDENTITY_CMS_RUNTIME_ROLE = "pilotswarm_cms_runtime";

/**
 * WO-SEC-16: the pin entries of `factsSchema` as the JSON array the facts statements check inside
 * the database (facts_identity_gate): [{uuid, server, addr}]. Read from `env` on every call.
 * "[]" when the deployment has no entry for the schema (the gate then refuses: PIN_MISSING).
 */
export function identityFactsStorePinJson(
    factsSchema: string,
    env: Record<string, string | undefined> | null | undefined = process.env,
): string {
    const entries = String(env?.[IDENTITY_FACTS_STORE_PIN_ENV] ?? "").split(";").map((e) => e.trim()).filter(Boolean)
        .map(parsePinEntry).filter((e) => e.schema === factsSchema)
        .map((e) => ({ uuid: String(e.uuid ?? "").toLowerCase(), server: String(e.server ?? ""), addr: String(e.addr ?? "") }));
    return JSON.stringify(entries);
}

/** The live identity of a facts store, as compared with its pin. */
export interface IdentityFactsStoreLive {
    uuid: string | null;
    server: string | null;
    host: string | null;
    port: number | string | null;
}

/** The pin entry for `live` (null when any part is unreadable: nothing can be pinned). */
export function identityFactsStorePinEntry(factsSchema: string, live: IdentityFactsStoreLive | null | undefined): string | null {
    const uuid = String(live?.uuid ?? "").trim().toLowerCase();
    const server = String(live?.server ?? "").trim();
    const host = String(live?.host ?? "").trim();
    const port = String(live?.port ?? "").trim();
    if (!factsSchema || !uuid || !server || !host || !port) return null;
    return `schema=${factsSchema},uuid=${uuid},server=${server},addr=${host}:${port}`;
}

function parsePinEntry(entry: string): Record<string, string> {
    const fields: Record<string, string> = {};
    for (const part of entry.split(",")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        fields[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
    }
    return fields;
}

/**
 * WO-SEC-15: compare the live identity of `factsSchema` with the deployment pin, read from `env`
 * on every call (never cached). Returns null when an entry for the schema matches the live store
 * id, server identity and address exactly; otherwise the refusal (code + message). An unreadable
 * live value never matches.
 */
export function identityFactsStorePinRefusal(
    factsSchema: string,
    live: IdentityFactsStoreLive | null | undefined,
    env: Record<string, string | undefined> | null | undefined = process.env,
): { code: string; message: string } | null {
    const entries = String(env?.[IDENTITY_FACTS_STORE_PIN_ENV] ?? "").split(";").map((e) => e.trim()).filter(Boolean)
        .map(parsePinEntry).filter((e) => e.schema === factsSchema);
    if (entries.length === 0) {
        return {
            code: IDENTITY_FACTS_STORE_PIN_MISSING,
            message: `${IDENTITY_FACTS_STORE_PIN_MISSING}: ${IDENTITY_FACTS_STORE_PIN_ENV} has no entry for facts schema `
                + `${factsSchema}; facts reads are refused until the deployment pins this store`,
        };
    }
    const expected = identityFactsStorePinEntry(factsSchema, live);
    const want = expected ? parsePinEntry(expected) : null;
    if (want && entries.some((e) => e.uuid?.toLowerCase() === want.uuid && e.server === want.server && e.addr === want.addr)) {
        return null;
    }
    const differs = want
        ? (["uuid", "server", "addr"] as const).filter((k) => !entries.some((e) => (k === "uuid" ? e[k]?.toLowerCase() : e[k]) === want[k]))
        : ["unreadable live identity"];
    return {
        code: IDENTITY_FACTS_STORE_PIN_MISMATCH,
        message: `${IDENTITY_FACTS_STORE_PIN_MISMATCH}: the live identity of facts schema ${factsSchema} does not match `
            + `${IDENTITY_FACTS_STORE_PIN_ENV} (${differs.length ? differs.join(", ") : "no single entry matches"}); `
            + `a restored or cloned store must be rotated, reconciled and re-pinned before it serves traffic`,
    };
}

/** Recorded refusals by source (one per facts store; "default" for callers without one). Insertion ordered. */
const identityFactsRefusals = new Map<string, string>();

/**
 * Record that a facts store did not reconcile / is not durably ready. Per source: a later
 * record for the same source replaces its reason; clearIdentityFactsRefusal(source) clears it.
 */
export function recordIdentityFactsRefusal(reason?: string | null, source: string = "default"): void {
    const detail = typeof reason === "string" && reason.trim() ? ` (${reason.trim()})` : "";
    identityFactsRefusals.set(source, `${IDENTITY_FACTS_NOT_RECONCILED}: the facts store could not reconcile `
        + `identity-session protection with the session catalog${detail}`);
}

/** Clear the refusal recorded by `source` (its facts identity readiness is positive again). */
export function clearIdentityFactsRefusal(source: string = "default"): void {
    identityFactsRefusals.delete(source);
}

/** The first recorded facts refusal (cached; refreshed by identityFactsDurableRefusal and the stores' timers), or null. */
export function identityFactsRefusal(): string | null {
    for (const reason of identityFactsRefusals.values()) return reason;
    return null;
}

/**
 * WO-SEC-12 / WO-SEC-13: the full identity pair — the facts store's own identity (the random
 * store id of facts_identity_store, facts migration 0019, read live), the facts schema and the
 * CMS schema. A null/blank part is unknown: never admitted.
 */
export interface IdentityPairKey {
    storeId: string | null;
    factsSchema: string | null;
    cmsSchema: string | null;
    /** WO-SEC-14: why the catalog refuses this pair (copied / unbound store or catalog), when known. */
    refusal?: string;
}

/** A facts store that can check its durable identity readiness (PgFactStore). */
export interface IdentityReadinessSource {
    /**
     * WO-SEC-13: `storeId` is the live store identity read by this same check; a ready answer
     * without one is not ready.
     */
    identityReadiness(): Promise<{ ready: boolean; reason: string | null; storeId?: string | null }>;
    /** WO-SEC-11 / WO-SEC-13: the (facts schema, CMS schema) this source gates (the store id is live). */
    identityPair(): { factsSchema: string | null; cmsSchema: string | null };
}

const identityReadinessSources = new Set<IdentityReadinessSource>();

/** Register a facts store whose readiness gates identity admission in this process (PgFactStore.initialize). */
export function registerIdentityReadinessSource(source: IdentityReadinessSource): void {
    identityReadinessSources.add(source);
}

/** Unregister a facts store (PgFactStore.close). */
export function unregisterIdentityReadinessSource(source: IdentityReadinessSource): void {
    identityReadinessSources.delete(source);
}

/**
 * WO-SEC-11: the CMS schema of a session catalog (PgSessionCatalog.cmsSchema), or null when
 * the catalog does not expose one — callers then refuse identity admission (fail closed).
 */
export function identityCatalogSchema(catalog: unknown): string | null {
    if (!catalog || typeof catalog !== "object") return null;
    try {
        const value = (catalog as { cmsSchema?: unknown }).cmsSchema;
        return typeof value === "string" && value.trim() ? value.trim() : null;
    } catch {
        return null;
    }
}

/** A trimmed non-empty string, or null. */
function pairPart(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A short label of a store id for messages: its first 8 hex characters (a random UUID, not a secret). */
function shortStoreLabel(storeId: string): string {
    return storeId.replace(/[^0-9a-fA-F]/g, "").slice(0, 8).toLowerCase();
}

const NULL_PAIR: Readonly<IdentityPairKey> = Object.freeze({ storeId: null, factsSchema: null, cmsSchema: null });

/**
 * WO-SEC-12 / WO-SEC-13: the full identity pair of a session catalog
 * (PgSessionCatalog.identityPairKey: the live store id of its bound facts schema, that facts
 * schema, its CMS schema). All-null when the catalog has no identityPairKey or it fails —
 * callers then refuse identity admission (fail closed).
 */
export async function identityCatalogPair(catalog: unknown): Promise<IdentityPairKey> {
    if (!catalog || typeof catalog !== "object") return { ...NULL_PAIR };
    try {
        const fn = (catalog as { identityPairKey?: unknown }).identityPairKey;
        if (typeof fn !== "function") return { ...NULL_PAIR };
        const key = await fn.call(catalog);
        const pair: IdentityPairKey = {
            storeId: pairPart(key?.storeId),
            factsSchema: pairPart(key?.factsSchema),
            cmsSchema: pairPart(key?.cmsSchema),
        };
        const refusal = pairPart(key?.refusal);
        if (refusal) pair.refusal = refusal;
        return pair;
    } catch {
        return { ...NULL_PAIR };
    }
}

/**
 * WO-SEC-12: bind a session catalog to the facts schema of the facts store wired to it
 * (PgSessionCatalog.bindIdentityFactsSchema; set once, a different schema later throws).
 * A no-op when the catalog cannot be bound or the store has no identityPair (not a
 * PgFactStore): that catalog's pair then has no facts schema and is never admitted.
 */
export function bindCatalogIdentityFactsSchema(catalog: unknown, factStore: unknown): void {
    const bindFn = (catalog as { bindIdentityFactsSchema?: unknown } | null | undefined)?.bindIdentityFactsSchema;
    const pairFn = (factStore as { identityPair?: unknown } | null | undefined)?.identityPair;
    if (typeof bindFn !== "function" || typeof pairFn !== "function") return;
    let factsSchema: string | null = null;
    try {
        factsSchema = pairPart((pairFn.call(factStore) as { factsSchema?: unknown } | null)?.factsSchema);
    } catch {
        factsSchema = null;
    }
    if (factsSchema) bindFn.call(catalog, factsSchema);
}

/**
 * WO-SEC-14: bind the catalog to its facts schema (bindCatalogIdentityFactsSchema), then record
 * the catalog's durable store binding when this process created the catalog's schema
 * (PgSessionCatalog.establishIdentityStoreBinding). Call after both are initialized. A failed
 * binding write is logged and leaves the catalog unbound (identity refused), never throws.
 */
export async function bindCatalogIdentityFactsStore(catalog: unknown, factStore: unknown): Promise<void> {
    bindCatalogIdentityFactsSchema(catalog, factStore);
    const establish = (catalog as { establishIdentityStoreBinding?: unknown } | null | undefined)?.establishIdentityStoreBinding;
    if (typeof establish !== "function") return;
    try {
        await establish.call(catalog);
    } catch (err) {
        console.warn(`[identity] the session catalog's facts store binding was not recorded (identity stays refused): ${(err as Error)?.message ?? String(err)}`);
    }
}

/**
 * WO-SEC-10 / WO-SEC-11 / WO-SEC-12 / WO-SEC-13: fresh durable readiness check of every facts
 * store registered in this process (each updates its own refusal in the sync cache), then a
 * refusal string, or null when identity admission may proceed for the caller's full `pair`
 * (store id, facts schema, CMS schema). Fail closed: refused when no facts store is registered,
 * when any registered store is not ready, its check throws or it reports ready without a live
 * store id, when the pair is missing or any of its three parts is null/blank (a bare CMS schema
 * string is not a pair), and unless a registered store that reports ready has exactly that pair
 * (its live store id from this check, facts schema, CMS schema; compared after trim).
 * Admission points (identity create, identity session start/resume) await this with
 * identityCatalogPair(catalog) and throw on a non-null result.
 */
export async function identityFactsDurableRefusal(
    pair?: { storeId?: string | null; factsSchema?: string | null; cmsSchema?: string | null; refusal?: string | null } | null,
): Promise<string | null> {
    // WO-SEC-14: the catalog's own refusal (copied or unbound store / catalog) wins.
    const pairRefusal = pair && typeof pair === "object" ? pairPart(pair.refusal) : null;
    if (pairRefusal) return pairRefusal;
    const sources = [...identityReadinessSources];
    if (sources.length === 0) {
        return `${IDENTITY_FACTS_NOT_RECONCILED}: no facts store is registered for identity readiness`;
    }
    let failed = false;
    let notReady: string | null = null;
    const readyPairs = new Set<string>();
    await Promise.all(sources.map(async (source) => {
        let factsSchema: string | null = null;
        let cmsSchema: string | null = null;
        try {
            const p = source.identityPair();
            factsSchema = pairPart(p?.factsSchema);
            cmsSchema = pairPart(p?.cmsSchema);
        } catch {
            failed = true;
        }
        try {
            const view = await source.identityReadiness();
            // WO-SEC-13: the store id is the live value of this very check (never cached).
            const storeId = pairPart(view?.storeId);
            if (view?.ready === true && storeId) {
                if (factsSchema && cmsSchema) readyPairs.add(JSON.stringify([storeId, factsSchema, cmsSchema]));
            } else if (view?.ready === true) {
                notReady ??= "a registered facts store reported ready without a store identity";
            } else {
                notReady ??= typeof view?.reason === "string" && view.reason.trim()
                    ? view.reason.trim()
                    : "a registered facts store is not ready";
            }
        } catch {
            failed = true;   // PgFactStore never throws here; any other source fails closed.
        }
    }));
    const cached = identityFactsRefusal();
    if (cached) return cached;
    if (failed) return `${IDENTITY_FACTS_NOT_RECONCILED}: the facts identity readiness check failed`;
    if (notReady) return `${IDENTITY_FACTS_NOT_RECONCILED}: facts identity readiness is not positive (${notReady})`;
    // Untyped (JS) callers may still pass a bare CMS schema string: not a pair, refused.
    if (!pair || typeof pair !== "object") {
        return `${IDENTITY_FACTS_NOT_RECONCILED}: the session catalog's identity pair (store identity, facts schema, CMS schema) could not be determined`;
    }
    const storeId = pairPart(pair.storeId);
    const factsSchema = pairPart(pair.factsSchema);
    const cmsSchema = pairPart(pair.cmsSchema);
    const missing = [
        storeId ? null : "store identity",
        factsSchema ? null : "facts schema",
        cmsSchema ? null : "CMS schema",
    ].filter((part): part is string => part !== null);
    if (missing.length > 0) {
        return `${IDENTITY_FACTS_NOT_RECONCILED}: the session catalog's identity pair is incomplete (unknown ${missing.join(", ")})`;
    }
    if (!readyPairs.has(JSON.stringify([storeId, factsSchema, cmsSchema]))) {
        return `${IDENTITY_FACTS_NOT_RECONCILED}: no ready facts store is registered for pair `
            + `store=${shortStoreLabel(storeId as string)} facts=${factsSchema} cms=${cmsSchema}`;
    }
    return null;
}

/** Test-only: clear every recorded facts refusal. */
export function __resetIdentityFactsRefusalForTests(): void {
    identityFactsRefusals.clear();
}

/**
 * Why identity mode cannot run on this platform, or null when the platform
 * allows it. Checks the environment, then the explicit options, then the
 * catalog, then this process's facts stores (WO-SEC-9). Independent of the
 * PILOTSWARM_IDENTITY_SESSIONS flag.
 */
export function identityPlatformRefusal(
    env: Record<string, string | undefined> = process.env,
    opts?: { useManagedIdentity?: boolean; storage?: IdentityPlatformStorage | null; catalog?: unknown },
): string | null {
    return identityPlatformRefusalFromEnv(env)
        ?? (opts?.useManagedIdentity === true ? IDENTITY_PLATFORM_MI_REASON : null)
        ?? identityPlatformRefusalForStorage(opts?.storage)
        ?? catalogIdentityPlatformRefusal(opts?.catalog)
        ?? identityFactsRefusal();
}

/**
 * Null when identity sessions may be created/started; otherwise the refusal,
 * always containing "identity sessions are disabled".
 */
export function identitySessionsDisabledReason(
    env: Record<string, string | undefined> = process.env,
    opts?: { useManagedIdentity?: boolean; storage?: IdentityPlatformStorage | null; catalog?: unknown },
): string | null {
    if (!identityFlagOn(env)) return `identity sessions are disabled (${IDENTITY_SESSIONS_ENV})`;
    const refusal = identityPlatformRefusal(env, opts);
    return refusal ? `identity sessions are disabled: ${refusal}` : null;
}

/**
 * True when creating identity sessions is enabled: PILOTSWARM_IDENTITY_SESSIONS
 * = "1" | "true" AND the platform (per the environment) allows identity mode
 * (WO-SEC-7: no managed-identity database auth, no separate/Horizon facts store).
 */
export function identitySessionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    return identityFlagOn(env) && identityPlatformRefusal(env) === null;
}

export interface SessionIdentity {
    mode: SessionIdentityMode;
    provider: string | null;
    subject: string | null;
    rootSessionId: string | null;
}

/** A catalog that can report session identities (optional on SessionCatalog for legacy doubles). */
export interface SessionIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    getSessionIdentities?(sessionIds: string[]): Promise<Map<string, SessionIdentity>>;
}

/** True when the principal is the identity owner of a user-mode session. */
export function principalMatchesIdentity(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
): boolean {
    if (!identity || identity.mode !== "user") return false;
    const provider = String(principal?.provider ?? "").trim();
    const subject = String(principal?.subject ?? "").trim();
    if (!provider || !subject) return false;
    return identity.provider === provider && identity.subject === subject;
}

function treeRoot(identity: SessionIdentity, sessionId: string): string {
    return identity.rootSessionId || sessionId;
}

/**
 * Symmetric tree rule: refuse when either side is a user-mode (identity)
 * session and the two are not in the same session tree (same root).
 * A missing target is not refused here (the caller's not-found path applies);
 * a catalog without getSessionIdentity (legacy doubles) refuses nothing.
 */
export async function assertIdentityTreeAccess(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string | null | undefined,
    targetSessionId: string,
    opts?: { action?: string },
): Promise<void> {
    if (!catalog || typeof catalog.getSessionIdentity !== "function") return;
    if (!targetSessionId) return;
    if (callerSessionId && callerSessionId === targetSessionId) return;
    const target = await catalog.getSessionIdentity(targetSessionId);
    if (!target) return;
    const caller = callerSessionId ? await catalog.getSessionIdentity(callerSessionId) : null;
    const targetIsIdentity = target.mode === "user";
    const callerIsIdentity = caller?.mode === "user";
    if (!targetIsIdentity && !callerIsIdentity) return;
    if (caller && callerSessionId && treeRoot(caller, callerSessionId) === treeRoot(target, targetSessionId)) return;
    const action = opts?.action || "Access";
    if (targetIsIdentity) {
        throw new IdentitySessionError(
            `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    throw new IdentitySessionError(
        `${action} refused: session ${callerSessionId} is an identity session; it cannot reach sessions outside its own tree.`);
}

/**
 * Filter session rows for a caller session: a managed (or unknown) caller
 * sees no identity rows; a caller inside an identity tree sees only its own tree.
 */
export function filterIdentityVisibleSessions<T extends { sessionId: string; rootSessionId?: string | null; identityMode?: string | null }>(
    rows: T[],
    callerIdentity: SessionIdentity | null | undefined,
): T[] {
    if (callerIdentity?.mode === "user") {
        const root = callerIdentity.rootSessionId;
        return rows.filter((row) => (row.rootSessionId || row.sessionId) === root);
    }
    return rows.filter((row) => row.identityMode !== "user");
}

/**
 * Principal-based (portal) check. Returns a refusal reason, or null when
 * allowed. Sharing an identity session is refused for everyone, its owner
 * included; any other access is refused unless the principal is the owner.
 */
export function identityDenialFor(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
    opts?: { isShareOrVisibility?: boolean },
): string | null {
    if (!identity || identity.mode !== "user") return null;
    if (opts?.isShareOrVisibility) return "Identity sessions cannot be shared.";
    if (principalMatchesIdentity(identity, principal)) return null;
    return "Session not found.";
}

const TRIGGER_PREFIXES = ["IDENTITY_SESSION_DENIED:", "IDENTITY_SESSION_IMMUTABLE:"];

/** True for an identity-session trigger RAISE (migration 0106) or an IdentitySessionError. */
export function isIdentitySessionRefusal(error: unknown): boolean {
    if (error instanceof IdentitySessionError) return true;
    const message = String((error as { message?: unknown } | null)?.message ?? "").trim();
    return TRIGGER_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/** Re-throw an identity trigger RAISE as an IdentitySessionError (403); any other error unchanged. */
export function rethrowIdentityError(error: unknown): never {
    if (error instanceof IdentitySessionError) throw error;
    if (isIdentitySessionRefusal(error)) {
        throw new IdentitySessionError(String((error as { message?: unknown }).message ?? "").trim(), IDENTITY_SESSION_DENIED, 403);
    }
    throw error;
}

/** A transport or catalog that cannot enforce identity isolation (WO-SEC-6, IDS-SEC-06a). */
export const IDENTITY_TRANSPORT_INCOMPATIBLE = "IDENTITY_TRANSPORT_INCOMPATIBLE";

/**
 * The only tools an identity session can call (WO-SEC-6, IDS-SEC-04a). Every
 * one acts inside the session's own tree and runs no external effect with the
 * stamp's credentials. Anything not listed is denied: CLI built-ins (shell,
 * files, web), MCP servers, native tasks, artifacts, cross-session messages,
 * shared/curated knowledge, packages, workspaces and every other tool.
 */
export const IDENTITY_SESSION_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "load_skill",
    "spawn_agent", "message_agent", "check_agents", "wait_for_agents",
    "complete_agent", "cancel_agent", "delete_agent", "stop_agent_turn", "read_agent_events",
]);

export function isIdentitySessionToolAllowed(toolName: string | null | undefined): boolean {
    return typeof toolName === "string" && IDENTITY_SESSION_TOOL_ALLOWLIST.includes(toolName);
}

/**
 * WO-DEV-18: tools that read or write the fact store, the knowledge graph or curated skills. In an identity
 * session tree every one refuses with IDENTITY_FACTS_DISABLED and never reaches a store (deferred to P6).
 */
export const IDENTITY_FACTS_DISABLED_TOOLS: readonly string[] = Object.freeze([
    "store_fact", "read_facts", "delete_fact", "bulk_store_facts", "facts_search", "facts_similar", "search_skills",
    "manage_embedder", "facts_tombstone_stats", "facts_purge_tombstones", "facts_force_purge",
    "facts_read_uncrawled", "facts_set_crawled",
]);

export function isIdentityFactsDisabledTool(toolName: string | null | undefined): boolean {
    if (typeof toolName !== "string" || !toolName) return false;
    return IDENTITY_FACTS_DISABLED_TOOLS.includes(toolName) || toolName.startsWith("graph_") || toolName.startsWith("facts_");
}

export function identityFactsDisabledError(toolName?: string | null): IdentitySessionError {
    const what = toolName ? `Tool ${String(toolName)} is` : "The fact store is";
    return new IdentitySessionError(
        `${IDENTITY_FACTS_DISABLED}: ${what} not available in an identity session: facts, graph and skill search are off.`,
        IDENTITY_FACTS_DISABLED,
    );
}

/** The tool result a facts-off tool returns in an identity session (no store is touched). */
export function identityFactsDisabledResult(toolName?: string | null): { error: string; code: string } {
    return { error: identityFactsDisabledError(toolName).message, code: IDENTITY_FACTS_DISABLED };
}

/** Keep each tool's name and schema, but make its handler return the IDENTITY_FACTS_DISABLED result. */
export function disableFactsToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(tools: readonly T[]): T[] {
    return tools.map(tool => ({ ...tool, handler: async () => identityFactsDisabledResult(tool?.name) }));
}

/**
 * load_skill in an identity session: a static or published skill loads by name. A capability reference is
 * refused: a curated skill lives in the fact store (IDENTITY_FACTS_DISABLED); any other reference needs the
 * capability services, which identity sessions do not have (IDENTITY_SESSION_DENIED). Null means allowed.
 */
export function identityLoadSkillRefusal(name: unknown): IdentitySessionError | null {
    if (typeof name !== "string" || !name.startsWith("cap1.")) return null;
    let source = "";
    try {
        const parsed = JSON.parse(Buffer.from(name.slice(5), "base64url").toString());
        source = typeof parsed?.s === "string" ? parsed.s : "";
    } catch { /* an unreadable reference is refused below */ }
    if (source.startsWith("curated:")) return identityFactsDisabledError("load_skill");
    return new IdentitySessionError(
        `${IDENTITY_SESSION_DENIED}: load_skill in an identity session loads static and published skills by name only.`, IDENTITY_SESSION_DENIED);
}

/**
 * Tools known to act with the cluster managed identity or another stamp/worker
 * credential (blob artifacts and canvases, shells, files, web, MCP, packages,
 * workspaces, Decision models, fleet/graph/admin reads, cross-session control).
 * Never in the allowlist; tests check that the two lists do not meet. The
 * allowlist stays the rule: a tool in neither list is denied too.
 */
export const IDENTITY_SESSION_CREDENTIAL_TOOLS: readonly string[] = Object.freeze([
    "bash", "read_bash", "write_bash", "stop_bash", "list_bash", "view", "create", "edit", "str_replace_editor",
    "apply_patch", "git_apply_patch", "glob", "rg", "grep", "web_fetch", "web_search", "task", "sql", "session_store_sql",
    "write_artifact", "read_artifact", "list_artifacts", "show_artifact", "export_artifact",
    "draw_canvas", "update_canvas", "read_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app",
    "decide", "use_package", "search_capabilities", "load_agent_guidelines", "list_session_capabilities", "load_agent",
    "set_session_workspace", "get_session_workspace", "create_session_clone", "push_branch",
    "send_session_message", "reply_session_message", "message_agent_session", "manage_agent_session",
    "create_agent_session", "list_sessions", "list_all_sessions", "read_session_info", "read_user_stats",
    "bulk_store_facts", "facts_search", "facts_similar", "search_skills", "graph_search_nodes", "graph_upsert_node",
    "spawn_workflow", "enable_workflows", "send_workflow_input", "regenerate_context", "regenerate_agent",
    "create_work_pod", "exec_in_pod", "send_email", "ado_rest", "github_repo_rest",
]);

/**
 * Execution-time guard for an identity session's tool handlers (root, child or
 * Workflow agent in the tree). Every tool is kept so a call never falls through
 * to another dispatcher, but a tool outside the allowlist runs a handler that
 * refuses with IDENTITY_SESSION_DENIED and never reaches the original.
 */
export function guardIdentitySessionToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(tools: readonly T[]): T[] {
    return tools.map(tool => {
        if (isIdentitySessionToolAllowed(tool?.name)) return tool;
        if (isIdentityFactsDisabledTool(tool?.name)) {
            return { ...tool, handler: async () => { throw identityFactsDisabledError(tool?.name); } };
        }
        return {
            ...tool,
            handler: async () => {
                throw new IdentitySessionError(
                    `Tool ${String(tool?.name)} is not available in an identity session: it could act with stamp credentials.`,
                );
            },
        };
    });
}

/**
 * Fail-closed tree rule for effectful contact paths (manager bridge,
 * activities, spawn-under). Same rule as assertIdentityTreeAccess, but a
 * catalog that cannot report identities, a failed lookup, or an unknown caller
 * refuses instead of allowing.
 */
export async function assertIdentityTreeAccessStrict(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string | null | undefined,
    targetSessionId: string,
    opts?: { action?: string },
): Promise<void> {
    const action = opts?.action || "Access";
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError(
            `${action} refused: the session catalog cannot report session identities.`, IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    if (!targetSessionId) return;
    if (callerSessionId && callerSessionId === targetSessionId) return;
    let target: SessionIdentity | null;
    let caller: SessionIdentity | null;
    try {
        target = await catalog.getSessionIdentity(targetSessionId);
        caller = callerSessionId ? await catalog.getSessionIdentity(callerSessionId) : null;
    } catch {
        throw new IdentitySessionError(`${action} refused: the session identity lookup failed.`);
    }
    if (!target) return;
    const targetIsIdentity = target.mode === "user";
    const callerIsIdentity = caller?.mode === "user";
    if (!targetIsIdentity && !callerIsIdentity) return;
    if (caller && callerSessionId && treeRoot(caller, callerSessionId) === treeRoot(target, targetSessionId)) return;
    if (targetIsIdentity) {
        throw new IdentitySessionError(
            `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    throw new IdentitySessionError(
        `${action} refused: session ${callerSessionId} is an identity session; it cannot reach sessions outside its own tree.`);
}

/**
 * Trusted authorization context for the direct SDK contact paths
 * (PilotSwarmManagementClient). Sender attribution is not authorization: a
 * caller that wants to reach an identity session must pass this explicitly,
 * after it has authenticated the owner (`owner`) or established that it acts
 * from a session of the same tree (`sessionId`).
 */
export interface IdentityAccess {
    owner?: { provider?: string | null; subject?: string | null } | null;
    sessionId?: string | null;
}

/**
 * Refuse a direct SDK contact with an identity session unless `access` names
 * its owner or a session of its own tree. A catalog that cannot report
 * identities, or a failed lookup, refuses.
 */
export async function assertIdentityContactAllowed(
    catalog: SessionIdentityCatalog | null | undefined,
    targetSessionId: string,
    access: IdentityAccess | null | undefined,
    opts?: { action?: string },
): Promise<void> {
    const action = opts?.action || "Access";
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError(
            `${action} refused: the session catalog cannot report session identities.`, IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    let target: SessionIdentity | null;
    try {
        target = await catalog.getSessionIdentity(targetSessionId);
    } catch {
        throw new IdentitySessionError(`${action} refused: the session identity lookup failed.`);
    }
    if (!target || target.mode !== "user") return;
    if (access?.owner && principalMatchesIdentity(target, access.owner)) return;
    const viaSession = typeof access?.sessionId === "string" ? access.sessionId : "";
    if (viaSession) {
        if (viaSession === targetSessionId) return;
        let via: SessionIdentity | null = null;
        try {
            via = await catalog.getSessionIdentity(viaSession);
        } catch {
            via = null;
        }
        if (via?.mode === "user" && treeRoot(via, viaSession) === treeRoot(target, targetSessionId)) return;
    }
    throw new IdentitySessionError(
        `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
}

/** Transaction-local request the 0106 triggers read (fields joined by chr(31)). */
export const IDENTITY_REQUEST_GUC = "pilotswarm.identity_request";

export function identityRequestValue(provider: string, subject: string, sessionId: string): string {
    return ["user", provider, subject, sessionId].join("\x1f");
}
