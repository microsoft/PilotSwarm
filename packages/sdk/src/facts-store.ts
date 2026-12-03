/**
 * Facts Store — persistent key/value memory for agents and sessions.
 *
 * Facts live in PostgreSQL and are designed for:
 *   - session-scoped durable memory
 *   - shared cross-agent knowledge
 *   - session cleanup when a session is deleted
 */

import { runFactsMigrations } from "./facts-migrator.js";
import { IDENTITY_ADMIN_ROLE, IDENTITY_RULE_EPOCH } from "./facts-migrations.js";
import { DEFAULT_CMS_SCHEMA } from "./storage-config.js";
import {
    IDENTITY_FACTS_NOT_RECONCILED,
    IDENTITY_FACTS_STORE_COPIED,
    IDENTITY_FACTS_STORE_PIN_MISMATCH,
    IDENTITY_FACTS_STORE_PIN_MISSING,
    IDENTITY_FACTS_STORE_UNBOUND,
    IDENTITY_FACTS_STORE_HELD,
    IDENTITY_PLATFORM_HORIZON_FACTS_REASON,
    IDENTITY_RUNTIME_ROLE_PRIVILEGED,
    IdentitySessionError,
    identityFactsStorePinJson,
    identityFlagOn,
    clearIdentityFactsRefusal,
    recordIdentityFactsRefusal,
    registerIdentityReadinessSource,
    unregisterIdentityReadinessSource,
} from "./identity-sessions.js";

export interface FactRecord {
    /**
     * Canonical scope key (`shared:<key>` / `session:<id>:<key>`).
     * Exposed so graph `evidence` arrays can reference a real fact and resolve
     * back via `readFacts({ scopeKeys })` (enhancedfactstore 02 §1c).
     */
    scopeKey: string;
    key: string;
    value: unknown;
    agentId: string | null;
    sessionId: string | null;
    shared: boolean;
    tags: string[];
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    etag: number;
}

export interface StoreFactInput {
    key: string;
    value: unknown;
    tags?: string[];
    shared?: boolean;
    agentId?: string | null;
    sessionId?: string | null;
}

export interface StoredFactResult {
    key: string;
    shared: boolean;
    stored: true;
}

export interface ReadFactsQuery {
    keyPattern?: string;
    /**
     * Bulk read of an explicit fact set by scope_key (enhancedfactstore 02 §1c).
     * ACL applies as for any read; inaccessible/unknown keys are silently
     * omitted. This is how graph `evidence` arrays resolve back into facts.
     */
    scopeKeys?: string[];
    tags?: string[];
    sessionId?: string;
    agentId?: string;
    limit?: number;
    scope?: "accessible" | "shared" | "session" | "descendants";
}

export interface DeleteFactInput {
    key: string;
    /** Required true to treat `key` as a pattern instead of an exact key. */
    pattern?: boolean;
    /** Pattern-delete scope. Exact deletes infer scope from `shared`. */
    scope?: "session" | "shared" | "all";
    shared?: boolean;
    sessionId?: string | null;
    /** Required for scope="all"; used only by privileged callers. */
    unrestricted?: boolean;
}

export interface DeletedFactResult {
    key: string;
    shared: boolean;
    deleted: boolean;
}

export interface DeletedFactsResult {
    keyPattern: string;
    scope: "session" | "shared" | "all";
    deleted: number;
}

/** How visibility is resolved inside the read/search procs. */
export interface AccessContext {
    readerSessionId?: string | null;
    grantedSessionIds?: string[];
    unrestricted?: boolean;
    /**
     * Identity sessions (IDS-SEC-07): the authenticated person behind the read,
     * set only by a surface that authenticated them (the Web API). Facts of an
     * identity session are returned only to its owner principal or to a reader
     * session in the same identity tree — unrestricted reads included. A
     * service/direct caller has no principal.
     */
    principal?: { provider: string; subject: string } | null;
}

/**
 * One scope-key receipt for {@link FactStore.setFactsCrawled}. `etag` (optional)
 * makes the entry a conditional compare-and-set against `facts.etag` — the
 * receipt returned by `readUncrawledFacts`; omitting it stomps the crawl flag
 * regardless of source version.
 */
export interface SetFactsCrawledScopeKey {
    scopeKey: string;
    etag?: number;
}

/**
 * Input to {@link FactStore.setFactsCrawled}. Provide EXACTLY one selection of
 * `scopeKeys` (explicit batch) or `keyPrefix` (coarse prefix flush).
 */
export interface SetFactsCrawledInput {
    /** Explicit batch of 1..500 receipts. Each entry's etag, when present, is a conditional CAS. */
    scopeKeys?: SetFactsCrawledScopeKey[];
    /** Literal key prefix flipped in one shot (no per-row etag). Must be non-empty. */
    keyPrefix?: string;
    /** Default true. false clears `last_crawled_at` to trigger a recrawl (includes tombstones). */
    crawled?: boolean;
}

/**
 * Validate + normalize {@link SetFactsCrawledInput} into a single proc call.
 * Mirrors the SQL guards in `facts_set_crawled_by_keys` so misuse fails fast at
 * the provider boundary with a clear message.
 * @internal
 */
function normalizeSetFactsCrawled(input: SetFactsCrawledInput):
    | { mode: "prefix"; prefix: string; crawled: boolean }
    | { mode: "keys"; keys: SetFactsCrawledScopeKey[]; crawled: boolean } {
    let crawled = true;
    if (input?.crawled !== undefined && input?.crawled !== null) {
        if (typeof input.crawled !== "boolean") {
            throw new Error("setFactsCrawled: crawled must be a boolean.");
        }
        crawled = input.crawled;
    }
    const hasKeys = input?.scopeKeys !== undefined && input?.scopeKeys !== null;
    const hasPrefix = input?.keyPrefix !== undefined && input?.keyPrefix !== null;
    if (hasKeys === hasPrefix) {
        throw new Error("setFactsCrawled: provide exactly one of { scopeKeys } or { keyPrefix }.");
    }
    if (hasPrefix) {
        const prefix = input.keyPrefix;
        if (typeof prefix !== "string" || prefix === "") {
            throw new Error("setFactsCrawled: keyPrefix must be a non-empty string (it would otherwise select every fact).");
        }
        return { mode: "prefix", prefix, crawled };
    }
    const entries = input.scopeKeys;
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error("setFactsCrawled: scopeKeys must be a non-empty array.");
    }
    if (entries.length > 500) {
        throw new Error("setFactsCrawled: scopeKeys is capped at 500 entries; page larger batches.");
    }
    const seen = new Set<string>();
    const keys = entries.map((e) => {
        if (!e || typeof e.scopeKey !== "string" || e.scopeKey === "") {
            throw new Error("setFactsCrawled: each scopeKeys entry needs a non-empty scopeKey.");
        }
        if (seen.has(e.scopeKey)) {
            throw new Error(`setFactsCrawled: duplicate scopeKey "${e.scopeKey}" in batch.`);
        }
        seen.add(e.scopeKey);
        // A present etag (even null) makes the entry a conditional CAS and MUST
        // be a positive integer (number or clean digit-string, mirroring the SQL
        // guard). To force/stomp, OMIT the field entirely — do NOT pass null,
        // which would otherwise silently mark the wrong source version crawled.
        if (e.etag === undefined) {
            return { scopeKey: e.scopeKey };
        }
        const etag = typeof e.etag === "string" && /^[1-9][0-9]*$/.test(e.etag)
            ? Number(e.etag)
            : e.etag;
        if (typeof etag !== "number" || !Number.isInteger(etag) || etag <= 0) {
            throw new Error("setFactsCrawled: etag must be a positive integer when provided (omit it to force a stomp).");
        }
        return { scopeKey: e.scopeKey, etag };
    });
    return { mode: "keys", keys, crawled };
}

export interface FactsTombstoneStats {
    pendingTotal: number;
    unreconciled: number;
    ttlBlocked: number;
    oldestUnreconciledAgeSeconds: number | null;
    reconciledUnswept: number;
}

export interface ForcePurgeFactsInput {
    cutoff: Date;
    onlyUnreconciled?: boolean;
    keyPrefix?: string | null;
    limit?: number;
}

/** Knowledge-namespace bucket used by facts stats aggregations. */
export type FactsNamespace = "skills" | "asks" | "intake" | "config" | "(other)";

/** One row of facts-stats aggregation, returned by all three facts-stats procs. */
export interface FactsStatsRow {
    namespace: FactsNamespace;
    factCount: number;
    totalValueBytes: number;
    oldestCreatedAt: Date | null;
    newestUpdatedAt: Date | null;
}

export interface FactStore {
    initialize(): Promise<void>;
    storeFact(input: StoreFactInput): Promise<StoredFactResult>;
    storeFact(input: StoreFactInput[]): Promise<{ stored: number; facts: StoredFactResult[] }>;
    readFacts(query: ReadFactsQuery, access?: AccessContext): Promise<{
        count: number;
        facts: FactRecord[];
    }>;
    deleteFact(input: DeleteFactInput & { pattern: true }): Promise<DeletedFactsResult>;
    deleteFact(input: DeleteFactInput & { pattern?: false | undefined }): Promise<DeletedFactResult>;
    deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult>;
    deleteSessionFactsForSession(sessionId: string): Promise<number>;
    /** Per-session non-shared facts, bucketed by namespace. */
    getSessionFactsStats(sessionId: string): Promise<FactsStatsRow[]>;
    /** Same shape, aggregated across an array of session ids (used for spawn trees). */
    getFactsStatsForSessions(sessionIds: string[]): Promise<FactsStatsRow[]>;
    /** Shared (cross-session) facts bucketed by namespace. */
    getSharedFactsStats(): Promise<FactsStatsRow[]>;
    /**
     * PRIVILEGED crawl-queue read (base-store bookkeeping, enhancedfactstore 07 D3):
     * facts not yet incorporated into a graph (`last_crawled_at IS NULL`), across
     * ALL scopes. Each returned fact carries its `scopeKey` (and `etag`) — the
     * receipt for `setFactsCrawled`. Only useful when a graph harvester is running; inert otherwise.
     */
    readUncrawledFacts(opts?: { keyPrefix?: string; namespace?: string; limit?: number }): Promise<{
        count: number;
        facts: FactRecord[];
    }>;
    /**
     * PRIVILEGED crawl-queue write: set the crawled flag on a selection. Provide
     * EXACTLY one of:
     *  - `scopeKeys`: up to 500 `{ scopeKey, etag? }` receipts. An entry with
     *    `etag` is a conditional CAS (skipped on mismatch); without `etag` it
     *    stomps. The `crawled: true` path is the per-fact receipt mark.
     *  - `keyPrefix`: a non-empty literal key prefix flipped in one shot (coarse,
     *    no per-row etag).
     * `crawled` defaults to true; `crawled: false` clears `last_crawled_at` to
     * requeue for recrawl (includes tombstones). Returns `affected` (rows that
     * changed state) and `skipped` (matched the selector but already in the
     * requested state, or etag mismatch).
     */
    setFactsCrawled(input: SetFactsCrawledInput): Promise<{ affected: number; skipped: number }>;
    purgeExpiredFacts(ttlSeconds: number, limit?: number): Promise<number>;
    getFactsTombstoneStats(ttlSeconds?: number): Promise<FactsTombstoneStats>;
    forcePurgeFacts(input: ForcePurgeFactsInput): Promise<number>;
    close(): Promise<void>;
}

// ─── EnhancedFactStore contract (enhancedfactstore 02 §3/§3a/§4) ─────────────
//
// The SDK OWNS these contracts; concrete providers (e.g. pilotswarm-horizon-store's
// HorizonDBFactStore) IMPLEMENT them. The runtime programs to the base FactStore
// and narrows to EnhancedFactStore by capability detection (isEnhancedFactStore).

/** Facts-store-only retrieval modes. There is NO "graph" mode — graph
 * retrieval is the separate GraphStore (see graph-store.ts). */
export type SearchMode = "lexical" | "semantic" | "hybrid";

/** Relative weights for hybrid fusion. A missing signal contributes 0. */
export interface SearchWeights {
    lexical?: number;
    semantic?: number;
}

export interface SearchOpts {
    mode?: SearchMode;          // default "hybrid"
    scope?: ReadFactsQuery["scope"];
    namespace?: string;         // key-prefix filter, matched as "<prefix>/%". Any depth: "skills" or a domain root "acme/services".
    tags?: string[];
    limit?: number;             // default 20
    /** Candidate pool size per signal before fusion (default 50). ACL applies
     * INSIDE the proc, before this pool is cut. */
    candidatePool?: number;
    weights?: SearchWeights;
    /** Minimum cosine similarity for semantic candidates (0..1). */
    minSemanticScore?: number;
}

/** Options for similarFacts (semantic kNN of a known fact). */
export interface SimilarOpts {
    k?: number;                 // top-k neighbours (default 8)
    minScore?: number;          // cosine floor (0..1)
    namespace?: string;         // candidate key-prefix filter, matched as "<prefix>/%". Any depth: "skills" or "corpus/acme/services".
}

/** One fused, ACL-resolved hit. */
export interface ScoredFact extends FactRecord {
    /** Final fused score (higher = better). */
    score: number;
    /** Per-signal contributions, for debugging/tuning fusion. */
    signals: { lexical?: number; semantic?: number };
}

export interface SearchResult {
    count: number;
    mode: SearchMode;
    facts: ScoredFact[];
}

export interface EmbedderStatus {
    running: boolean;
    instanceId?: string;
    status?: string;
    loops?: EmbedderLoopStatus[];
}

export interface EmbedderLoopStatus {
    name: "batch" | "retry";
    label: string;
    running: boolean;
    instanceId?: string;
    status?: string;
}

/** OpenAI/Azure-OpenAI-compatible embeddings endpoint (database-agnostic). */
export interface EmbeddingEndpointConfig {
    url: string;
    model: string;
    dim: number;
    apiKey?: string;
    apiKeyHeader?: string;
    bearer?: boolean;
    inputField?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
}

/** Capability descriptor advertised by an EnhancedFactStore. Graph is NOT here
 * — it is the separate `graphStore` injection (enhancedfactstore 07 D2). */
export interface FactsCapabilities {
    search: boolean;
    embedder: boolean;
}

/**
 * Strict superset of `FactStore` adding multi-signal retrieval, semantic
 * similarity, and the durable embedder lifecycle. The crawl queue lives on the
 * base `FactStore` (07 D3), so it is inherited, not redeclared here.
 */
export interface EnhancedFactStore extends FactStore {
    /** Capability descriptor read by the runtime to gate enhanced tools. */
    readonly capabilities: FactsCapabilities;

    /** Retrieval over the FACTS STORE ONLY: lexical (BM25) / semantic / hybrid. */
    searchFacts(query: string, opts?: SearchOpts, access?: AccessContext): Promise<SearchResult>;

    /** Semantic nearest-neighbours of a known fact (no re-embed). An
     * existing-but-inaccessible anchor returns empty (≡ unknown key). */
    similarFacts(scopeKey: string, opts?: SimilarOpts, access?: AccessContext): Promise<SearchResult>;

    /** Record/replace the embedding endpoint; restarts a running loop. */
    configureEmbedder(endpoint: EmbeddingEndpointConfig, opts?: { restartIfRunning?: boolean }): Promise<EmbedderStatus>;
    /** Start the durable batch and single-row retry loops. Idempotent. */
    startEmbedder(opts?: { intervalSeconds?: number; batch?: number }): Promise<EmbedderStatus>;
    /** Cancel the durable batch/retry loops. No-op if already stopped. */
    stopEmbedder(reason?: string): Promise<EmbedderStatus>;
    /** Current lifecycle state. */
    embedderStatus(): Promise<EmbedderStatus>;
}

/**
 * Thrown when an enhanced/graph method is called on a store that does not
 * support it. Providers don't grow throwing stubs (Liskov / ISP — 07 D1); this
 * is retained only for callers that bypass the `isEnhancedFactStore` guard and
 * hard-cast a base store.
 */
export class EnhancedFactsUnsupportedError extends Error {
    constructor(method: string) {
        super(
            `${method} is not supported by this fact store. It is a base FactStore ` +
            `(not an EnhancedFactStore). Guard with isEnhancedFactStore(store) before calling.`,
        );
        this.name = "EnhancedFactsUnsupportedError";
    }
}

/**
 * Structural type guard: is this store an `EnhancedFactStore` (search + embedder)
 * rather than a plain `FactStore`? The runtime asks this once at worker boot and
 * threads the answer through — it never sniffs per turn. Graph presence is a
 * SEPARATE question (`!!graphStore`), not derived from the fact store.
 */
export function isEnhancedFactStore(store: FactStore): store is EnhancedFactStore {
    const s = store as any;
    return typeof s.searchFacts === "function"
        && typeof s.similarFacts === "function"
        && typeof s.configureEmbedder === "function"
        && typeof s.startEmbedder === "function"
        && typeof s.stopEmbedder === "function"
        && typeof s.embedderStatus === "function"
        && typeof s.capabilities === "object"
        && s.capabilities !== null
        && typeof s.capabilities.search === "boolean"
        && typeof s.capabilities.embedder === "boolean";
}

const DEFAULT_SCHEMA = "pilotswarm_facts";

function sqlForSchema(schema: string) {
    return {
        schema,
        fn: {
            storeFact:                 `${schema}.facts_gated_store_fact`,
            readFacts:                 `${schema}.facts_gated_read_facts`,
            deleteFact:                `${schema}.facts_gated_delete_fact`,
            deleteSessionFacts:        `${schema}.facts_gated_delete_session_facts`,
            getSessionFactsStats:      `${schema}.facts_gated_get_session_facts_stats`,
            getFactsStatsForSessions:  `${schema}.facts_gated_get_facts_stats_for_sessions`,
            getSharedFactsStats:       `${schema}.facts_gated_get_shared_facts_stats`,
            readUncrawledFacts:        `${schema}.facts_gated_read_uncrawled`,
            setCrawledByKeys:          `${schema}.facts_gated_set_crawled_by_keys`,
            setCrawledByPrefix:        `${schema}.facts_gated_set_crawled_by_prefix`,
            purgeExpiredFacts:         `${schema}.facts_gated_purge_expired`,
            factsTombstoneStats:       `${schema}.facts_gated_tombstone_stats`,
            forcePurgeFacts:           `${schema}.facts_gated_force_purge`,
            identityAttach:            `${schema}.facts_identity_attach`,
            identityReconcile:         `${schema}.facts_identity_reconcile`,
            identityReadinessBegin:    `${schema}.facts_identity_readiness_begin`,
            identityReadinessMark:     `${schema}.facts_identity_readiness_mark`,
            identityReady:             `${schema}.facts_identity_ready`,
            identityPairReady:         `${schema}.facts_identity_pair_ready`,
            identityStoreId:           `${schema}.facts_identity_store_id`,
            identityStoreState:        `${schema}.facts_identity_store_state`,
            identityServerIdentity:    `${schema}.facts_identity_server_identity`,
            identityStoreRotate:       `${schema}.facts_identity_store_rotate`,
            identityStoreGeneration:   `${schema}.facts_identity_store_generation`,
            identityGate:              `${schema}.facts_identity_gate`,
            identityPinState:          `${schema}.facts_identity_pin_state`,
            identityReconcileAndMark:  `${schema}.facts_identity_reconcile_and_mark`,
        },
        table: {
            identityReadiness:         `${schema}.facts_identity_readiness`,
            identityStore:             `${schema}.facts_identity_store`,
            identityMarker:            `${schema}.facts_identity_marker`,
        },
    };
}

export function computeScopeKey(key: string, shared: boolean, sessionId?: string | null): string {
    if (shared) return `shared:${key}`;
    if (!sessionId) throw new Error("Session-scoped facts require a sessionId.");
    return `session:${sessionId}:${key}`;
}

function normalizeLikePattern(pattern?: string): string | undefined {
    if (!pattern) return undefined;
    if (pattern.includes("%")) return pattern;
    if (pattern.includes("*")) return pattern.replaceAll("*", "%");
    return pattern;
}

// Specifier for the OPTIONAL horizon provider peer. The `: string` annotation is
// load-bearing: it widens the type away from a string literal so TypeScript does
// NOT eagerly type-resolve `import(HORIZON_STORE_PACKAGE)` at compile time.
// Resolving it would pull pilotswarm-horizon-store's emitted .d.ts into this
// compile, which re-imports `pilotswarm-sdk` and cycles back onto THIS package's
// own dist/ — a TS5055 self-overwrite once dist/ exists. The peer is loaded
// purely structurally at runtime (`mod` is `any`), so nothing is lost. Do NOT
// inline this back to a string literal.
const HORIZON_STORE_PACKAGE: string = "pilotswarm-horizon-store";

export async function createFactStoreForUrl(
    storeUrl: string,
    schema?: string,
    opts: {
        useManagedIdentity?: boolean;
        aadUser?: string;
        /** Provider selector. "pg" (default) = PgFactStore. "horizon" =
         * dynamically import pilotswarm-horizon-store's HorizonDBFactStore. */
        provider?: "pg" | "horizon";
        /** Embedding endpoint for the horizon provider's durable embedder. */
        embedding?: EmbeddingEndpointConfig;
        /**
         * CMS schema (same database) holding `sessions`, used by the pg provider
         * to keep identity-session facts with their owner. Default: copilot_sessions.
         */
        cmsSchema?: string;
        /** WO-SEC-17: run the facts migrations over this (migration) credential, not the runtime one. */
        migrationConnectionString?: string;
    } = {},
): Promise<FactStore> {
    if (!(storeUrl.startsWith("postgres://") || storeUrl.startsWith("postgresql://"))) {
        throw new Error(
            "PilotSwarm facts require a PostgreSQL store. " +
            `Received unsupported store URL: ${storeUrl}`,
        );
    }

    if (opts.provider === "horizon") {
        // WO-SEC-16: identity sessions exclude Horizon; refuse before the provider is loaded.
        if (identityFlagOn(process.env)) {
            throw new IdentitySessionError(
                `${IDENTITY_FACTS_NOT_RECONCILED}: identity sessions cannot be enabled: ${IDENTITY_PLATFORM_HORIZON_FACTS_REASON}`,
                IDENTITY_FACTS_NOT_RECONCILED,
                503,
            );
        }
        // Guarded dynamic import: the SDK builds/runs without the provider
        // package. A missing package is a clear, actionable error ONLY when the
        // horizon provider is explicitly selected.
        let mod: any;
        try {
            mod = await import(HORIZON_STORE_PACKAGE);
        } catch (err: any) {
            throw new Error(
                "factsProvider 'horizon' requires the pilotswarm-horizon-store package, " +
                `which could not be loaded: ${err?.message || String(err)}. ` +
                "Install it, or unset enhancedFactsDatabaseUrl / factsProvider to use the default PgFactStore.",
            );
        }
        const HorizonDBFactStore = mod.HorizonDBFactStore;
        if (!HorizonDBFactStore?.create) {
            throw new Error("pilotswarm-horizon-store did not export HorizonDBFactStore.create");
        }
        // Do NOT forward the global `useManagedIdentity` flag into the horizon
        // provider. MI is the auth axis for the duroxide/CMS/PgFactStore layer;
        // the horizon enhanced-facts store is a SEPARATE URL that carries its
        // own embedded credentials and does not support AAD token auth yet
        // (it would reject the flag, hard-crashing a valid global-MI + horizon
        // deployment). Warn so the operator knows the horizon URL must carry creds.
        if (opts.useManagedIdentity) {
            console.warn(
                "[facts] useManagedIdentity is set globally but the horizon facts provider does not " +
                "support managed identity; the enhancedFactsDatabaseUrl must carry embedded credentials.",
            );
        }
        return HorizonDBFactStore.create({
            connectionString: storeUrl,
            schema,
            graphName: schema,
            embedding: opts.embedding,
            embeddingDim: opts.embedding?.dim,
        });
    }

    return PgFactStore.create(storeUrl, schema, {
        useManagedIdentity: opts.useManagedIdentity,
        aadUser: opts.aadUser,
        cmsSchema: opts.cmsSchema,
        ...(opts.migrationConnectionString ? { migrationConnectionString: opts.migrationConnectionString } : {}),
    });
}

/**
 * Construct an optional `GraphStore` provider (enhancedfactstore 07 D2/P3).
 *
 * SYMMETRIC peer of `createFactStoreForUrl` — its own URL, its own provider, no
 * `factStore` argument and no instance reuse. Returns `undefined` when no graph
 * URL is configured (⇒ no graph store, no graph tools). The only provider today
 * is `pilotswarm-horizon-store`'s AGE-backed `HorizonDBGraphStore`, loaded via a
 * guarded dynamic import so the SDK builds/runs without it.
 */
export async function createGraphStoreForUrl(
    graphUrl: string | undefined,
    schema?: string,
    opts: { useManagedIdentity?: boolean; aadUser?: string; registrySchema?: string; namespaceCacheTtlMs?: number } = {},
): Promise<import("./graph-store.js").GraphStore | undefined> {
    if (!graphUrl) return undefined;
    if (!(graphUrl.startsWith("postgres://") || graphUrl.startsWith("postgresql://"))) {
        throw new Error(
            "PilotSwarm graph store requires a PostgreSQL (Apache AGE) URL. " +
            `Received unsupported graph URL: ${graphUrl}`,
        );
    }
    let mod: any;
    try {
        mod = await import(HORIZON_STORE_PACKAGE);
    } catch (err: any) {
        throw new Error(
            "graphDatabaseUrl requires the pilotswarm-horizon-store package, " +
            `which could not be loaded: ${err?.message || String(err)}. ` +
            "Install it, or unset graphDatabaseUrl to run without a graph store.",
        );
    }
    const HorizonDBGraphStore = mod.HorizonDBGraphStore;
    if (!HorizonDBGraphStore?.create) {
        throw new Error("pilotswarm-horizon-store did not export HorizonDBGraphStore.create");
    }
    // As with the facts provider: never forward the global MI flag into the
    // horizon graph store. The graph URL carries its own credentials; horizon
    // does not support AAD token auth and would reject the flag.
    if (opts.useManagedIdentity) {
        console.warn(
            "[graph] useManagedIdentity is set globally but the horizon graph provider does not " +
            "support managed identity; the graphDatabaseUrl must carry embedded credentials.",
        );
    }
    return HorizonDBGraphStore.create({
        connectionString: graphUrl,
        schema,
        graphName: schema,
        registrySchema: opts.registrySchema,
        namespaceCacheTtlMs: opts.namespaceCacheTtlMs,
    });
}

/**
 * Resolve where the facts store physically lives + which provider serves it,
 * shared by the worker, client, and management-client so they cannot drift
 * (enhancedfactstore 07 P3). Resolution is most-specific-first:
 *   url      = enhancedFactsDatabaseUrl ?? cmsFactsDatabaseUrl ?? store
 *   provider = factsProvider ?? (enhancedFactsDatabaseUrl ? "horizon" : "pg")
 *   schema   = horizon ? (enhancedFactsSchema ?? factsSchema) : factsSchema
 */
export function resolveFactsTarget(cfg: {
    store: string;
    cmsFactsDatabaseUrl?: string;
    enhancedFactsDatabaseUrl?: string;
    factsProvider?: "pg" | "horizon";
    factsSchema?: string;
    enhancedFactsSchema?: string;
}): { url: string; provider: "pg" | "horizon"; schema?: string } {
    const cmsFactsUrl = cfg.cmsFactsDatabaseUrl ?? cfg.store;
    const url = cfg.enhancedFactsDatabaseUrl ?? cmsFactsUrl;
    const provider = cfg.factsProvider ?? (cfg.enhancedFactsDatabaseUrl ? "horizon" : "pg");
    const schema = provider === "horizon"
        ? (cfg.enhancedFactsSchema ?? cfg.factsSchema)
        : cfg.factsSchema;
    return { url, provider, schema };
}

/** Retry/poll timing of the facts identity readiness (WO-SEC-10). */
export interface FactStoreIdentityTimingOptions {
    /** First retry delay after a failed identity reconcile; doubles up to identityRetryMaxMs. Default 5000. */
    identityRetryBaseMs?: number;
    /** Maximum retry delay. Default 300000. */
    identityRetryMaxMs?: number;
    /** Durable readiness poll interval once this store's own pair is ready (or absent). Default 30000. */
    identityPollMs?: number;
}

type IdentityPairState = "unknown" | "pending" | "ready" | "failed" | "absent";

const IDENTITY_STATES: ReadonlySet<string> = new Set(["pending", "ready", "failed", "absent"]);
const RECONCILE_STATES: ReadonlySet<string> = new Set(["pending", "ready", "failed", "absent", "stale", "refused"]);

function positiveMs(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** A short, single-line error description for logs and facts_identity_readiness.last_error. */
function shortError(err: unknown): string {
    const message = String((err as Error)?.message ?? err ?? "unknown error").replace(/\s+/g, " ").trim();
    return message.length > 200 ? `${message.slice(0, 200)}…` : message;
}

let nextIdentitySourceId = 0;

export class PgFactStore implements FactStore {
    private pool: any;
    /** Facts migrations have run (initialize). */
    private migrated = false;
    private initialized = false;
    private sql: ReturnType<typeof sqlForSchema>;
    /** CMS schema (same database) consulted for identity sessions on reads. */
    private cmsSchema: string;

    // ── Identity readiness (WO-SEC-10) ──
    /** Key of this store's entry in the process refusal registry. */
    private readonly identitySource: string;
    private readonly identityRetryBaseMs: number;
    private readonly identityRetryMaxMs: number;
    private readonly identityPollMs: number;
    /** This store's (facts schema, CMS schema) pair, as last seen. */
    private identityState: IdentityPairState = "unknown";
    /** Detail of the last failed reconcile of this pair. */
    private identityDetail = "";
    /** facts_identity_reconcile has registered this CMS schema (facts_identity_cms) at least once. */
    private identityRegistered = false;
    /**
     * WO-SEC-11: the last readiness registration (facts_identity_readiness_begin) failed or
     * returned no known state. Never ready until a later registration succeeds.
     */
    private identityRegistrationFailed = false;
    /** Last recorded refusal reason of this store (to log transitions only). */
    private identityRefusal: string | null = null;
    private identityRetryDelayMs: number;
    private identityTimer: ReturnType<typeof setTimeout> | null = null;
    /** Serializes reconcile attempts, polls and readiness checks: never two at once. */
    private identityChain: Promise<unknown> = Promise.resolve();
    private closed = false;
    /** WO-SEC-17: the separate migration credential's pool (none: migrate over the runtime pool). */
    private migrationPool: any = null;

    private constructor(pool: any, schema: string, cmsSchema: string, timing: FactStoreIdentityTimingOptions = {}) {
        this.pool = pool;
        this.sql = sqlForSchema(schema);
        this.cmsSchema = cmsSchema;
        this.identitySource = `facts-store:${++nextIdentitySourceId}:${schema}:${cmsSchema}`;
        this.identityRetryBaseMs = positiveMs(timing.identityRetryBaseMs, 5_000);
        this.identityRetryMaxMs = Math.max(this.identityRetryBaseMs, positiveMs(timing.identityRetryMaxMs, 300_000));
        this.identityPollMs = positiveMs(timing.identityPollMs, 30_000);
        this.identityRetryDelayMs = this.identityRetryBaseMs;
    }

    static readonly DEFAULT_POOL_MAX = 3;

    static async create(
        connectionString: string,
        schema?: string,
        opts: {
            useManagedIdentity?: boolean;
            aadUser?: string;
            cmsSchema?: string;
            /**
             * WO-SEC-17: a separate migration credential. The facts migrations run over it (one
             * connection, closed with the store); the runtime pool only serves traffic.
             */
            migrationConnectionString?: string;
        } & FactStoreIdentityTimingOptions = {},
    ): Promise<PgFactStore> {
        const { default: pg } = await import("pg");
        const { buildPgPoolConfig } = await import("./pg-pool-factory.js");

        const configuredPoolMax = Number.parseInt(process.env.PILOTSWARM_FACTS_PG_POOL_MAX ?? "", 10);
        const poolMax = Number.isFinite(configuredPoolMax) && configuredPoolMax > 0
            ? configuredPoolMax
            : PgFactStore.DEFAULT_POOL_MAX;

        const poolConfig = buildPgPoolConfig({
            connectionString,
            useManagedIdentity: opts.useManagedIdentity,
            aadUser: opts.aadUser,
            max: poolMax,
        });

        const pool = new pg.Pool(poolConfig);

        pool.on("error", (err: Error) => {
            console.error("[facts] pool idle client error (non-fatal):", err.message);
        });

        const store = new PgFactStore(pool, schema ?? DEFAULT_SCHEMA, opts.cmsSchema?.trim() || DEFAULT_CMS_SCHEMA, {
            identityRetryBaseMs: opts.identityRetryBaseMs,
            identityRetryMaxMs: opts.identityRetryMaxMs,
            identityPollMs: opts.identityPollMs,
        });
        if (opts.migrationConnectionString) {
            const migrationPool = new pg.Pool(buildPgPoolConfig({
                connectionString: opts.migrationConnectionString,
                useManagedIdentity: opts.useManagedIdentity,
                max: 1,
            }));
            migrationPool.on("error", (err: Error) => {
                console.error("[facts] migration pool idle client error (non-fatal):", err.message);
            });
            store.migrationPool = migrationPool;
        }
        return store;
    }

    /**
     * Run the facts migrations (once), then reconcile identity protection with
     * the CMS schema unless this store's pair is already ready: a second call
     * re-attempts a failed reconcile. Never throws for reconcile problems —
     * managed use of the store continues; session rows stay hidden by the
     * database gate (facts 0016) until the readiness is positive.
     */
    async initialize(): Promise<void> {
        if (!this.migrated) {
            await runFactsMigrations(this.migrationPool ?? this.pool, this.sql.schema);
            this.migrated = true;
        }
        this.initialized = true;
        if (this.closed) return;
        // WO-SEC-14: no store identity row is created here (no trust-on-first-use). The store is
        // bound to this server when the migrator creates the facts schema, or by the owner-only
        // rotation (rotateIdentityFactsStore); otherwise facts_identity_store_id() is NULL and refused.
        await this.assertRuntimeRole();
        registerIdentityReadinessSource(this);
        if (this.identityState !== "ready") {
            await this.runIdentity(() => this.reconcileIdentity());
        }
    }

    /**
     * The (facts schema, CMS schema) pair whose readiness this store reports
     * (IdentityReadinessSource). WO-SEC-13: the store identity is not part of it; it is read live
     * by every identityReadiness() call (never cached on this object).
     */
    identityPair(): { factsSchema: string; cmsSchema: string } {
        return { factsSchema: this.sql.schema, cmsSchema: this.cmsSchema };
    }

    /**
     * Fresh durable check: this store's pair is positively ready (its readiness row exists, is
     * ready and stamped with the current rule epoch and store id, facts 0019
     * facts_identity_pair_ready) AND the facts schema is ready as a whole. `storeId` is the live
     * facts_identity_store_id() read by this same query (null when unreadable: never ready).
     */
    async identityReadiness(): Promise<{ ready: boolean; reason: string | null; storeId: string | null }> {
        if (this.closed) return { ready: false, reason: `facts schema ${this.sql.schema}: the facts store is closed`, storeId: null };
        return this.runIdentity(() => this.checkIdentityReadiness(null));
    }

    /** Queue `fn` behind any running reconcile/poll/check (never overlapping). */
    private runIdentity<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.identityChain.then(fn, fn);
        this.identityChain = run.catch(() => undefined);
        return run;
    }

    /**
     * IDS-SEC-08 / WO-SEC-9 / WO-SEC-10: register the CMS schema (identity facts
     * marked on write, hard-deleted with their identity session, facts 0014),
     * protect tombstoned session ids and quarantine identity-era orphan facts
     * (0015). The attempt is recorded durably (0016): begin before (a crash or
     * failure leaves a not-ready row), mark after. WO-SEC-11: a failed registration (begin
     * throws or returns no known state) is not reconciled and never ends ready: the pair is
     * recorded failed (best effort) and retried by the timer.
     */
    private async reconcileIdentity(): Promise<void> {
        if (this.closed) return;
        try {
            // WO-SEC-17: the runtime never reconciles. The maintenance role runs
            // facts_identity_reconcile_and_mark() (pilotswarm identity reconcile) for the catalog, pin and
            // flag of the stored deployment binding; this store only reads the durable readiness.
            await this.checkIdentityReadiness(null);
        } finally {
            this.scheduleIdentityTimer();
        }
    }

    /**
     * WO-SEC-16 / WO-SEC-17: refuse to run as a role that owns the identity control tables, is a
     * superuser or is a member of the maintenance (admin) role. WO-SEC-17: always checked, before
     * the store serves traffic, whatever the identity flag and whether or not the store has held
     * identity data. Migrations run over the separate migration credential
     * (PILOTSWARM_FACTS_MIGRATION_DATABASE_URL), never over this pool.
     */
    private async assertRuntimeRole(): Promise<void> {
        let row: { privileged?: unknown; problem?: unknown; held?: unknown } | undefined;
        try {
            const { rows } = await this.pool.query(
                `SELECT x.superuser OR x.owner OR x.admin AS privileged, `
                + `CASE WHEN x.superuser THEN 'is a superuser' `
                + `WHEN x.owner THEN 'owns (or is a member of the owner of) the identity control tables' `
                + `WHEN x.admin THEN 'is a member of the ' || $2 || ' maintenance role' END AS problem, x.held `
                + `FROM (SELECT COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) AS superuser, `
                // The facts schema owner and the owner of every identity control table that exists
                // (a dropped table can neither hide nor fake the answer).
                + `(COALESCE(pg_catalog.pg_has_role(current_user, (SELECT n.nspowner FROM pg_catalog.pg_namespace n WHERE n.nspname = $3), 'MEMBER'), false) `
                + `OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid IN (to_regclass($1), to_regclass($4), to_regclass($5), to_regclass($6)) `
                + `AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER'))) AS owner, `
                + `CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $2) `
                + `THEN pg_catalog.pg_has_role(current_user, $2, 'MEMBER') ELSE false END AS admin, `
                + `EXISTS (SELECT 1 FROM ${this.sql.table.identityMarker}) AS held) x`,
                [`${this.sql.table.identityStore}`, IDENTITY_ADMIN_ROLE, this.sql.schema,
                    `${this.sql.table.identityReadiness}`, `${this.sql.table.identityMarker}`, `${this.sql.schema}.facts_identity_cms`]);
            row = rows?.[0];
        } catch (err) {
            throw new IdentitySessionError(
                `${IDENTITY_RUNTIME_ROLE_PRIVILEGED}: the facts store role could not be checked (facts schema ${this.sql.schema}): ${shortError(err)}`,
                IDENTITY_RUNTIME_ROLE_PRIVILEGED, 503);
        }
        if (row?.privileged === false) return;
        const problem = typeof row?.problem === "string" && row.problem ? row.problem : "could not be shown to be unprivileged";
        throw new IdentitySessionError(
            `${IDENTITY_RUNTIME_ROLE_PRIVILEGED}: the facts store role ${problem} (facts schema ${this.sql.schema}); `
            + `run identity facts stores as a LOGIN member of pilotswarm_identity_runtime only`,
            IDENTITY_RUNTIME_ROLE_PRIVILEGED, 503);
    }

    /**
     * WO-SEC-16: run one facts function behind the in-statement pin gate (facts 0022
     * facts_identity_gate): the deployment pin, the flag and read/write ride as the last three
     * parameters of the SAME statement, so no separate precheck can race a restore. A refusal
     * raises inside the statement (nothing is read or written) and maps to IdentitySessionError.
     */
    private async gated(call: string, params: unknown[], opts: { read: boolean; alias?: string }): Promise<{ rows: any[] }> {
        // WO-SEC-17 (facts 0023): `call` names a facts_gated_<op> routine. It checks the stored
        // deployment binding (pin, flag, catalog) and this worker's pin and flag inside the SAME
        // statement; the runtime role has no other way to the facts tables.
        const n = params.length;
        const tail = `$${n + 1}::jsonb, $${n + 2}`;
        const gatedCall = call.endsWith("()") ? `${call.slice(0, -1)}${tail})` : call.replace(/\)\s*$/, `, ${tail})`);
        const text = opts.alias ? `SELECT ${gatedCall} AS ${opts.alias}` : `SELECT * FROM ${gatedCall}`;
        const pin = identityFactsStorePinJson(this.sql.schema, process.env);
        const flag = identityFlagOn(process.env);
        if (flag && pin === "[]") {
            // Defense in depth: the database refuses this too; nothing is sent without a pin.
            throw new IdentitySessionError(
                `${IDENTITY_FACTS_STORE_PIN_MISSING}: PILOTSWARM_IDENTITY_FACTS_STORE_PIN has no entry for facts schema ${this.sql.schema}`,
                IDENTITY_FACTS_STORE_PIN_MISSING, 503);
        }
        try {
            return await this.pool.query(text, [...params, pin, flag]);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const m = /\b(IDENTITY_FACTS_(?:STORE_(?:PIN_MISSING|PIN_MISMATCH|HELD|COPIED|UNBOUND|UNCLASSIFIED)|DEPLOYMENT_(?:UNSET|MISMATCH)))\b/.exec(msg);
            if (m) throw new IdentitySessionError(msg, m[1], 503);
            throw err;
        }
    }

    /**
     * Read the durable readiness and update this store's entry in the process
     * refusal registry. `ownOk` is the outcome of the reconcile just run; null
     * reads this pair's durable state instead. WO-SEC-11: the pair decision is
     * facts_identity_pair_ready(cmsSchema) (facts 0017) — a missing own row is
     * never ready, and local state alone never makes the pair ready.
     */
    private async checkIdentityReadiness(ownOk: boolean | null): Promise<{ ready: boolean; reason: string | null; storeId: string | null }> {
        let ready = false;
        let reason: string | null;
        let storeId: string | null = null;
        try {
            const { rows } = await this.pool.query(
                `SELECT (SELECT r.state FROM ${this.sql.table.identityReadiness} r WHERE r.cms_schema = $1) AS own_state, `
                + `(SELECT r.store_id::text FROM ${this.sql.table.identityReadiness} r WHERE r.cms_schema = $1) AS own_store_id, `
                + `(SELECT r.rule_epoch FROM ${this.sql.table.identityReadiness} r WHERE r.cms_schema = $1) AS own_rule_epoch, `
                + `${this.sql.fn.identityStoreId}()::text AS store_id, `
                + `${this.sql.fn.identityStoreState}() AS store_state, `
                + `${this.sql.fn.identityPairReady}($1) AS pair_ready, `
                + `${this.sql.fn.identityReady}() AS ready, `
                + `${this.sql.fn.identityPinState}($2::jsonb) AS pin_state`,
                [this.cmsSchema, identityFactsStorePinJson(this.sql.schema, process.env)]);
            const row = rows?.[0];
            const own = row?.own_state;
            const ownState = typeof own === "string" && IDENTITY_STATES.has(own) ? own as IdentityPairState : null;
            // WO-SEC-13: the live store identity of this query; the own row must carry it and the current rule epoch.
            storeId = typeof row?.store_id === "string" && row.store_id.trim() ? row.store_id.trim() : null;
            const ownStamped = storeId !== null
                && Number(row?.own_rule_epoch) === IDENTITY_RULE_EPOCH
                && typeof row?.own_store_id === "string" && row.own_store_id.trim() === storeId;
            const pairReady = row?.pair_ready === true;
            const durableReady = row?.ready === true;
            if (this.identityRegistrationFailed) {
                this.identityState = "failed";
            } else if (ownOk === null || (ownOk === true && ownState !== "ready")) {
                // WO-SEC-12: the durable row decides; local 'absent' only while the row says absent.
                // No durable row: a reconcile is due (never assumed absent).
                // WO-SEC-13: a ready row from an older rule epoch or another store identity is closed:
                // a reconcile is due (the timer / next initialize re-runs it and mark re-stamps the row).
                this.identityState = ownState === "ready" && !ownStamped ? "pending" : ownState ?? "pending";
            }
            ready = pairReady && ownStamped && ownOk !== false && !this.identityRegistrationFailed && this.identityState === "ready";
            // WO-SEC-15/16: with the flag on, the external pin must match the live store (read by this query).
            const pinState = row?.pin_state;
            const pinRefusal = !identityFlagOn(process.env) || pinState === "ok" ? null
                : pinState === "missing"
                    ? { message: `${IDENTITY_FACTS_STORE_PIN_MISSING}: PILOTSWARM_IDENTITY_FACTS_STORE_PIN has no entry for facts schema ${this.sql.schema}` }
                    : { message: `${IDENTITY_FACTS_STORE_PIN_MISMATCH}: the live facts store (store id, server identity or address) is not the pinned one` };
            if (pinRefusal !== null) ready = false;
            let other: string | null = null;
            const storeState = typeof row?.store_state === "string" ? row.store_state : null;
            if (!ready && storeState === "copied") {
                // WO-SEC-14: named even when registration failed; the copy is the cause to act on.
                other = `${IDENTITY_FACTS_STORE_COPIED}: this facts store is a copy from another server `
                    + `(clone or restore); run the identity store rotation before serving traffic`;
            } else if (!ready && storeState === "unbound") {
                other = `${IDENTITY_FACTS_STORE_UNBOUND}: this facts store has no server identity; run the identity store rotation`;
            } else if (pinRefusal !== null) {
                other = pinRefusal.message;
            } else if (!ready && !this.identityRegistrationFailed) {
                if (storeId === null) {
                    other = "the facts store identity (facts_identity_store) is missing or unreadable";
                } else if (ownState === "ready" && !ownStamped) {
                    other = "this pair's readiness predates the current rule epoch or store identity (reconcile due)";
                } else if (this.identityState === "ready" && !durableReady) {
                    other = "another session catalog sharing this facts schema is not reconciled";
                } else if (!ownState) {
                    other = "this pair has no durable readiness row (not registered)";
                } else if (this.identityState === "ready") {
                    other = "this pair is not durably ready";
                }
            }
            reason = ready ? null : this.identityReason(other);
        } catch (err) {
            reason = this.identityReason(`readiness check failed: ${shortError(err)}`);
            storeId = null;
        }
        this.setIdentityView(ready, reason);
        return { ready, reason, storeId };
    }

    private identityReason(other: string | null): string {
        const pair = `facts schema ${this.sql.schema}, CMS schema ${this.cmsSchema}`;
        if (other !== null && (other.startsWith(IDENTITY_FACTS_STORE_COPIED) || other.startsWith(IDENTITY_FACTS_STORE_UNBOUND)
            || other.startsWith(IDENTITY_FACTS_STORE_PIN_MISSING) || other.startsWith(IDENTITY_FACTS_STORE_PIN_MISMATCH))) {
            return `facts identity readiness is not positive (${pair}): ${other}`;
        }
        if (this.identityState === "absent") return `${pair}: ${this.identityDetail || "the session catalog has no identity sessions table"}`;
        const own = other ?? (this.identityState === "failed" && this.identityDetail
            ? this.identityDetail
            : `identity reconcile ${this.identityState === "failed" ? "failed" : "pending"}`);
        return `facts identity readiness is not positive (${pair}): ${own}`;
    }

    /** Update this store's entry in the process refusal registry; log transitions only. */
    private setIdentityView(ready: boolean, reason: string | null): void {
        if (this.closed) return;
        if (ready) {
            clearIdentityFactsRefusal(this.identitySource);
            if (this.identityRefusal !== null) {
                console.info(`[facts] identity readiness positive again (facts schema ${this.sql.schema}, CMS schema ${this.cmsSchema})`);
            }
            this.identityRefusal = null;
            return;
        }
        const text = reason ?? this.identityReason(null);
        recordIdentityFactsRefusal(text, this.identitySource);
        if (this.identityRefusal !== text) {
            console.warn(`[facts] ${IDENTITY_FACTS_NOT_RECONCILED}: identity sessions are refused (${text})`);
        }
        this.identityRefusal = text;
    }

    /**
     * One timer per store (unref'd): while this pair is not ready, retry the
     * reconcile with exponential backoff; once ready (or absent), poll the
     * durable readiness so another process's failure becomes visible here.
     */
    private scheduleIdentityTimer(): void {
        if (this.identityTimer) {
            clearTimeout(this.identityTimer);
            this.identityTimer = null;
        }
        if (this.closed) return;
        const retry = this.identityState !== "ready" && this.identityState !== "absent";
        let delay: number;
        if (retry) {
            delay = this.identityRetryDelayMs;
            this.identityRetryDelayMs = Math.min(this.identityRetryDelayMs * 2, this.identityRetryMaxMs);
        } else {
            this.identityRetryDelayMs = this.identityRetryBaseMs;
            delay = this.identityPollMs;
        }
        const timer = setTimeout(() => {
            if (this.identityTimer === timer) this.identityTimer = null;
            if (this.closed) return;
            void this.runIdentity(async () => {
                if (this.closed) return;
                if (this.identityState !== "ready") {
                    // Not ready: retry. Absent: re-run begin (a catalog migrated since is reconciled).
                    await this.reconcileIdentity();   // reschedules itself
                    return;
                }
                try {
                    await this.checkIdentityReadiness(null);
                } finally {
                    this.scheduleIdentityTimer();
                }
            }).catch(() => undefined);
        }, delay);
        (timer as { unref?: () => void }).unref?.();
        this.identityTimer = timer;
    }

    async storeFact(input: StoreFactInput): Promise<StoredFactResult>;
    async storeFact(input: StoreFactInput[]): Promise<{ stored: number; facts: StoredFactResult[] }>;
    async storeFact(input: StoreFactInput | StoreFactInput[]): Promise<StoredFactResult | { stored: number; facts: StoredFactResult[] }> {
        const inputs = Array.isArray(input) ? input : [input];
        if (inputs.length === 0) return { stored: 0, facts: [] };
        const facts = inputs.map((input) => {
            const shared = input.shared === true;
            return {
                scopeKey: computeScopeKey(input.key, shared, input.sessionId),
                key: input.key,
                value: input.value,
                agentId: input.agentId ?? null,
                sessionId: input.sessionId ?? null,
                shared,
                transient: !shared,
                tags: input.tags ?? [],
            };
        });
        const { rows } = await this.gated(`${this.sql.fn.storeFact}($1::jsonb)`, [JSON.stringify(facts)],
            { read: false, alias: "committed" });
        const storedFacts: StoredFactResult[] = facts.map((fact) => ({ key: fact.key, shared: fact.shared, stored: true }));
        const result = {
            // The database's RETURNING count, not the input length. The upsert
            // has no WHERE, so today the two always agree — reporting the real
            // one means a future SQL change that drops rows becomes visible
            // here instead of being silently papered over by an assertion
            // about the input. bulk_store_facts' committed_count rides this.
            stored: Number(rows?.[0]?.committed ?? 0),
            facts: storedFacts,
        };
        return Array.isArray(input) ? result : result.facts[0];
    }

    async readFacts(
        query: ReadFactsQuery,
        access?: AccessContext,
    ): Promise<{ count: number; facts: FactRecord[] }> {
        const readerSessionId = access?.readerSessionId ?? null;
        const grantedSessionIds = access?.grantedSessionIds ?? [];
        const unrestricted = access?.unrestricted === true;
        const scope = query.scope ?? "accessible";
        const keyPattern = normalizeLikePattern(query.keyPattern) ?? null;
        const maxRows = query.limit ?? 50;
        // Distinguish "no scopeKeys filter" (undefined → null) from "read exactly
        // these facts" (an array — even empty → narrows). An empty array must
        // return nothing, never widen the read (governance: scopeKeys only narrows).
        const scopeKeys = query.scopeKeys === undefined ? null : query.scopeKeys;
        // Identity sessions (IDS-SEC-07): the proc keeps identity-session facts
        // with their owner principal / identity tree, whatever the scope.
        const principalProvider = typeof access?.principal?.provider === "string" ? access.principal.provider.trim() : "";
        const principalSubject = typeof access?.principal?.subject === "string" ? access.principal.subject.trim() : "";
        const hasPrincipal = principalProvider !== "" && principalSubject !== "";

        const { rows } = await this.gated(
            `${this.sql.fn.readFacts}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
                scope,
                readerSessionId,
                grantedSessionIds.length > 0 ? grantedSessionIds : null,
                keyPattern,
                query.tags && query.tags.length > 0 ? query.tags : null,
                query.sessionId ?? null,
                query.agentId ?? null,
                maxRows,
                unrestricted,
                scopeKeys,
                this.cmsSchema,
                hasPrincipal ? principalProvider : null,
                hasPrincipal ? principalSubject : null,
            ],
            { read: true },
        );

        return {
            count: rows.length,
            facts: rows.map(mapFactRow),
        };
    }

    async deleteFact(input: DeleteFactInput & { pattern: true }): Promise<DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput & { pattern?: false | undefined }): Promise<DeletedFactResult>;
    async deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult> {
        if (input.pattern === true) {
            const keyPattern = normalizeLikePattern(input.key);
            if (!keyPattern) throw new Error("deleteFact pattern mode requires key");
            const scope = input.scope ?? (input.shared === true ? "shared" : "session");
            // IDS-SEC-08: shared/all pattern deletes skip identity facts (row-level, in the proc).
            const { rows } = await this.gated(
                `${this.sql.fn.deleteFact}($1, $2, $3, $4, $5, $6)`,
                [keyPattern, true, scope, input.sessionId ?? null, input.unrestricted === true, this.cmsSchema],
                { read: false, alias: "deleted_count" },
            );
            return { keyPattern, scope, deleted: Number(rows[0]?.deleted_count) || 0 };
        }
        const shared = input.shared === true;
        const scopeKey = computeScopeKey(input.key, shared, input.sessionId);
        const { rows } = await this.gated(
            `${this.sql.fn.deleteFact}($1, $2, $3, $4, $5, $6)`,
            [scopeKey, false, null, null, false, this.cmsSchema],
            { read: false, alias: "deleted_count" },
        );
        return {
            key: input.key,
            shared,
            deleted: Number(rows[0]?.deleted_count) > 0,
        };
    }

    async deleteSessionFactsForSession(sessionId: string): Promise<number> {
        const { rows } = await this.gated(`${this.sql.fn.deleteSessionFacts}($1)`, [sessionId],
            { read: false, alias: "deleted_count" });
        return Number(rows[0]?.deleted_count) || 0;
    }

    async getSessionFactsStats(sessionId: string): Promise<FactsStatsRow[]> {
        const { rows } = await this.gated(`${this.sql.fn.getSessionFactsStats}($1)`, [sessionId], { read: true });
        return rows.map(rowToFactsStatsRow);
    }

    async getFactsStatsForSessions(sessionIds: string[]): Promise<FactsStatsRow[]> {
        if (!sessionIds || sessionIds.length === 0) return [];
        const { rows } = await this.gated(`${this.sql.fn.getFactsStatsForSessions}($1)`, [sessionIds], { read: true });
        return rows.map(rowToFactsStatsRow);
    }

    async getSharedFactsStats(): Promise<FactsStatsRow[]> {
        const { rows } = await this.gated(`${this.sql.fn.getSharedFactsStats}()`, [], { read: true });
        return rows.map(rowToFactsStatsRow);
    }

    async readUncrawledFacts(
        opts: { keyPrefix?: string; namespace?: string; limit?: number } = {},
    ): Promise<{ count: number; facts: FactRecord[] }> {
        // Literal key prefix (NOT a LIKE pattern) — the proc escapes %/_/\ so any
        // metacharacters match literally. `namespace` is a deprecated alias for
        // `keyPrefix`. An empty prefix means "all scopes" (NULL to the proc).
        const raw = opts.keyPrefix ?? opts.namespace ?? null;
        const keyPrefix = typeof raw === "string" && raw !== "" ? raw : null;
        const limit = Math.min(opts.limit ?? 20, 500);
        const { rows } = await this.gated(`${this.sql.fn.readUncrawledFacts}($1, $2)`, [keyPrefix, limit], { read: true });
        return {
            count: rows.length,
            facts: rows.map(mapFactRow),
        };
    }

    async setFactsCrawled(
        input: SetFactsCrawledInput,
    ): Promise<{ affected: number; skipped: number }> {
        const norm = normalizeSetFactsCrawled(input);
        const call = norm.mode === "prefix"
            ? `${this.sql.fn.setCrawledByPrefix}($1, $2)`
            : `${this.sql.fn.setCrawledByKeys}($1::jsonb, $2)`;
        const arg = norm.mode === "prefix" ? norm.prefix : JSON.stringify(norm.keys);
        const { rows } = await this.gated(call, [arg, norm.crawled], { read: false });
        return {
            affected: Number(rows[0]?.affected) || 0,
            skipped: Number(rows[0]?.skipped) || 0,
        };
    }

    async purgeExpiredFacts(ttlSeconds: number, limit = 1000): Promise<number> {
        const { rows } = await this.gated(`${this.sql.fn.purgeExpiredFacts}($1, $2)`,
            [Math.max(0, Math.floor(ttlSeconds)), Math.max(1, Math.floor(limit))], { read: false, alias: "purged" });
        return Number(rows[0]?.purged) || 0;
    }

    async getFactsTombstoneStats(ttlSeconds = 21_600): Promise<FactsTombstoneStats> {
        const { rows } = await this.gated(`${this.sql.fn.factsTombstoneStats}($1)`,
            [Math.max(0, Math.floor(ttlSeconds))], { read: true });
        if (!rows?.length) {
            // WO-SEC-11: the aggregate is gated (facts 0017) while facts identity readiness is not
            // positive. Fail closed with an explicit error instead of fabricated zero counts.
            throw new IdentitySessionError(
                `${IDENTITY_FACTS_NOT_RECONCILED}: facts tombstone stats are withheld while facts identity `
                + `readiness is not positive (facts schema ${this.sql.schema})`,
                IDENTITY_FACTS_NOT_RECONCILED, 503);
        }
        return mapTombstoneStatsRow(rows[0]);
    }

    async forcePurgeFacts(input: ForcePurgeFactsInput): Promise<number> {
        const cutoff = input.cutoff instanceof Date ? input.cutoff : new Date(input.cutoff);
        const { rows } = await this.gated(
            `${this.sql.fn.forcePurgeFacts}($1, $2, $3, $4)`,
            [
                cutoff,
                input.onlyUnreconciled === true,
                input.keyPrefix ?? null,
                Math.max(1, Math.floor(input.limit ?? 1000)),
            ],
            { read: false, alias: "purged" },
        );
        return Number(rows[0]?.purged) || 0;
    }

    async close(): Promise<void> {
        this.closed = true;
        if (this.identityTimer) {
            clearTimeout(this.identityTimer);
            this.identityTimer = null;
        }
        unregisterIdentityReadinessSource(this);
        // Let a running reconcile/poll finish before the pool goes away (no query after close).
        await this.identityChain.catch(() => undefined);
        try {
            await this.pool.end();
        } catch {}
        if (this.migrationPool) {
            const migrationPool = this.migrationPool;
            this.migrationPool = null;
            try {
                await migrationPool.end();
            } catch {}
        }
    }
}

/** Map a PG facts row to a FactRecord (shared by readFacts + readUncrawledFacts). */
function mapFactRow(row: any): FactRecord {
    return {
        scopeKey: row.scope_key,
        key: row.key,
        value: row.value,
        agentId: row.agent_id ?? null,
        sessionId: row.session_id ?? null,
        shared: row.shared === true,
        tags: Array.isArray(row.tags) ? row.tags : [],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at ? new Date(row.deleted_at) : null,
        etag: Number(row.etag ?? 0),
    };
}

function mapTombstoneStatsRow(row: any): FactsTombstoneStats {
    const age = row.oldest_unreconciled_age_seconds;
    return {
        pendingTotal: Number(row.pending_total ?? 0),
        unreconciled: Number(row.unreconciled ?? 0),
        ttlBlocked: Number(row.ttl_blocked ?? 0),
        oldestUnreconciledAgeSeconds: age == null ? null : Number(age),
        reconciledUnswept: Number(row.reconciled_unswept ?? 0),
    };
}

/** Map a PG row to FactsStatsRow. Used by all three facts-stats procs. */
function rowToFactsStatsRow(row: any): FactsStatsRow {
    const ns = String(row.namespace ?? "(other)");
    const namespace: FactsNamespace =
        ns === "skills" || ns === "asks" || ns === "intake" || ns === "config"
            ? ns
            : "(other)";
    return {
        namespace,
        factCount: Number(row.fact_count) || 0,
        totalValueBytes: Number(row.total_value_bytes) || 0,
        oldestCreatedAt: row.oldest_created_at ? new Date(row.oldest_created_at) : null,
        newestUpdatedAt: row.newest_updated_at ? new Date(row.newest_updated_at) : null,
    };
}
