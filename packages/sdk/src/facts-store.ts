/**
 * Facts Store — persistent key/value memory for agents and sessions.
 *
 * Facts live in PostgreSQL and are designed for:
 *   - session-scoped durable memory
 *   - shared cross-agent knowledge
 *   - session cleanup when a session is deleted
 */

import { runFactsMigrations } from "./facts-migrator.js";
import { FACTS_DRAIN_SQL, FACTS_EPOCH, FACTS_FENCE_VIOLATIONS_SQL } from "./facts-migrations.js";
import { identityFlagOn } from "./identity-sessions.js";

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

/** Operator change aimed at one session: refused in the store when that session is private. */
export interface FactWriteOptions {
    guardPrivate?: boolean;
}

/**
 * Error from the store's Run-as-me checks: `code` is IDENTITY_SESSION_DENIED,
 * or FACTS_ACCESS_FENCE when another database role can reach the fact tables.
 */
export class FactStoreIdentityError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = "FactStoreIdentityError";
        this.code = code;
    }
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
     * Read only session-scoped facts of the reader and the granted sessions: never a shared fact, whatever the
     * scope. A store that does not set {@link FactStore.supportsIdentityScoping} may ignore it, so callers check that flag.
     */
    excludeShared?: boolean;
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
export interface SharedFactsVisibility {
    visible: number;
    private: number;
    unclassified: number;
    unclassifiedSessions: number;
}

export interface FactsStatsRow {
    namespace: FactsNamespace;
    factCount: number;
    totalValueBytes: number;
    oldestCreatedAt: Date | null;
    newestUpdatedAt: Date | null;
}

export type FactSessionMode = "managed" | "private" | "unknown";

/**
 * One session's classification. The incarnation is the catalog's immutable id for this life of the session id;
 * a managed mark is bound to it, and a different incarnation of the same id never opens the earlier rows.
 */
export interface FactSessionClass {
    mode: FactSessionMode;
    incarnation?: string | null;
}

/**
 * Classifies session ids: "managed" opens a session's rows, "private" keeps them private, and "unknown" (the
 * catalog has no row) withdraws a managed mark so the rows stay private until the next classification pass.
 * A bare "managed" with no incarnation cannot be bound and counts as "unknown" in the SQL store.
 */
export type FactSessionClassifier = (sessionIds: string[]) => Promise<Map<string, FactSessionMode | FactSessionClass>>;

/** A session's binding request for the fact store's classification. */
export interface FactSessionBinding extends FactSessionClass {
    sessionId: string;
}

export function factSessionModeOf(value: FactSessionMode | FactSessionClass | null | undefined): FactSessionMode {
    const mode = typeof value === "string" ? value : value?.mode;
    return mode === "managed" || mode === "private" ? mode : "unknown";
}

function factSessionIncarnationOf(value: FactSessionMode | FactSessionClass | null | undefined): string | null {
    const inc = typeof value === "object" && value ? value.incarnation : null;
    return typeof inc === "string" && inc.length > 0 ? inc : null;
}

export interface FactStore {
    /** True when readFacts honors AccessContext.excludeShared, so a Run-as-me tree can keep its facts to itself. */
    readonly supportsIdentityScoping?: boolean;
    /**
     * Record Run-as-me session ids as private. A store that implements this keeps their rows out of every
     * unrestricted or cross-session path (admin reads, the crawl queue, crawl flags, pattern deletes) in SQL, and
     * keeps them private after the session is deleted.
     */
    markIdentityPrivateSessions?(sessionIds: string[]): Promise<void>;
    /**
     * Record sessions the catalog positively classified as managed, each bound to its catalog incarnation. A
     * session row is open to cross-session paths only when its session is recorded managed for that incarnation.
     */
    markIdentityManagedSessions?(sessions: Array<{ sessionId: string; incarnation: string }>): Promise<void>;
    /**
     * Bind sessions to their catalog classification and incarnation. Returns the ids whose stored rows belong to
     * a different incarnation; those rows are now private and the caller must refuse the read or write.
     */
    bindIdentitySessions?(sessions: FactSessionBinding[]): Promise<string[]>;
    /** Session ids with facts that are neither managed nor private, in id order after `after` (classification pass). */
    listUnclassifiedFactSessionIds?(after: string | null, limit: number): Promise<string[]>;
    /** Session ids recorded managed, in id order after `after`; each pass revalidates them against the catalog. */
    listIdentityManagedSessionIds?(after: string | null, limit: number): Promise<string[]>;
    /** Withdraw managed marks (the catalog no longer knows the session); private marks are never withdrawn. */
    withdrawIdentityManagedSessions?(sessionIds: string[]): Promise<void>;
    /** Withdraw every managed mark, after a restore, import or id reuse; returns how many were withdrawn. */
    resetIdentityManagedSessions?(): Promise<number>;
    /** Classify each writing session before its first write; null turns write-time classification off. */
    setSessionClassifier?(classifier: FactSessionClassifier | null): void;
    initialize(): Promise<void>;
    storeFact(input: StoreFactInput, options?: FactWriteOptions): Promise<StoredFactResult>;
    storeFact(input: StoreFactInput[], options?: FactWriteOptions): Promise<{ stored: number; facts: StoredFactResult[] }>;
    readFacts(query: ReadFactsQuery, access?: AccessContext): Promise<{
        count: number;
        facts: FactRecord[];
    }>;
    deleteFact(input: DeleteFactInput & { pattern: true }, options?: FactWriteOptions): Promise<DeletedFactsResult>;
    deleteFact(input: DeleteFactInput & { pattern?: false | undefined }, options?: FactWriteOptions): Promise<DeletedFactResult>;
    deleteFact(input: DeleteFactInput, options?: FactWriteOptions): Promise<DeletedFactResult | DeletedFactsResult>;
    deleteSessionFactsForSession(sessionId: string): Promise<number>;
    /** Per-session non-shared facts, bucketed by namespace. */
    getSessionFactsStats(sessionId: string): Promise<FactsStatsRow[]>;
    /** Same shape, aggregated across an array of session ids (used for spawn trees). */
    getFactsStatsForSessions(sessionIds: string[]): Promise<FactsStatsRow[]>;
    /** Shared (cross-session) facts bucketed by namespace. */
    getSharedFactsStats(): Promise<FactsStatsRow[]>;
    /**
     * PRIVILEGED (operator) count of live shared facts: visible, private to a Run-as-me session, or hidden until
     * their session is classified. Counts only. Optional: stores without Run-as-me facts omit it.
     */
    getSharedFactsVisibility?(): Promise<SharedFactsVisibility>;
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
            storeFact:                 `${schema}.facts_store_fact_v2`,
            readFacts:                 `${schema}.facts_read_facts_v2`,
            deleteFact:                `${schema}.facts_delete_fact_v2`,
            deleteSessionFacts:        `${schema}.facts_delete_session_facts_v2`,
            getSessionFactsStats:      `${schema}.facts_get_session_facts_stats_v2`,
            getFactsStatsForSessions:  `${schema}.facts_get_facts_stats_for_sessions_v2`,
            getSharedFactsStats:       `${schema}.facts_get_shared_facts_stats_v2`,
            readUncrawledFacts:        `${schema}.facts_read_uncrawled_v2`,
            setCrawledByKeys:          `${schema}.facts_set_crawled_by_keys_v2`,
            setCrawledByPrefix:        `${schema}.facts_set_crawled_by_prefix_v2`,
            purgeExpiredFacts:         `${schema}.facts_purge_expired_v2`,
            factsTombstoneStats:       `${schema}.facts_tombstone_stats_v2`,
            forcePurgeFacts:           `${schema}.facts_force_purge_v2`,
            sharedFactsVisibility:     `${schema}.facts_shared_visibility_v2`,
            storeFactGuarded:          `${schema}.facts_store_fact_guarded_v2`,
            deleteFactGuarded:         `${schema}.facts_delete_fact_guarded_v2`,
            unclassifiedSessionIds:    `${schema}.facts_unregistered_session_ids_v2`,
            bindSessions:              `${schema}.facts_bind_sessions_v2`,
            managedSessionIds:         `${schema}.facts_managed_session_ids_v2`,
            resetClassification:       `${schema}.facts_reset_classification_v2`,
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

/**
 * The Horizon provider has no SQL protection for private session rows, so it keeps no Run-as-me facts: it never
 * reports identity scoping, and it refuses every write that carries a session id the catalog does not classify as
 * managed. A write with a session id is refused until a classifier is set, and when the lookup fails. Initialization
 * refuses a store that already holds such rows; set the classifier before initializing. In identity mode the store
 * records no session provenance it could check, so it keeps no session facts at all: initialization refuses any
 * session row and every write that carries a session id is refused.
 */
export function guardHorizonIdentityFacts<T extends FactStore>(store: T): T {
    const inner = store.storeFact.bind(store);
    let classifier: FactSessionClassifier | null = null;
    const deny = (message: string) => new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
        `${message} The Horizon facts provider keeps no Run-as-me facts.`);
    Object.defineProperty(store, "supportsIdentityScoping", { value: false, configurable: true });
    (store as any).setSessionClassifier = (next: FactSessionClassifier | null) => { classifier = next; };
    // The guard checks writes only, so a store must not start with rows that a write would have refused: any
    // session id the catalog does not confirm as managed, or rows the guard cannot check, stops initialization.
    const innerInit = store.initialize.bind(store);
    (store as any).initialize = async () => {
        await innerInit();
        if (!classifier && !identityFlagOn(process.env)) return;
        const held = (message: string) => deny(`The Horizon fact store holds facts it cannot keep: ${message} ` +
            "Remove them or move them to the PostgreSQL fact store before starting.");
        const list = (store as any).listFactSessionIds;
        if (typeof list !== "function") throw held("the store cannot list the sessions of its facts.");
        const ids: string[] = await list.call(store);
        if (ids.length === 0) return;
        if (identityFlagOn(process.env)) {
            throw held(`${ids.length} session(s) have facts, and in identity mode the store cannot prove which session wrote them.`);
        }
        if (!classifier) throw held(`${ids.length} session(s) cannot be classified because no session classifier is set.`);
        let modes: Map<string, FactSessionMode | FactSessionClass>;
        try {
            modes = await classifier(ids);
        } catch (err: any) {
            throw held(`the sessions could not be classified: ${err?.message ?? err}.`);
        }
        const refused = ids.filter((id) => factSessionModeOf(modes.get(id)) !== "managed");
        if (refused.length > 0) throw held(`${refused.length} session(s) are Run-as-me or unknown sessions.`);
    };
    (store as any).storeFact = async (input: StoreFactInput | StoreFactInput[], options?: FactWriteOptions) => {
        const list = Array.isArray(input) ? input : [input];
        const ids = [...new Set(list.map((f) => f?.sessionId).filter((id): id is string => typeof id === "string" && id.length > 0))];
        if (ids.length > 0) {
            if (identityFlagOn(process.env)) throw deny("The write was refused because in identity mode it keeps no session facts.");
            if (!classifier) throw deny("The write was refused because the writing session cannot be classified.");
            let modes: Map<string, FactSessionMode | FactSessionClass>;
            try {
                modes = await classifier(ids);
            } catch (err: any) {
                throw deny(`The write was refused because the writing session could not be classified: ${err?.message ?? err}.`);
            }
            if (ids.some((id) => factSessionModeOf(modes.get(id)) !== "managed")) {
                throw deny("The write was refused because the writing session is not a managed session.");
            }
        }
        return (inner as any)(input, options);
    };
    return store;
}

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
    } = {},
): Promise<FactStore> {
    if (!(storeUrl.startsWith("postgres://") || storeUrl.startsWith("postgresql://"))) {
        throw new Error(
            "PilotSwarm facts require a PostgreSQL store. " +
            `Received unsupported store URL: ${storeUrl}`,
        );
    }

    if (opts.provider === "horizon") {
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
        const horizonStore = await HorizonDBFactStore.create({
            connectionString: storeUrl,
            schema,
            graphName: schema,
            embedding: opts.embedding,
            embeddingDim: opts.embedding?.dim,
        });
        return guardHorizonIdentityFacts(horizonStore);
    }

    return PgFactStore.create(storeUrl, schema, {
        useManagedIdentity: opts.useManagedIdentity,
        aadUser: opts.aadUser,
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

export class PgFactStore implements FactStore {
    /** readFacts honors {@link AccessContext.excludeShared}. */
    readonly supportsIdentityScoping = true;
    private pool: any;
    private initialized = false;
    private sql: ReturnType<typeof sqlForSchema>;

    private constructor(pool: any, schema: string) {
        this.pool = pool;
        this.sql = sqlForSchema(schema);
    }

    static readonly DEFAULT_POOL_MAX = 3;

    static async create(
        connectionString: string,
        schema?: string,
        opts: { useManagedIdentity?: boolean; aadUser?: string } = {},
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

        // Row security on the fact tables admits only connections that carry
        // the current epoch (migration 0024). The pool sets it before it hands
        // a new connection out; a connection on which it fails is closed.
        (poolConfig as Record<string, unknown>).onConnect = (client: { query(sql: string): Promise<unknown> }) =>
            client.query(`SELECT set_config('pilotswarm.facts_epoch', '${FACTS_EPOCH}', false)`);
        const pool = new pg.Pool(poolConfig);

        pool.on("error", (err: Error) => {
            console.error("[facts] pool idle client error (non-fatal):", err.message);
        });

        return new PgFactStore(pool, schema ?? DEFAULT_SCHEMA);
    }

    async initialize(): Promise<void> {
        if (this.initialized) return;
        // The fence is checked before migrating and again before serving:
        // a role other than the owner (or the publisher, on its routine
        // alone) that can reach the fact tables refuses the start. With
        // Run-as-me on, so does a superuser or BYPASSRLS runtime, and any
        // live backend of another role that could still reach them.
        const drain = identityFlagOn(process.env);
        const { rows: existing } = await this.pool.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [`${this.sql.schema}.facts`]);
        if (drain) await this.assertAccessFence(FACTS_DRAIN_SQL, [this.sql.schema]);
        if (existing[0]?.present) await this.assertAccessFence(FACTS_FENCE_VIOLATIONS_SQL, [this.sql.schema]);
        await runFactsMigrations(this.pool, this.sql.schema);
        await this.assertAccessFence(`SELECT * FROM ${this.sql.schema}.facts_fence_violations_v2()`, []);
        if (drain) await this.assertAccessFence(FACTS_DRAIN_SQL, [this.sql.schema]);
        this.initialized = true;
    }

    private async assertAccessFence(query: string, params: unknown[]): Promise<void> {
        const { rows } = await this.pool.query(query, params);
        if (rows.length === 0) return;
        const list = rows.map((r: any) => {
            const pids = Array.isArray(r.backend_pids) && r.backend_pids.length > 0 ? ` pid ${r.backend_pids.join(",")}` : "";
            return `${r.role_name} (${r.access}${pids})`;
        }).join(", ");
        throw new FactStoreIdentityError(
            "FACTS_ACCESS_FENCE",
            `Other database roles can reach the fact tables: ${list}. Revoke that access and stop those clients, then start again.`,
        );
    }

    async storeFact(input: StoreFactInput, options?: FactWriteOptions): Promise<StoredFactResult>;
    async storeFact(input: StoreFactInput[], options?: FactWriteOptions): Promise<{ stored: number; facts: StoredFactResult[] }>;
    async storeFact(input: StoreFactInput | StoreFactInput[], options?: FactWriteOptions): Promise<StoredFactResult | { stored: number; facts: StoredFactResult[] }> {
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
        await this.bindClassified(facts.map((fact) => fact.sessionId), "write");
        await this.verifyTargets(
            `SELECT DISTINCT session_id FROM ${this.sql.schema}.facts WHERE scope_key = ANY($1::TEXT[]) AND session_id IS NOT NULL`,
            [facts.map((fact) => fact.scopeKey)], facts.map((fact) => fact.sessionId), "write");
        const { rows } = await this.guardedQuery(
            `SELECT ${options?.guardPrivate === true ? this.sql.fn.storeFactGuarded : this.sql.fn.storeFact}($1::jsonb) AS committed`,
            [JSON.stringify(facts)],
        );
        const storedFacts: StoredFactResult[] = facts.map((fact) => ({ key: fact.key, shared: fact.shared, stored: true }));
        const result = {
            // The database's RETURNING count. The SQL refuses the whole call
            // when a conditional upsert skips a row, so it equals the input
            // length on success. bulk_store_facts' committed_count rides this.
            stored: Number(rows?.[0]?.committed ?? 0),
            facts: storedFacts,
        };
        return Array.isArray(input) ? result : result.facts[0];
    }

    private classifier: FactSessionClassifier | null = null;

    setSessionClassifier(classifier: FactSessionClassifier | null): void {
        this.classifier = classifier;
    }

    /**
     * Ask the catalog about every session a write, read or delete names, and bind each to its catalog incarnation
     * before the SQL runs: a managed mark is never reused from memory, and a session id reused by a later session
     * never reaches the earlier session's rows. A failed lookup or a different incarnation refuses the call.
     * Returns the ids the catalog positively knows (managed or private, with an incarnation); without a
     * classifier outside identity mode, every id.
     */
    private async bindClassified(sessionIds: Array<string | null | undefined>, action: "write" | "read" | "delete"): Promise<Set<string>> {
        const ids = [...new Set(sessionIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
        if (ids.length === 0) return new Set();
        if (!this.classifier) {
            if (!identityFlagOn(process.env)) return new Set(ids);
            throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
                `The ${action} was refused because this fact store has no session classifier.`);
        }
        let classes: Map<string, FactSessionMode | FactSessionClass>;
        try {
            classes = await this.classifier(ids);
        } catch (err: any) {
            throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
                `The ${action} was refused because the session could not be classified: ${err?.message ?? err}`);
        }
        const mismatched = await this.bindIdentitySessions(ids.map((sessionId) => ({
            sessionId,
            mode: factSessionModeOf(classes?.get(sessionId)),
            incarnation: factSessionIncarnationOf(classes?.get(sessionId)),
        })));
        if (mismatched.length > 0) {
            throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
                `The ${action} was refused because the session's stored facts belong to an earlier session with the same id.`);
        }
        return new Set(ids.filter((id) => factSessionModeOf(classes?.get(id)) !== "unknown"
            && factSessionIncarnationOf(classes?.get(id)) !== null));
    }

    /**
     * Check sessions against the catalog now and bind each to its current incarnation. Returns the ids that are
     * managed in the catalog for the incarnation their rows were written by, and whether the catalog answered.
     * A stored mark alone never opens a session: no classifier (in identity mode) or a failed lookup verifies none.
     */
    private async verifySessions(sessionIds: Iterable<string>): Promise<{ verified: Set<string>; mismatched: Set<string>; known: Set<string>; answered: boolean }> {
        const ids = [...new Set([...sessionIds].filter((id) => typeof id === "string" && id.length > 0))];
        if (ids.length === 0) return { verified: new Set(), mismatched: new Set(), known: new Set(), answered: true };
        if (!this.classifier) {
            return { verified: identityFlagOn(process.env) ? new Set() : new Set(ids), mismatched: new Set(), known: new Set(), answered: false };
        }
        let classes: Map<string, FactSessionMode | FactSessionClass>;
        try {
            classes = await this.classifier(ids);
        } catch {
            return { verified: new Set(), mismatched: new Set(), known: new Set(), answered: false };
        }
        const mismatched = new Set(await this.bindIdentitySessions(ids.map((sessionId) => ({
            sessionId,
            mode: factSessionModeOf(classes?.get(sessionId)),
            incarnation: factSessionIncarnationOf(classes?.get(sessionId)),
        }))));
        const verified = new Set(ids.filter((id) => factSessionModeOf(classes?.get(id)) === "managed" && !mismatched.has(id)));
        const known = new Set(ids.filter((id) => factSessionModeOf(classes?.get(id)) !== "unknown"));
        return { verified, mismatched, known, answered: true };
    }

    /**
     * Before a change runs, check every other session whose rows it can reach. A session the catalog does not
     * call managed is closed by the bind, so the guarded SQL skips or refuses it; a failed lookup, a missing
     * classifier in identity mode, or a row left by an earlier session with the same id refuses the change.
     */
    private async verifyTargets(text: string, params: unknown[], own: Array<string | null | undefined>, action: "write" | "delete"): Promise<void> {
        if (!this.classifier && !identityFlagOn(process.env)) return;
        const skip = new Set(own.filter((id): id is string => typeof id === "string"));
        const { rows } = await this.pool.query(text, params);
        const ids = rows.map((row: any) => String(row.session_id)).filter((id: string) => !skip.has(id));
        if (ids.length === 0) return;
        const { mismatched, answered } = await this.verifySessions(ids);
        if (!answered || mismatched.size > 0) {
            throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
                `The ${action} was refused because a session it reaches could not be checked against the session catalog.`);
        }
    }

    /**
     * Keep only rows the caller may see: no session, a session the SQL already admitted by name (the reader and
     * its grants, bound before the query), or a session the catalog confirms now. When the catalog closes a
     * session, the query runs again (up to 3 times) so the page is refilled from rows that remain open.
     */
    private async verifiedRows(run: () => Promise<any[]>, admitted: Set<string>): Promise<any[]> {
        let rows: any[] = [];
        for (let round = 0; round < 3; round++) {
            rows = await run();
            const others = new Set(rows.map((row) => row.session_id).filter((id: unknown): id is string =>
                typeof id === "string" && id.length > 0 && !admitted.has(id)));
            if (others.size === 0) return rows;
            const { verified, answered } = await this.verifySessions(others);
            const kept = rows.filter((row) => !row.session_id || admitted.has(row.session_id) || verified.has(row.session_id));
            if (kept.length === rows.length || !answered) return kept;
            rows = kept;
        }
        const others = new Set(rows.map((row) => row.session_id).filter((id: unknown): id is string =>
            typeof id === "string" && id.length > 0 && !admitted.has(id)));
        const { verified } = await this.verifySessions(others);
        return rows.filter((row) => !row.session_id || admitted.has(row.session_id) || verified.has(row.session_id));
    }

    /** The only writer of session classes (migration 0023); returns the ids bound to a different incarnation. */
    async bindIdentitySessions(sessions: FactSessionBinding[]): Promise<string[]> {
        const entries = (sessions ?? [])
            .filter((entry) => typeof entry?.sessionId === "string" && entry.sessionId.length > 0)
            .map((entry) => ({
                id: entry.sessionId,
                state: factSessionModeOf(entry.mode),
                incarnation: factSessionIncarnationOf(entry),
            }));
        if (entries.length === 0) return [];
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.bindSessions}($1::jsonb) AS session_id`,
            [JSON.stringify(entries)],
        );
        return rows.map((row: any) => String(row.session_id));
    }

    async listIdentityManagedSessionIds(after: string | null, limit: number): Promise<string[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.managedSessionIds}($1, $2) AS session_id`,
            [after ?? null, Math.max(1, Math.trunc(limit) || 1)],
        );
        return rows.map((row: any) => String(row.session_id));
    }

    async withdrawIdentityManagedSessions(sessionIds: string[]): Promise<void> {
        await this.bindIdentitySessions((sessionIds ?? []).map((sessionId) => ({ sessionId, mode: "unknown" })));
    }

    async resetIdentityManagedSessions(): Promise<number> {
        const { rows } = await this.pool.query(`SELECT ${this.sql.fn.resetClassification}() AS n`);
        return Number(rows[0]?.n ?? 0);
    }

    /** Map the guarded functions' refusals to identity error codes. */
    private async guardedQuery(text: string, params: unknown[]): Promise<any> {
        try {
            return await this.pool.query(text, params);
        } catch (err: any) {
            if (err?.code === "42501") throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED", "This change targets a Run-as-me session's facts, which are private.");
            throw err;
        }
    }

    async listUnclassifiedFactSessionIds(after: string | null, limit: number): Promise<string[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.unclassifiedSessionIds}($1, $2) AS session_id`,
            [after ?? null, Math.max(1, Math.trunc(limit) || 1)],
        );
        return rows.map((row: any) => String(row.session_id));
    }

    async markIdentityManagedSessions(sessions: Array<{ sessionId: string; incarnation: string }>): Promise<void> {
        await this.bindIdentitySessions((sessions ?? []).map((entry) => ({ ...entry, mode: "managed" })));
    }

    async markIdentityPrivateSessions(sessionIds: string[]): Promise<void> {
        await this.bindIdentitySessions((sessionIds ?? []).map((sessionId) => ({ sessionId, mode: "private" })));
    }

    async readFacts(
        query: ReadFactsQuery,
        access?: AccessContext,
    ): Promise<{ count: number; facts: FactRecord[] }> {
        const unrestricted = access?.unrestricted === true;
        // A reader or grant id names rows only when the catalog positively knows it now; any other id is dropped.
        const named = unrestricted ? null
            : await this.bindClassified([access?.readerSessionId, ...(access?.grantedSessionIds ?? [])], "read");
        const readerSessionId = access?.readerSessionId && (!named || named.has(access.readerSessionId)) ? access.readerSessionId : null;
        const grantedSessionIds = (access?.grantedSessionIds ?? []).filter((id) => !named || named.has(id));
        const scope = query.scope ?? "accessible";
        const keyPattern = normalizeLikePattern(query.keyPattern) ?? null;
        const maxRows = query.limit ?? 50;
        // Distinguish "no scopeKeys filter" (undefined → null) from "read exactly
        // these facts" (an array — even empty → narrows). An empty array must
        // return nothing, never widen the read (governance: scopeKeys only narrows).
        const scopeKeys = query.scopeKeys === undefined ? null : query.scopeKeys;
        const admitted = new Set(unrestricted ? [] : [readerSessionId, ...grantedSessionIds]
            .filter((id): id is string => typeof id === "string" && id.length > 0));

        if (access?.excludeShared === true) {
            const ids = [...new Set([readerSessionId, ...grantedSessionIds].filter((id): id is string => typeof id === "string" && id.length > 0))];
            if (ids.length === 0 || unrestricted) return { count: 0, facts: [] };
            const rows = await this.verifiedRows(async () => (await this.pool.query(
                `SELECT * FROM ${this.sql.schema}.facts_read_session_rows_v2($1::TEXT[], $2, $3, $4::TEXT[], $5, $6::TEXT[], $7, $8, $9)`,
                [
                    ids,
                    scope === "session",
                    readerSessionId,
                    scopeKeys,
                    keyPattern,
                    query.tags && query.tags.length > 0 ? query.tags : null,
                    query.sessionId || null,
                    query.agentId || null,
                    Math.max(0, Math.trunc(Number(maxRows) || 0)),
                ],
            )).rows, admitted);
            return { count: rows.length, facts: rows.map(mapFactRow) };
        }

        const rows = await this.verifiedRows(async () => (await this.pool.query(
            `SELECT * FROM ${this.sql.fn.readFacts}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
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
            ],
        )).rows, admitted);

        return {
            count: rows.length,
            facts: rows.map(mapFactRow),
        };
    }

    async deleteFact(input: DeleteFactInput & { pattern: true }, options?: FactWriteOptions): Promise<DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput & { pattern?: false | undefined }, options?: FactWriteOptions): Promise<DeletedFactResult>;
    async deleteFact(input: DeleteFactInput, options?: FactWriteOptions): Promise<DeletedFactResult | DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput, options?: FactWriteOptions): Promise<DeletedFactResult | DeletedFactsResult> {
        const guarded = options?.guardPrivate === true;
        const fn = guarded ? this.sql.fn.deleteFactGuarded : this.sql.fn.deleteFact;
        if (input.unrestricted !== true) await this.bindClassified([input.sessionId], "delete");
        if (input.pattern === true) {
            const keyPattern = normalizeLikePattern(input.key);
            if (!keyPattern) throw new Error("deleteFact pattern mode requires key");
            const scope = input.scope ?? (input.shared === true ? "shared" : "session");
            // A session-scoped delete by a named session touches only that session's rows, bound above.
            if (scope !== "session" || !input.sessionId || input.unrestricted === true) {
                await this.verifyTargets(
                    `SELECT DISTINCT session_id FROM ${this.sql.schema}.facts WHERE key LIKE $1 AND session_id IS NOT NULL AND deleted_at IS NULL`,
                    [keyPattern], [input.sessionId], "delete");
            }
            const { rows } = await this.guardedQuery(
                `SELECT ${fn}($1, $2, $3, $4, $5) AS deleted_count`,
                [keyPattern, true, scope, input.sessionId ?? null, input.unrestricted === true],
            );
            return { keyPattern, scope, deleted: Number(rows[0]?.deleted_count) || 0 };
        }
        const shared = input.shared === true;
        const scopeKey = computeScopeKey(input.key, shared, input.sessionId);
        await this.verifyTargets(
            `SELECT DISTINCT session_id FROM ${this.sql.schema}.facts WHERE scope_key = $1 AND session_id IS NOT NULL`,
            [scopeKey], [input.sessionId], "delete");
        const { rows } = await this.guardedQuery(
            `SELECT ${fn}($1, $2, $3, $4, $5) AS deleted_count`,
            [scopeKey, false, null, input.sessionId ?? null, false],
        );
        return {
            key: input.key,
            shared,
            deleted: Number(rows[0]?.deleted_count) > 0,
        };
    }

    /**
     * The sessions whose rows belong to their current catalog incarnation, so their owner may see their stats or
     * clear them. An id reused by a later session (bound to another incarnation) is left out; so is an id the
     * catalog does not know, unless `unknown` admits it. A failed lookup, or no classifier in identity mode, refuses.
     */
    private async currentIncarnations(sessionIds: string[], action: string, unknown: boolean): Promise<Set<string>> {
        const ids = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.length > 0))];
        if (ids.length === 0 || (!this.classifier && !identityFlagOn(process.env))) return new Set(ids);
        const { mismatched, answered, known } = await this.verifySessions(ids);
        if (!answered) {
            throw new FactStoreIdentityError("IDENTITY_SESSION_DENIED",
                `The ${action} was refused because the session could not be checked against the session catalog.`);
        }
        return new Set(ids.filter((id) => !mismatched.has(id) && (unknown || known.has(id))));
    }

    async deleteSessionFactsForSession(sessionId: string): Promise<number> {
        if (!(await this.currentIncarnations([sessionId], "fact cleanup", true)).has(sessionId)) return 0;
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.deleteSessionFacts}($1) AS deleted_count`,
            [sessionId],
        );
        return Number(rows[0]?.deleted_count) || 0;
    }

    async getSessionFactsStats(sessionId: string): Promise<FactsStatsRow[]> {
        if (!(await this.currentIncarnations([sessionId], "facts statistics read", false)).has(sessionId)) return [];
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSessionFactsStats}($1)`,
            [sessionId],
        );
        return rows.map(rowToFactsStatsRow);
    }

    async getFactsStatsForSessions(sessionIds: string[]): Promise<FactsStatsRow[]> {
        if (!sessionIds || sessionIds.length === 0) return [];
        const current = [...await this.currentIncarnations(sessionIds, "facts statistics read", false)];
        if (current.length === 0) return [];
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getFactsStatsForSessions}($1)`,
            [current],
        );
        return rows.map(rowToFactsStatsRow);
    }

    async getSharedFactsStats(): Promise<FactsStatsRow[]> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.getSharedFactsStats}()`,
        );
        return rows.map(rowToFactsStatsRow);
    }

    async getSharedFactsVisibility(): Promise<SharedFactsVisibility> {
        const { rows } = await this.pool.query(`SELECT * FROM ${this.sql.fn.sharedFactsVisibility}()`);
        const r = rows[0] ?? {};
        return {
            visible: Number(r.visible ?? 0),
            private: Number(r.private ?? 0),
            unclassified: Number(r.unclassified ?? 0),
            unclassifiedSessions: Number(r.unclassified_sessions ?? 0),
        };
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
        const rows = await this.verifiedRows(async () => (await this.pool.query(
            `SELECT * FROM ${this.sql.fn.readUncrawledFacts}($1, $2)`,
            [keyPrefix, limit],
        )).rows, new Set());
        return {
            count: rows.length,
            facts: rows.map(mapFactRow),
        };
    }

    async setFactsCrawled(
        input: SetFactsCrawledInput,
    ): Promise<{ affected: number; skipped: number }> {
        const norm = normalizeSetFactsCrawled(input);
        const sql = norm.mode === "prefix"
            ? `SELECT * FROM ${this.sql.fn.setCrawledByPrefix}($1, $2)`
            : `SELECT * FROM ${this.sql.fn.setCrawledByKeys}($1::jsonb, $2)`;
        const arg = norm.mode === "prefix" ? norm.prefix : JSON.stringify(norm.keys);
        const { rows } = await this.pool.query(sql, [arg, norm.crawled]);
        return {
            affected: Number(rows[0]?.affected) || 0,
            skipped: Number(rows[0]?.skipped) || 0,
        };
    }

    async purgeExpiredFacts(ttlSeconds: number, limit = 1000): Promise<number> {
        const { rows } = await this.pool.query(
            `SELECT ${this.sql.fn.purgeExpiredFacts}($1, $2) AS purged`,
            [Math.max(0, Math.floor(ttlSeconds)), Math.max(1, Math.floor(limit))],
        );
        return Number(rows[0]?.purged) || 0;
    }

    async getFactsTombstoneStats(ttlSeconds = 21_600): Promise<FactsTombstoneStats> {
        const { rows } = await this.pool.query(
            `SELECT * FROM ${this.sql.fn.factsTombstoneStats}($1)`,
            [Math.max(0, Math.floor(ttlSeconds))],
        );
        return mapTombstoneStatsRow(rows[0] ?? {});
    }

    async forcePurgeFacts(input: ForcePurgeFactsInput): Promise<number> {
        const cutoff = input.cutoff instanceof Date ? input.cutoff : new Date(input.cutoff);
        const { rows } = await this.guardedQuery(
            `SELECT ${this.sql.fn.forcePurgeFacts}($1, $2, $3, $4) AS purged`,
            [
                cutoff,
                input.onlyUnreconciled === true,
                input.keyPrefix ?? null,
                Math.max(1, Math.floor(input.limit ?? 1000)),
            ],
        );
        return Number(rows[0]?.purged) || 0;
    }

    async close(): Promise<void> {
        try {
            await this.pool.end();
        } catch {}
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
