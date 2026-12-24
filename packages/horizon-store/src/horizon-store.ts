// pilotswarm-horizon-store — HorizonDB-backed EnhancedFactStore provider.
//
// DROP-IN: implements the full FactStore API with identical semantics, so it
// can replace PgFactStore anywhere a FactStore is expected. It ADDS:
//   - searchFacts (lexical BM25 / semantic / hybrid — facts store only)
//   - similarFacts (semantic kNN of a known fact; inaccessible anchor ≡ unknown)
//   - crawl tracking (readUncrawledFacts / setFactsCrawled — PRIVILEGED)
//   - the embedder lifecycle (configure/start/stop/status; restart-on-configure)
//
// The open knowledge graph is a SEPARATE provider — HorizonDBGraphStore in
// graph-store.ts (07 D2). This class implements EnhancedFactStore only.
//
// Layering (03-design §1): ALL relational + vector data access goes through
// stored procedures created by the numbered migrations — no inline SQL here
// (the 04 §6 M1 grep guard enforces it). Graph access goes through
// graph-queries.ts. df.* calls are durable-orchestration control, not data
// access.

import type {
    AccessContext, SetFactsCrawledInput, DeletedFactResult, DeletedFactsResult, DeleteFactInput, EmbedderConfigCheck, EmbedderLoopStatus, EmbedderStatus,
    EmbeddingEndpointConfig, EnhancedFactStore, FactRecord, FactsStatsRow, FactsTombstoneStats, ForcePurgeFactsInput,
    HttpEmbeddingEndpointConfig, ManagedEmbeddingEndpointConfig,
    ReadFactsQuery, ScoredFact, SearchOpts, SearchResult, SimilarOpts,
    StoreFactInput, StoredFactResult,
} from "./types.js";
import { isManagedEmbeddingConfig } from "./types.js";
import { createHash } from "node:crypto";
import type { HorizonFactsConfig } from "./config.js";
import { resolveConfig, buildPoolConfig } from "./config.js";
import { EmbeddingClient, isEmbeddingInputRejection, toVectorLiteral } from "./embedding-client.js";
import { loadMigrations, runMigrations, HORIZON_FACTS_LOCK_SEED, hashSchemaName, isGraphOwnedMigration } from "./horizon-migrator.js";
import { assertFactExtensions, assertDurableHttpUsable } from "./preconditions.js";
import { ident } from "./sql-util.js";
import { withDbRetry } from "./db-retry.js";
import { buildLexicalQuery, namespacePrefix, fuseWeighted, type Candidate } from "./query-builder.js";

const DURABLE_NODE_COLLISION_MAX_ATTEMPTS = 8;

/** @internal — pg_durable uses a global 8-hex node PK, so random collisions are retryable. */
export async function startDurableWorkflow(
    exec: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
    sql: string,
    params: unknown[],
): Promise<string> {
    for (let attempt = 1; attempt <= DURABLE_NODE_COLLISION_MAX_ATTEMPTS; attempt += 1) {
        try {
            const { rows } = await exec.query(sql, params);
            return String(rows[0]?.iid ?? "");
        } catch (error: any) {
            const nodeCollision = error?.code === "23505"
                && (error?.constraint === "nodes_pkey" || /nodes_pkey/.test(String(error?.message ?? "")));
            if (!nodeCollision || attempt === DURABLE_NODE_COLLISION_MAX_ATTEMPTS) throw error;
        }
    }
    throw new Error("unreachable durable workflow start state");
}

function computeScopeKey(key: string, shared: boolean, sessionId?: string | null): string {
    if (shared) return `shared:${key}`;
    if (!sessionId) throw new Error("Session-scoped facts require a sessionId.");
    return `session:${sessionId}:${key}`;
}

/**
 * Validate + normalize {@link SetFactsCrawledInput} into a single proc call.
 * Mirrors the SQL guards in `facts_set_crawled_by_keys`. Duplicated from the SDK
 * base store on purpose: this package keeps a type-only dependency on the SDK
 * (no runtime import), so the two providers stay drop-in identical.
 */
function normalizeSetFactsCrawled(input: SetFactsCrawledInput):
    | { mode: "prefix"; prefix: string; crawled: boolean }
    | { mode: "keys"; keys: { scopeKey: string; etag?: number }[]; crawled: boolean } {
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

/** df-allow-list normalization: the Azure AI Foundry unified host is blocked
 * for df.http; the classic AOAI host points at the same deployment. */
export function toAllowlistedAzureHost(url: string): { url: string; rewritten: boolean } {
    try {
        const u = new URL(url);
        if (u.hostname.endsWith(".services.ai.azure.com")) {
            const sub = u.hostname.slice(0, -".services.ai.azure.com".length);
            u.hostname = `${sub}.openai.azure.com`;
            return { url: u.toString(), rewritten: true };
        }
    } catch { /* not a parseable URL — leave as-is */ }
    return { url, rewritten: false };
}

// `provider` selects the workflow body ('http' or 'managed'); `alias` and `tpm`
// are the managed model alias and token budget. Each mode writes '' for the
// other mode's vars, so switching modes never leaves a stale key behind.
const EMBED_VAR_SUFFIXES = [
    "provider", "url", "model", "dim", "key", "keyhdr", "bearer", "inputfield", "timeout", "alias", "tpm", "interval", "batch",
] as const;
type EmbedVarSuffix = (typeof EMBED_VAR_SUFFIXES)[number];
type EmbedVars = Record<EmbedVarSuffix, string>;
type EndpointVars = Omit<EmbedVars, "interval" | "batch">;

const DEFAULT_EMBED_INTERVAL_SECONDS = 5;
const DEFAULT_EMBED_BATCH = 128;
/** Tokens per minute the managed loops may spend unless configured otherwise. */
const DEFAULT_MANAGED_TPM_BUDGET = 60_000;
/** A search waits at most this long for the query embedding before serving lexical hits. */
const QUERY_EMBED_TIMEOUT_MS = 10_000;
/** After a failed query embedding, searches skip the endpoint for this long. */
const QUERY_EMBED_COOLDOWN_MS = 30_000;
/** facts_search_semantic_text raises this when the managed query embed fails. */
const MANAGED_QUERY_EMBED_FAILED = "HZE01";
/** facts_search_semantic_text raises this when the model rejects the query text. */
const MANAGED_QUERY_INPUT_REJECTED = "HZE02";
/** The managed tpm budget is passed to SQL as an int. */
const MAX_MANAGED_TPM_BUDGET = 2_147_483_647;
/** Pool size when none is configured (matches config.ts). */
const DEFAULT_POOL_MAX = 16;
/** query_canceled: the statement timeout fired, which plpgsql handlers cannot catch. */
const QUERY_CANCELED = "57014";

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function positiveInt(name: string, value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer, got ${value}`);
    }
    return value;
}

/** A stored managed tpm budget, or the default when it is unset or out of range. */
function storedTpmBudget(value: unknown): number {
    const tpm = Number(value);
    return Number.isInteger(tpm) && tpm >= 1 && tpm <= MAX_MANAGED_TPM_BUDGET ? tpm : DEFAULT_MANAGED_TPM_BUDGET;
}

/** A batch size of at least 1; absent or non-numeric means the default. */
function batchSize(value: unknown): number {
    if (value === undefined || value === null || value === "") return DEFAULT_EMBED_BATCH;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : DEFAULT_EMBED_BATCH;
}

export class HorizonDBFactStore implements EnhancedFactStore {
    private pool: any;
    private initialized = false;
    /** Snapshot of the configured endpoint (mirrors the durable vars). */
    private embedConfig?: EmbeddingEndpointConfig;
    private queryEmbedder?: EmbeddingClient;
    /** Time of the last failed query embedding (ms since epoch), for the cooldown. */
    private queryEmbedFailedAt?: number;
    /** Bumped by each reconfiguration, so a query embed still running under the old config cannot start the cooldown. */
    private embedConfigGeneration = 0;
    /** Managed searches currently holding a connection for the query embed. */
    private managedQueryEmbedsInFlight = 0;

    /** Capability descriptor (enhancedfactstore 07 §1.4) — HorizonDB always
     * backs multi-signal search (lexical works with no endpoint). `embedder`
     * reflects whether an embedding endpoint was provisioned at construction:
     * the durable in-DB embed loop only runs (and semantic/hybrid return
     * semantic hits) when one is configured. A store created without
     * `embedding` reports `embedder:false` so the runtime can gate the embedder
     * lifecycle on real configuration rather than a hardcoded `true`. */
    readonly capabilities: { search: boolean; embedder: boolean; managedEmbedder: boolean };

    private constructor(
        pool: any,
        private readonly cfg: Required<Pick<HorizonFactsConfig, "schema" | "graphName" | "embeddingDim">> & HorizonFactsConfig,
    ) {
        this.pool = pool;
        this.capabilities = { search: true, embedder: !!cfg.embedding, managedEmbedder: true };
    }

    static async create(config: Partial<HorizonFactsConfig> = {}): Promise<HorizonDBFactStore> {
        const cfg = resolveConfig(config);
        // Managed-identity / AAD token auth is not yet implemented in this
        // provider — it would require minting AAD tokens via @azure/identity in
        // a pg `password` callback, and the provider deliberately keeps its
        // runtime dependency surface to `pg` only (07 P2). Fail FAST and loud
        // rather than silently building a pool that ignores the request and
        // authenticates with whatever (if anything) the URL carries.
        if (cfg.useManagedIdentity) {
            throw new Error(
                "HorizonDBFactStore does not support managed-identity (AAD token) auth yet. " +
                "Provide a connection string with embedded credentials, or use the default " +
                "PgFactStore for managed-identity deployments. (enhancedfactstore 07 P5)",
            );
        }
        const { default: pg } = await import("pg");
        const pool = new pg.Pool(buildPoolConfig(cfg.connectionString, cfg.poolMax!));
        pool.on("error", (err: Error) => console.error("[horizon-facts] pool error (non-fatal):", err.message));
        return new HorizonDBFactStore(pool, cfg as any);
    }

    private get schema() { return this.cfg.schema!; }
    private get s() { return ident(this.schema); }

    // ─── lifecycle ────────────────────────────────────────────────────────────

    /**
     * Fail-fast (01 §5.5): verify every required extension is available —
     * itemized error otherwise — then apply the numbered migrations, then
     * verify df.http usability. When the config carries an embedding endpoint,
     * configure the embedder from it.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        await assertFactExtensions(this.pool);
        await runMigrations(
            this.pool,
            this.schema,
            // Facts provider runs the facts migrations only — the graph-owned
            // migrations (AGE bootstrap + namespace registry) belong to
            // HorizonDBGraphStore (07 D2). graphName/registrySchema are still passed
            // for token validation; the filtered set excludes graph-owned files.
            loadMigrations({
                schema: this.schema,
                graphName: this.cfg.graphName!,
                registrySchema: this.cfg.registrySchema!,
                embeddingDim: this.cfg.embeddingDim,
            }).filter((m) => !isGraphOwnedMigration(m.version)),
            HORIZON_FACTS_LOCK_SEED,
        );
        await assertDurableHttpUsable(this.pool);
        this.initialized = true;
        if (this.cfg.embedding) {
            // Converge on one pair of loops running this configuration. The
            // reconcile is advisory-locked and keyed on a fingerprint of the
            // workflow version and the config, so instances that boot with
            // the same config leave a running pair alone, while an upgrade or
            // a changed endpoint restarts both loops.
            //
            // NON-FATAL (07 P5): the durable embedder is a best-effort enhancement.
            // If the reconcile fails (endpoint unreachable, df.http hiccup,
            // transient lock contention), the store must still come up so the
            // worker boots — semantic/hybrid search simply degrades to lexical
            // until a later boot or an explicit configureEmbedder() succeeds.
            // `initialized` is already true above, so migrations are never re-run.
            try {
                await this.reconcileEmbedder(this.cfg.embedding);
            } catch (err: any) {
                console.error(
                    "[horizon-facts] embedder auto-start failed (non-fatal; search degrades to lexical): " +
                    (err?.message || String(err)),
                );
            }
        }
    }

    async close(): Promise<void> {
        await this.pool.end();
    }

    // ─── base FactStore (drop-in; all access via procs) ──────────────────────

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
                tags: input.tags ?? [],
            };
        });
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_store", () => this.pool.query(
            `SELECT ${this.s}.facts_store($1::jsonb) AS committed`,
            [JSON.stringify(facts)],
        ));
        const storedFacts: StoredFactResult[] = facts.map((fact) => ({ key: fact.key, shared: fact.shared, stored: true }));
        // The database's RETURNING count (facts_store RETURNS INT), not the
        // input length — same contract as PgFactStore.storeFact. Equal today
        // by construction; diverges loudly if the SQL ever drops rows.
        const result = { stored: Number(rows?.[0]?.committed ?? 0), facts: storedFacts };
        return Array.isArray(input) ? result : result.facts[0];
    }

    async readFacts(query: ReadFactsQuery, access?: AccessContext): Promise<{ count: number; facts: FactRecord[] }> {
        const keyPattern = query.keyPattern
            ? (query.keyPattern.includes("%") ? query.keyPattern : query.keyPattern.replaceAll("*", "%"))
            : null;
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_read", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_read($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
                access?.readerSessionId ?? query.sessionId ?? null,
                access?.grantedSessionIds ?? [],
                access?.unrestricted === true,
                query.scope ?? "accessible",
                keyPattern,
                query.scopeKeys ?? null,
                query.tags?.length ? query.tags : null,
                query.agentId ?? null,
                Math.min(query.limit ?? 50, 1000),
            ],
        ));
        return { count: rows.length, facts: rows.map(mapFactRow) };
    }

    async deleteFact(input: DeleteFactInput & { pattern: true }): Promise<DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput & { pattern?: false | undefined }): Promise<DeletedFactResult>;
    async deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult>;
    async deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult> {
        if (input.pattern === true) {
            const keyPattern = input.key?.includes("%") ? input.key : input.key?.replaceAll("*", "%");
            if (!keyPattern) throw new Error("deleteFact pattern mode requires key");
            const scope = input.scope ?? (input.shared === true ? "shared" : "session");
            const { rows } = await withDbRetry<{ rows: any[] }>("facts_delete", () => this.pool.query(
                `SELECT ${this.s}.facts_delete($1, $2, $3, $4, $5) AS deleted`,
                [keyPattern, true, scope, input.sessionId ?? null, input.unrestricted === true],
            ));
            return { keyPattern, scope, deleted: Number(rows[0]?.deleted ?? 0) };
        }
        const shared = input.shared === true;
        const scopeKey = computeScopeKey(input.key, shared, input.sessionId);
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_delete", () => this.pool.query(
            `SELECT ${this.s}.facts_delete($1, $2, $3, $4, $5) AS deleted`, [scopeKey, false, null, null, false]));
        return { key: input.key, shared, deleted: Number(rows[0]?.deleted ?? 0) > 0 };
    }

    async deleteSessionFactsForSession(sessionId: string): Promise<number> {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_delete_session", () => this.pool.query(
            `SELECT ${this.s}.facts_delete_session($1) AS n`, [sessionId]));
        return Number(rows[0]?.n ?? 0);
    }

    private async stats(mode: "session" | "sessions" | "shared", sessionIds: string[]): Promise<FactsStatsRow[]> {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_stats", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_stats($1, $2)`, [mode, sessionIds]));
        return rows.map((r: any) => ({
            namespace: r.namespace,
            factCount: Number(r.fact_count),
            totalValueBytes: Number(r.total_value_bytes),
            oldestCreatedAt: r.oldest_created_at,
            newestUpdatedAt: r.newest_updated_at,
        }));
    }

    getSessionFactsStats(sessionId: string): Promise<FactsStatsRow[]> {
        return this.stats("session", [sessionId]);
    }
    getFactsStatsForSessions(sessionIds: string[]): Promise<FactsStatsRow[]> {
        return this.stats("sessions", sessionIds);
    }
    getSharedFactsStats(): Promise<FactsStatsRow[]> {
        return this.stats("shared", []);
    }

    // ─── enhanced retrieval (02 §3) ───────────────────────────────────────────

    async searchFacts(query: string, opts: SearchOpts = {}, access: AccessContext = {}): Promise<SearchResult> {
        const mode = opts.mode ?? "hybrid";
        if (mode !== "lexical" && mode !== "semantic" && mode !== "hybrid") {
            throw new Error(`searchFacts: unknown mode ${JSON.stringify(mode)} (no "graph" mode — use the graph API)`);
        }
        const limit = opts.limit ?? 20;
        const pool = opts.candidatePool ?? 50;

        const normalized = buildLexicalQuery(query);
        if (!normalized) return { count: 0, mode, facts: [] };   // defined empty (04 L4)

        const byKey = new Map<string, Candidate>();
        const records = new Map<string, FactRecord>();
        const upsert = (sk: string, sig: Partial<Candidate>, rec: FactRecord) => {
            const c = byKey.get(sk) ?? { scopeKey: sk };
            Object.assign(c, sig);
            byKey.set(sk, c);
            records.set(sk, rec);
        };

        // A zero weight disables its signal entirely (04 H2/H3: weight
        // overrides emulate the single mode — membership included, not just
        // ranking), and saves the fetch.
        const w = { lexical: opts.weights?.lexical ?? 1, semantic: opts.weights?.semantic ?? 1 };
        const doLexical = mode === "lexical" || (mode === "hybrid" && w.lexical !== 0);
        let doSemantic = mode === "semantic" || (mode === "hybrid" && w.semantic !== 0);

        // Hybrid-degrade (enhancedfactstore 07 P5 / HIGH#5): when no embedding
        // endpoint is configured, the semantic signal cannot run. For HYBRID
        // (the default mode) degrade gracefully to lexical-only instead of
        // throwing — a deployment with search but no embedder must still serve
        // facts_search. For an EXPLICIT `semantic` request we preserve the
        // clear error (the caller asked for something the store can't provide).
        if (doSemantic && !(await this.hasEmbedder())) {
            if (mode === "semantic") {
                throw new Error(
                    "semantic search requires a configured embedding endpoint — " +
                    "configure horizonEmbed / call configureEmbedder(endpoint) first, or use mode 'lexical'/'hybrid'.",
                );
            }
            doSemantic = false; // hybrid → lexical-only
        }

        // An embedder is configured but the query cannot be embedded (endpoint
        // down, throttled, timed out, managed alias missing). Serve lexical
        // hits and flag the result rather than failing the search; only the
        // embed step is caught, so a retrieval error still throws.
        let semanticHits: { fact: any; score: number }[] | null = null;
        let degraded: SearchResult["degraded"];
        if (doSemantic) {
            semanticHits = await this.semanticSignal(query, opts, access, pool);
            if (!semanticHits) {
                degraded = { reason: "embedding_failed", effectiveMode: "lexical" };
                doSemantic = false;
            }
        }

        if (doLexical || degraded) {
            for (const r of await this.lexicalCandidates(normalized, opts, access, pool)) {
                upsert(r.fact.scope_key, { lexical: r.score }, mapFactRow(r.fact));
            }
        }
        if (doSemantic && semanticHits) {
            for (const r of semanticHits) {
                upsert(r.fact.scope_key, { semantic: r.score }, mapFactRow(r.fact));
            }
        }

        const weights = degraded ? { ...opts.weights, lexical: 1, semantic: 0 } : opts.weights;
        const fused = fuseWeighted([...byKey.values()], weights).slice(0, limit);
        const facts: ScoredFact[] = fused.map((f) => ({
            ...(records.get(f.scopeKey) as FactRecord),
            score: f.score,
            signals: f.signals,
        }));
        return degraded ? { count: facts.length, mode, facts, degraded } : { count: facts.length, mode, facts };
    }

    private aclParams(access: AccessContext, scope: ReadFactsQuery["scope"]): [string | null, string[], boolean, string] {
        return [
            access.readerSessionId ?? null,
            access.grantedSessionIds ?? [],
            access.unrestricted === true,
            scope ?? "accessible",
        ];
    }

    private async lexicalCandidates(query: string, opts: SearchOpts, access: AccessContext, poolN: number) {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_search_lexical", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_search_lexical($1, $2, $3, $4, $5, $6, $7, $8)`,
            [query, ...this.aclParams(access, opts.scope),
             namespacePrefix(opts.namespace), opts.tags?.length ? opts.tags : null, poolN],
        ));
        return rows.map((r: any) => ({ fact: r, score: Number(r.rank) }));
    }

    /**
     * Semantic candidates for a query, or null when the query cannot be
     * embedded (or an embed failed within the cooldown). Resolving the
     * endpoint config is a database read and is not caught, nor is retrieval:
     * only the provider call degrades the search.
     */
    private async semanticSignal(
        query: string,
        opts: SearchOpts,
        access: AccessContext,
        poolN: number,
    ): Promise<{ fact: any; score: number }[] | null> {
        if (this.inQueryEmbedCooldown()) return null;
        // A configureEmbedder that lands while the config is resolved would
        // pair the old config with the new generation, and embedQuery would
        // cache the old endpoint's client for the new config. Resolve again
        // until the generation is unchanged across the read.
        let generation: number;
        let cfg: EmbeddingEndpointConfig | undefined;
        do {
            generation = this.embedConfigGeneration;
            cfg = await this.resolveEmbedConfig();
        } while (generation !== this.embedConfigGeneration);
        if (!cfg) {
            throw new Error("semantic search requires a configured embedding endpoint — call configureEmbedder(endpoint) first.");
        }
        if (isManagedEmbeddingConfig(cfg)) return this.managedSemanticCandidates(query, cfg, generation, opts, access, poolN);
        const queryVector = await this.embedQuery(query, cfg, generation);
        return queryVector ? this.semanticCandidates(queryVector, opts, access, poolN) : null;
    }

    private inQueryEmbedCooldown(): boolean {
        return this.queryEmbedFailedAt !== undefined && Date.now() - this.queryEmbedFailedAt < QUERY_EMBED_COOLDOWN_MS;
    }

    /**
     * A success clears only an expired cooldown: a query that was already in
     * flight when another query failed must not cancel that failure's pause.
     */
    private noteQueryEmbedSuccess(): void {
        if (!this.inQueryEmbedCooldown()) this.queryEmbedFailedAt = undefined;
    }

    private noteQueryEmbedFailure(err: any, generation: number): void {
        const message = err?.message || String(err);
        // A rejected input says nothing about the endpoint, and a failure
        // under a config that has since been replaced says nothing about the
        // new one, so only this query falls back to lexical; other failures
        // start the cooldown.
        if (isEmbeddingInputRejection(err) || String(err?.code ?? "") === MANAGED_QUERY_INPUT_REJECTED) {
            console.warn(`[horizon-facts] query embedding rejected; serving lexical results for this query: ${message}`);
            return;
        }
        if (generation !== this.embedConfigGeneration) {
            console.warn(`[horizon-facts] query embedding under the replaced embedder config failed; serving lexical results for this query: ${message}`);
            return;
        }
        this.queryEmbedFailedAt = Date.now();
        console.warn(
            "[horizon-facts] query embedding failed; serving lexical results for "
            + `${QUERY_EMBED_COOLDOWN_MS / 1000}s: ${message}`,
        );
    }

    /** Embed a search query over HTTP, or return null when the endpoint fails. */
    private async embedQuery(
        query: string,
        cfg: HttpEmbeddingEndpointConfig,
        generation: number,
    ): Promise<{ vec: string; model: string } | null> {
        this.queryEmbedder ??= new EmbeddingClient({
            ...cfg,
            timeoutMs: Math.min(cfg.timeoutMs ?? QUERY_EMBED_TIMEOUT_MS, QUERY_EMBED_TIMEOUT_MS),
        });
        const client = this.queryEmbedder;
        try {
            const vec = await client.embed(query);
            if (!Array.isArray(vec) || vec.length !== client.dim || !vec.every((x) => Number.isFinite(x))) {
                throw new Error(`query embedding is not a ${client.dim}-dimension vector`);
            }
            this.noteQueryEmbedSuccess();
            return { vec: toVectorLiteral(vec), model: cfg.model };
        } catch (err: any) {
            this.noteQueryEmbedFailure(err, generation);
            return null;
        }
    }

    private async semanticCandidates(
        queryVector: { vec: string; model: string },
        opts: SearchOpts,
        access: AccessContext,
        poolN: number,
    ) {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_search_semantic", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_search_semantic($1::vector, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [queryVector.vec, queryVector.model, ...this.aclParams(access, opts.scope),
             namespacePrefix(opts.namespace), opts.tags?.length ? opts.tags : null,
             opts.minSemanticScore ?? 0, poolN],
        ));
        return rows.map((r: any) => ({ fact: r, score: Number(r.sim) }));
    }

    /**
     * Managed mode: the database embeds the query with the model alias and
     * runs the vector search in one statement, bounded by the same timeout as
     * an HTTP query embed. HZE01 (the embed failed), HZE02 (the model rejected
     * the query text) and 57014 return null so the search serves lexical
     * hits; any other error throws. 57014 means the statement timeout fired,
     * which plpgsql cannot catch, so it cannot tell a slow embed from a slow
     * retrieval: both start the cooldown, as a slow HTTP query embed does.
     *
     * The embed holds a pool connection for up to the timeout. So that slow
     * embeds cannot take the whole pool from lexical searches and writes, at
     * most half the pool is used for them; a search over that limit serves
     * lexical hits without starting the cooldown. A failure starts the
     * cooldown before its connection is released, and a search that waited
     * for a connection checks the cooldown again before embedding.
     */
    private async managedSemanticCandidates(
        query: string,
        cfg: ManagedEmbeddingEndpointConfig,
        generation: number,
        opts: SearchOpts,
        access: AccessContext,
        poolN: number,
    ): Promise<{ fact: any; score: number }[] | null> {
        const limit = Math.max(1, Math.floor((this.cfg.poolMax ?? DEFAULT_POOL_MAX) / 2));
        if (this.managedQueryEmbedsInFlight >= limit) return null;
        this.managedQueryEmbedsInFlight++;
        try {
            return await withDbRetry<{ fact: any; score: number }[] | null>("facts_search_semantic_text", async () => {
                const client = await this.pool.connect();
                try {
                    if (this.inQueryEmbedCooldown()) return null;
                    await client.query("BEGIN");
                    await client.query(`SET LOCAL statement_timeout = ${QUERY_EMBED_TIMEOUT_MS}`);
                    let rows: any[];
                    try {
                        ({ rows } = await client.query(
                            `SELECT * FROM ${this.s}.facts_search_semantic_text($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                            [query, cfg.alias, cfg.dim, cfg.model, ...this.aclParams(access, opts.scope),
                             namespacePrefix(opts.namespace), opts.tags?.length ? opts.tags : null,
                             opts.minSemanticScore ?? 0, poolN],
                        ));
                    } catch (err: any) {
                        const code = String(err?.code ?? "");
                        if (code === MANAGED_QUERY_EMBED_FAILED || code === MANAGED_QUERY_INPUT_REJECTED || code === QUERY_CANCELED) {
                            this.noteQueryEmbedFailure(err, generation);
                            await client.query("ROLLBACK").catch(() => {});
                            return null;
                        }
                        throw err;
                    }
                    await client.query("COMMIT");
                    this.noteQueryEmbedSuccess();
                    return rows.map((r: any) => ({ fact: r, score: Number(r.sim) }));
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => {});
                    throw err;
                } finally {
                    client.release();
                }
            });
        } finally {
            this.managedQueryEmbedsInFlight--;
        }
    }

    async similarFacts(scopeKey: string, opts: SimilarOpts = {}, access: AccessContext = {}): Promise<SearchResult> {
        // The anchor is ACL-checked INSIDE the proc: an existing-but-inaccessible
        // anchor returns empty, byte-identical to an unknown key (01 §4.3).
        const model = this.embedConfig?.model ?? null;
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_similar", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_similar($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [scopeKey, model, ...this.aclParams(access, "accessible"),
             namespacePrefix(opts.namespace), opts.minScore ?? 0, Math.max(1, Math.min(opts.k ?? 8, 100))],
        ));
        const facts: ScoredFact[] = rows.map((r: any) => ({
            ...mapFactRow(r), score: Number(r.sim), signals: { semantic: Number(r.sim) },
        }));
        return { count: facts.length, mode: "semantic", facts };
    }

    // ─── crawl tracking (02 §3a — PRIVILEGED harvester surface) ──────────────

    async readUncrawledFacts(opts: { keyPrefix?: string; namespace?: string; limit?: number; embeddedOnly?: boolean } = {}):
        Promise<{ count: number; facts: FactRecord[] }> {
        // Literal key prefix (the proc escapes %/_/\). `namespace` is a deprecated
        // alias for `keyPrefix`; an empty prefix means "all scopes". Do NOT route
        // through namespacePrefix() — that appends a LIKE wildcard for the search
        // procs and would be matched literally (then escaped) by this proc.
        const raw = opts.keyPrefix ?? opts.namespace ?? null;
        const keyPrefix = typeof raw === "string" && raw !== "" ? raw : null;
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_read_uncrawled", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_read_uncrawled($1, $2, $3)`,
            [keyPrefix, Math.min(opts.limit ?? 20, 500), opts.embeddedOnly ?? false],
        ));
        const facts = rows.map(mapFactRow);
        return { count: facts.length, facts };
    }

    async setFactsCrawled(input: SetFactsCrawledInput): Promise<{ affected: number; skipped: number }> {
        const norm = normalizeSetFactsCrawled(input);
        const sql = norm.mode === "prefix"
            ? `SELECT * FROM ${this.s}.facts_set_crawled_by_prefix($1, $2)`
            : `SELECT * FROM ${this.s}.facts_set_crawled_by_keys($1::jsonb, $2)`;
        const arg = norm.mode === "prefix" ? norm.prefix : JSON.stringify(norm.keys);
        const label = norm.mode === "prefix" ? "facts_set_crawled_by_prefix" : "facts_set_crawled_by_keys";
        const { rows } = await withDbRetry<{ rows: any[] }>(label, () => this.pool.query(sql, [arg, norm.crawled]));
        return { affected: Number(rows[0]?.affected ?? 0), skipped: Number(rows[0]?.skipped ?? 0) };
    }

    async purgeExpiredFacts(ttlSeconds: number, limit = 1000): Promise<number> {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_purge_expired", () => this.pool.query(
            `SELECT ${this.s}.facts_purge_expired($1, $2) AS purged`,
            [Math.max(0, Math.floor(ttlSeconds)), Math.max(1, Math.floor(limit))],
        ));
        return Number(rows[0]?.purged ?? 0);
    }

    async getFactsTombstoneStats(ttlSeconds = 21_600): Promise<FactsTombstoneStats> {
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_tombstone_stats", () => this.pool.query(
            `SELECT * FROM ${this.s}.facts_tombstone_stats($1)`,
            [Math.max(0, Math.floor(ttlSeconds))],
        ));
        return mapTombstoneStatsRow(rows[0] ?? {});
    }

    async forcePurgeFacts(input: ForcePurgeFactsInput): Promise<number> {
        const cutoff = input.cutoff instanceof Date ? input.cutoff : new Date(input.cutoff);
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_force_purge", () => this.pool.query(
            `SELECT ${this.s}.facts_force_purge($1, $2, $3, $4) AS purged`,
            [
                cutoff,
                input.onlyUnreconciled === true,
                input.keyPrefix ?? null,
                Math.max(1, Math.floor(input.limit ?? 1000)),
            ],
        ));
        return Number(rows[0]?.purged ?? 0);
    }

    // ─── embedder lifecycle (02 §4) ──────────────────────────────────────────
    //
    // Config lives in durable variables (df.setvar), namespaced per schema.
    // pg_durable captures variables at df.start and they are immutable for the
    // run, so a running pair of loops is restarted to apply a change,
    // including key rotation (03-design §3). embedder_state records a
    // fingerprint of the workflow version and config the running loops were
    // started with, so a boot can tell whether its config is already running.

    private varName(suffix: EmbedVarSuffix): string {
        return `hz_${this.schema}_${suffix}`;
    }

    private embedderLabel(kind: "batch" | "retry"): string {
        return `hz-embed-${kind}-cron:${this.schema}`;
    }

    private get legacyEmbedderLabel(): string {
        return `hz-embed-cron:${this.schema}`;
    }

    private get embedderLabels(): Record<"batch" | "retry", string> {
        return { batch: this.embedderLabel("batch"), retry: this.embedderLabel("retry") };
    }

    /** Cancel every live instance with `label`, except `keepId` when given. */
    private async cancelRunningLabel(label: string, reason: string, exec: any = this.pool, keepId?: string): Promise<void> {
        const { rows } = await exec.query(
            `SELECT id FROM df.instances
             WHERE label = $1 AND status IN ('pending', 'running')
             ORDER BY created_at DESC`,
            [label],
        );
        for (const row of rows) {
            if (keepId !== undefined && String(row.id) === keepId) continue;
            await exec.query(`SELECT df.cancel($1, $2)`, [row.id, reason]);
        }
    }

    private async cancelAllLoops(reason: string, exec: any): Promise<void> {
        const labels = this.embedderLabels;
        await this.cancelRunningLabel(labels.batch, reason, exec);
        await this.cancelRunningLabel(labels.retry, reason, exec);
        await this.cancelRunningLabel(this.legacyEmbedderLabel, reason, exec);
    }

    /**
     * Serialize embedder start/restart across processes. Two providers
     * initializing the same schema concurrently must not both df.start (the
     * design is ONE pair of loops per schema). Reuses the migrator's
     * advisory-lock pattern: hold a session-level lock on a single
     * checked-out client for the whole critical section, then release it.
     */
    private async withEmbedderLock<T>(fn: (client: any) => Promise<T>): Promise<T> {
        const lockKey = hashSchemaName(`hz-embed-cron:${this.schema}`, HORIZON_FACTS_LOCK_SEED);
        const client = await this.pool.connect();
        try {
            await client.query("SELECT pg_advisory_lock($1)", [lockKey]);
            return await fn(client);
        } finally {
            await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch(() => {});
            client.release();
        }
    }

    /**
     * Validate an endpoint against the vector column and map it to the
     * durable vars. Vars of the other mode, and an absent key, are written as
     * '' so that switching mode or going keyless clears what was there.
     */
    private endpointVars(endpoint: EmbeddingEndpointConfig): {
        vars: EndpointVars;
        config: EmbeddingEndpointConfig;
    } {
        const provider = (endpoint as { provider?: unknown } | undefined)?.provider ?? "http";
        if (provider !== "http" && provider !== "managed") {
            throw new Error(`configureEmbedder: unknown provider ${JSON.stringify(provider)} (expected "http" or "managed")`);
        }
        if (isManagedEmbeddingConfig(endpoint)) return this.managedEndpointVars(endpoint);
        if (!endpoint?.url || !endpoint?.model) {
            throw new Error("configureEmbedder requires { url, model, dim }");
        }
        this.assertColumnDim(endpoint.dim);
        const { url } = toAllowlistedAzureHost(endpoint.url);
        return {
            vars: {
                provider: "http",
                url,
                model: endpoint.model,
                dim: String(Math.trunc(endpoint.dim)),
                key: endpoint.apiKey ?? "",              // ⚠ plaintext at rest — accepted incubation TODO (01 §5.4)
                keyhdr: endpoint.apiKeyHeader ?? "api-key",
                bearer: endpoint.bearer ? "true" : "false",
                inputfield: endpoint.inputField ?? "input",
                timeout: String(Math.max(1, Math.ceil((endpoint.timeoutMs ?? 30_000) / 1000))),
                alias: "",
                tpm: "",
            },
            config: { ...endpoint, url },
        };
    }

    private managedEndpointVars(endpoint: ManagedEmbeddingEndpointConfig): { vars: EndpointVars; config: ManagedEmbeddingEndpointConfig } {
        const alias = typeof endpoint.alias === "string" ? endpoint.alias.trim() : "";
        const model = typeof endpoint.model === "string" ? endpoint.model.trim() : "";
        if (!alias || !model) {
            throw new Error("configureEmbedder (managed) requires { provider: 'managed', alias, model, dim }");
        }
        this.assertColumnDim(endpoint.dim);
        const tpmBudget = positiveInt("tpmBudget", endpoint.tpmBudget ?? DEFAULT_MANAGED_TPM_BUDGET);
        if (tpmBudget > MAX_MANAGED_TPM_BUDGET) {
            throw new Error(`tpmBudget must be at most ${MAX_MANAGED_TPM_BUDGET}, got ${tpmBudget}`);
        }
        const dim = Math.trunc(endpoint.dim);
        return {
            vars: {
                provider: "managed",
                url: "",
                model,
                dim: String(dim),
                key: "",
                keyhdr: "",
                bearer: "",
                inputfield: "",
                timeout: "",
                alias,
                tpm: String(tpmBudget),
            },
            config: { provider: "managed", alias, model, dim, tpmBudget },
        };
    }

    private assertColumnDim(dim: number): void {
        if (Math.trunc(dim) !== this.cfg.embeddingDim) {
            throw new Error(
                `configureEmbedder: endpoint dim ${dim} != vector(${this.cfg.embeddingDim}) column. ` +
                `A dimension change requires a column migration + full re-embed (01 §5.2).`,
            );
        }
    }

    /**
     * Managed mode compares the dimension with the column as it exists:
     * embeddingDim only names the dimension the schema was created with, and
     * a store reopened with a different one would otherwise start loops that
     * can never store a vector.
     */
    private async assertPhysicalColumnDim(dim: number, exec: any = this.pool): Promise<void> {
        const { rows } = await withDbRetry<{ rows: any[] }>("embedder_column_dim", () => exec.query(
            `SELECT ${this.s}.embedder_column_dim() AS dim`,
        ));
        const columnDim = rows[0]?.dim == null ? null : Number(rows[0].dim);
        if (columnDim !== Math.trunc(dim)) {
            throw new Error(
                `configureEmbedder: managed dim ${dim} != facts.embedding vector(${columnDim ?? "?"}) column. ` +
                `A dimension change requires a column migration + full re-embed (01 §5.2).`,
            );
        }
    }

    /**
     * The endpoint the stored vars describe, or undefined when they are
     * incomplete. A store migrated from before the provider var is HTTP.
     */
    private storedEndpoint(stored: Partial<EmbedVars>): EmbeddingEndpointConfig | undefined {
        const provider = stored.provider ?? "http";
        if (provider === "managed") {
            if (!stored.alias || !stored.model || !stored.dim) return undefined;
            return {
                provider: "managed",
                alias: stored.alias,
                model: stored.model,
                dim: Number(stored.dim),
                tpmBudget: storedTpmBudget(stored.tpm),
            };
        }
        if (provider !== "http" || !stored.url || !stored.model || !stored.dim) return undefined;
        return {
            url: stored.url,
            model: stored.model,
            dim: Number(stored.dim),
            apiKey: stored.key,
            apiKeyHeader: stored.keyhdr,
            bearer: stored.bearer === "true",
            inputField: stored.inputfield,
            timeoutMs: stored.timeout ? Number(stored.timeout) * 1000 : undefined,
        };
    }

    /**
     * Switch query search to `config`. Callers hold the embedder lock and
     * call this once the durable vars are written (or, on boot, found to
     * match), so overlapping calls leave search on the config written last
     * and a call that fails before its write leaves search alone.
     */
    private setEmbedConfig(config: EmbeddingEndpointConfig): void {
        this.embedConfig = config;
        this.embedConfigGeneration++;
        this.queryEmbedder = undefined;
        this.queryEmbedFailedAt = undefined;
    }

    /** The durable config vars that are set; '' counts as unset. */
    private async readEmbedVars(exec: any = this.pool): Promise<Partial<EmbedVars>> {
        const { rows } = await withDbRetry<{ rows: any[] }>("embedder_getvars", () => exec.query(
            `SELECT v.suffix, df.getvar($1 || v.suffix) AS value FROM unnest($2::text[]) AS v(suffix)`,
            [`hz_${this.schema}_`, [...EMBED_VAR_SUFFIXES]],
        ));
        const vars: Partial<EmbedVars> = {};
        for (const row of rows) {
            if (row.value !== null && row.value !== undefined && row.value !== "") {
                vars[row.suffix as EmbedVarSuffix] = String(row.value);
            }
        }
        return vars;
    }

    private async writeVars(vars: Partial<EmbedVars>, exec: any): Promise<void> {
        for (const suffix of EMBED_VAR_SUFFIXES) {
            const value = vars[suffix];
            if (value === undefined) continue;
            await exec.query(`SELECT df.setvar($1, $2)`, [this.varName(suffix), value]);
        }
    }

    /** Loop pacing from explicit options, else the stored vars, else the defaults. */
    private loopVars(
        stored: Partial<EmbedVars>,
        opts: { intervalSeconds?: number; batch?: number } = {},
    ): Pick<EmbedVars, "interval" | "batch"> {
        const n = Number(stored.interval);
        const storedInterval = Number.isInteger(n) && n >= 1 ? n : DEFAULT_EMBED_INTERVAL_SECONDS;
        return {
            interval: String(opts.intervalSeconds ?? storedInterval),
            batch: String(batchSize(opts.batch ?? stored.batch)),
        };
    }

    /** Identifies the workflow version and config a pair of loops runs. The key is hashed. */
    private async embedderFingerprint(vars: Partial<EmbedVars>, exec: any): Promise<string> {
        const { rows } = await exec.query(`SELECT ${this.s}.embedder_workflow_version() AS v`);
        return sha256(JSON.stringify({
            workflow: String(rows[0]?.v ?? ""),
            provider: vars.provider || "http",
            url: vars.url ?? "",
            model: vars.model ?? "",
            dim: vars.dim ?? "",
            key: vars.key ? sha256(vars.key) : "",
            keyhdr: vars.keyhdr ?? "",
            bearer: vars.bearer ?? "",
            inputfield: vars.inputfield ?? "",
            timeout: vars.timeout ?? "",
            alias: vars.alias ?? "",
            tpm: vars.tpm ?? "",
            interval: vars.interval ?? "",
            batch: vars.batch ?? "",
        }));
    }

    /**
     * Cancel every loop, write the config, reset the pause/AIMD state and
     * start a fresh pair. Callers hold the embedder lock. In-flight managed
     * ticks are superseded first: cancelling cannot stop a tick inside
     * ai.embed, and until the reset it would still match the old loops.
     * With `config`, query search switches to it once the vars are written.
     */
    private async restartLoops(
        vars: EmbedVars,
        reason: string,
        exec: any,
        config?: EmbeddingEndpointConfig,
    ): Promise<EmbedderStatus> {
        await this.supersedeLoops(exec);
        await this.cancelAllLoops(reason, exec);
        await this.writeVars(vars, exec);
        if (config) this.setEmbedConfig(config);
        const fingerprint = await this.embedderFingerprint(vars, exec);
        await exec.query(`SELECT ${this.s}.embedder_state_reset($1, $2)`, [fingerprint, vars.model]);
        return this.startLoops(Number(vars.interval), Number(vars.batch), exec);
    }

    /** Make every managed tick in flight skip its writes (embedder_supersede_loops). */
    private async supersedeLoops(exec: any): Promise<void> {
        await exec.query(`SELECT ${this.s}.embedder_supersede_loops()`);
    }

    private async startLoops(intervalSeconds: number, batch: number, exec: any): Promise<EmbedderStatus> {
        const labels = this.embedderLabels;
        const startSql = `SELECT df.start(${this.s}.embedder_workflow($1, $2, $3), $4, NULL) AS iid`;
        const batchInstanceId = await startDurableWorkflow(
            exec, startSql, ["batch", intervalSeconds, batch, labels.batch]);
        try {
            await startDurableWorkflow(
                exec, startSql, ["retry", intervalSeconds, 1, labels.retry]);
        } catch (error) {
            if (batchInstanceId) {
                await exec.query(
                    `SELECT df.cancel($1, $2)`,
                    [batchInstanceId, "retry loop failed to start"],
                ).catch(() => {});
            }
            throw error;
        }
        return this.loopStatus(exec);
    }

    /**
     * Boot path: write this instance's config and make sure one pair of loops
     * runs it. A running pair started with the same workflow version and
     * config (another instance booted first) is left alone, apart from
     * cancelling duplicates. Otherwise both loops restart, which is how a
     * migration that replaces embedder_workflow, or a changed endpoint, takes
     * effect.
     */
    private async reconcileEmbedder(endpoint: EmbeddingEndpointConfig): Promise<EmbedderStatus> {
        const { vars: endpointVars, config } = this.endpointVars(endpoint);
        if (isManagedEmbeddingConfig(config)) await this.assertPhysicalColumnDim(config.dim);
        return this.withEmbedderLock(async (client) => {
            const vars: EmbedVars = { ...endpointVars, ...this.loopVars(await this.readEmbedVars(client)) };
            const st = await this.loopStatus(client);
            const { rows } = await client.query(`SELECT ${this.s}.embedder_state_fingerprint() AS fp`);
            if (st.running && rows[0]?.fp && rows[0].fp === (await this.embedderFingerprint(vars, client))) {
                this.setEmbedConfig(config);
                for (const loop of st.loops ?? []) {
                    await this.cancelRunningLabel(loop.label, "duplicate embedder loop", client, loop.instanceId);
                }
                await this.cancelRunningLabel(this.legacyEmbedderLabel, "superseded by two-loop embedder", client);
                return st;
            }
            const restarted = await this.restartLoops(vars, "reconciled", client, config);
            return this.withManagedCheck(restarted, config, false, client);
        });
    }

    async configureEmbedder(
        endpoint: EmbeddingEndpointConfig,
        opts: { restartIfRunning?: boolean; verify?: boolean } = {},
    ): Promise<EmbedderStatus> {
        const restartIfRunning = opts.restartIfRunning ?? true;
        const { vars: endpointVars, config } = this.endpointVars(endpoint);
        if (isManagedEmbeddingConfig(config)) await this.assertPhysicalColumnDim(config.dim);
        return this.withEmbedderLock(async (client) => {
            const st = await this.loopStatus(client);
            const running = (st.loops ?? []).some((loop) => loop.running);
            // A stopped embedder only records the config; the next start
            // uses it. A running loop never sees new vars (pg_durable captures
            // them at df.start), so it is restarted, unless the caller opted out.
            if (!restartIfRunning || !running) {
                // A stopped loop can still have a tick inside ai.embed; its
                // result must not land under the new config. Running loops
                // kept by restartIfRunning: false stay current.
                if (!running) await this.supersedeLoops(client);
                await this.writeVars(endpointVars, client);
                this.setEmbedConfig(config);
                return this.withManagedCheck(st, config, opts.verify === true, client);
            }
            const vars: EmbedVars = { ...endpointVars, ...this.loopVars(await this.readEmbedVars(client)) };
            const restarted = await this.restartLoops(vars, "reconfigured", client, config);
            return this.withManagedCheck(restarted, config, opts.verify === true, client);
        });
    }

    /**
     * Managed mode: check that the database can embed with the alias
     * (ai.embed installed, alias registered, column dimension; with `verify`,
     * one live call) and attach the result. The check never blocks the
     * configuration: its errors are stored as configError and reported.
     */
    private async withManagedCheck(
        status: EmbedderStatus,
        config: EmbeddingEndpointConfig,
        verify: boolean,
        exec: any,
    ): Promise<EmbedderStatus> {
        if (!isManagedEmbeddingConfig(config)) return status;
        let check: EmbedderConfigCheck;
        try {
            const { rows } = await exec.query(
                `SELECT ${this.s}.embedder_managed_check($1, $2, $3, $4) AS result`,
                [config.alias, config.model, config.dim, verify],
            );
            check = mapManagedCheck(rows[0]?.result ?? {});
        } catch (err: any) {
            check = {
                ok: false, managedEmbedAvailable: false, aliasRegistered: null, columnDim: null, relabelRows: 0, verified: null,
                errors: [`managed embedder check failed: ${err?.message || String(err)}`],
            };
        }
        if (check.relabelRows > 0) {
            console.warn(
                `[horizon-facts] ${check.relabelRows} embedded facts carry a model label other than ` +
                `${JSON.stringify(config.model)} and will be re-embedded by the managed embedder.`,
            );
        }
        if (!check.ok) {
            console.warn(`[horizon-facts] managed embedder check failed: ${check.errors.join("; ")}`);
        }
        return { ...status, provider: "managed", configError: check.ok ? null : check.errors.join("; "), check };
    }

    /**
     * Start the loops from the stored config. Running loops are left alone,
     * staged config included, unless an older workflow version started them:
     * those are restarted from the stored vars, which also applies any staged
     * config. Omitted pacing keeps the stored values.
     */
    async startEmbedder(opts: { intervalSeconds?: number; batch?: number } = {}): Promise<EmbedderStatus> {
        if (opts.intervalSeconds !== undefined) positiveInt("intervalSeconds", opts.intervalSeconds);
        // Advisory-locked check-then-start so concurrent callers can't both
        // df.start: re-check status UNDER the lock and only start if the pair
        // is not already running (E3 idempotent). A half-running pair is
        // restarted whole.
        return this.withEmbedderLock(async (client) => {
            const existing = await this.loopStatus(client);
            if (existing.running) {
                const { rows } = await client.query(`SELECT ${this.s}.embedder_workflow_stale() AS stale`);
                if (rows[0]?.stale !== true) return existing;
            }
            const stored = await this.readEmbedVars(client);
            const provider = stored.provider ?? "http";
            const loop = this.loopVars(stored, opts);
            if (provider === "managed") {
                const endpoint = this.storedEndpoint(stored);
                if (!endpoint) {
                    throw new Error("startEmbedder: managed embedder not configured — call configureEmbedder(endpoint) first.");
                }
                const { vars: endpointVars, config } = this.endpointVars(endpoint);
                await this.assertPhysicalColumnDim(config.dim, client);
                const restarted = await this.restartLoops(
                    { ...endpointVars, ...loop }, existing.running ? "workflow upgraded" : "restarted", client);
                return this.withManagedCheck(restarted, config, false, client);
            }
            if (provider !== "http") {
                throw new Error(`startEmbedder: stored embedder provider ${JSON.stringify(provider)} is not supported (expected "http" or "managed").`);
            }
            if (!stored.url || !stored.model) {
                throw new Error("startEmbedder: embedder not configured — call configureEmbedder(endpoint) first.");
            }
            const vars: EmbedVars = {
                provider: "http",
                url: stored.url,
                model: stored.model,
                dim: stored.dim ?? String(this.cfg.embeddingDim),
                key: stored.key ?? "",
                keyhdr: stored.keyhdr ?? "api-key",
                bearer: stored.bearer ?? "false",
                inputfield: stored.inputfield ?? "input",
                timeout: stored.timeout ?? "30",
                alias: "",
                tpm: "",
                ...loop,
            };
            return this.restartLoops(vars, existing.running ? "workflow upgraded" : "restarted", client);
        });
    }

    async stopEmbedder(reason = "stopped by host"): Promise<EmbedderStatus> {
        return this.withEmbedderLock(async (client) => {
            await this.cancelAllLoops(reason, client);
            return this.loopStatus(client);
        });
    }

    /** Loop state from df.instances: the latest instance per loop label. */
    private async loopStatus(exec: any = this.pool): Promise<EmbedderStatus> {
        const labels = this.embedderLabels;
        const loops: EmbedderLoopStatus[] = [];
        for (const name of ["batch", "retry"] as const) {
            const { rows } = await exec.query(
                `SELECT id, status FROM df.instances
                 WHERE label = $1 ORDER BY created_at DESC LIMIT 1`,
                [labels[name]],
            );
            const row = rows[0];
            const status = row ? String(row.status) : undefined;
            const running = status === "pending" || status === "running";
            loops.push({ name, label: labels[name], running, instanceId: row ? String(row.id) : undefined, status });
        }
        const running = loops.every((loop) => loop.running);
        return {
            running,
            instanceId: loops.find((loop) => loop.name === "batch")?.instanceId,
            status: running ? "running" : loops.map((loop) => `${loop.name}:${loop.status ?? "missing"}`).join(","),
            loops,
        };
    }

    /**
     * Loop state plus the shared pause/AIMD state, the last provider error
     * and the queue counts. The counts scan the facts table, so this is for
     * operators, not hot paths; if the state read fails the loop state is
     * still returned.
     */
    async embedderStatus(): Promise<EmbedderStatus> {
        const status = await this.loopStatus();
        try {
            // Stopped loops: count pending against the model the next start
            // would use. Running loops: against the model they were started with.
            const model = status.running ? null : ((await this.readEmbedVars()).model ?? null);
            const { rows } = await withDbRetry<{ rows: any[] }>("embedder_state_read", () => this.pool.query(
                `SELECT ${this.s}.embedder_state_read($1) AS state`,
                [model],
            ));
            const state = rows[0]?.state;
            if (state) Object.assign(status, mapEmbedderState(state, status.running));
        } catch (err: any) {
            console.warn(`[horizon-facts] embedder state read failed: ${err?.message || String(err)}`);
        }
        try {
            const vars = await this.readEmbedVars();
            const provider = vars.provider;
            if (provider === "managed") {
                status.provider = "managed";
                status.tpmBudget = storedTpmBudget(vars.tpm);
            } else if (provider === undefined || provider === "http") {
                status.provider = "http";
                // configError describes a managed alias; a stale one from an
                // earlier managed configuration does not apply to HTTP.
                if (status.configError !== undefined) status.configError = null;
            }
        } catch (err: any) {
            console.warn(`[horizon-facts] embedder config read failed: ${err?.message || String(err)}`);
        }
        return status;
    }

    /**
     * Put facts with a failed embedding back in the batch queue. Without
     * `codes`, requeues every retryable code and 1001; 1400 (rejected input)
     * and the retry lane (-1) are only requeued when named. An endpoint pause
     * still applies to the requeued rows.
     */
    async requeueEmbedFailures(opts: { codes?: number[] } = {}): Promise<{ requeued: number }> {
        const { codes } = opts;
        if (codes !== undefined && (!Array.isArray(codes) || codes.length === 0 || !codes.every((c) => Number.isInteger(c)))) {
            throw new Error("requeueEmbedFailures: codes must be a non-empty array of integer error codes");
        }
        const { rows } = await withDbRetry<{ rows: any[] }>("facts_requeue_embed_failures", () => this.pool.query(
            `SELECT ${this.s}.facts_requeue_embed_failures($1::int[]) AS n`,
            [codes ?? null],
        ));
        return { requeued: Number(rows[0]?.n ?? 0) };
    }

    /**
     * Whether an embedding endpoint is available to this store — either the
     * in-memory snapshot or the durable config vars written by configureEmbedder
     * (possibly by another process), in either mode. Used by searchFacts to
     * decide whether HYBRID can include the semantic signal or must degrade to
     * lexical. A managed alias that the database cannot use still counts: the
     * query embed then fails and the search reports `degraded`.
     */
    private async hasEmbedder(): Promise<boolean> {
        return !!(await this.resolveEmbedConfig());
    }

    /** The configured endpoint: the memory snapshot, else the durable vars (cached). */
    private async resolveEmbedConfig(): Promise<EmbeddingEndpointConfig | undefined> {
        if (!this.embedConfig) {
            const generation = this.embedConfigGeneration;
            const cfg = this.storedEndpoint(await this.readEmbedVars());
            // configureEmbedder may have installed a config during the read.
            if (cfg && generation === this.embedConfigGeneration) this.embedConfig = cfg;
        }
        return this.embedConfig;
    }

    // ─── GraphStore lives in graph-store.ts (separate provider, 07 D2) ───────
}

// ─── row mapping ─────────────────────────────────────────────────────────────

/** Map the embedder_state_read() jsonb onto the optional EmbedderStatus fields. */
function mapEmbedderState(state: any, running: boolean): Partial<EmbedderStatus> {
    const iso = (value: unknown) => (value == null ? null : new Date(String(value)).toISOString());
    const failed: Record<string, number> = {};
    for (const [code, count] of Object.entries(state.failed ?? {})) failed[code] = Number(count);
    const version = state.workflowVersion == null ? null : String(state.workflowVersion);
    return {
        pausedUntil: iso(state.pausedUntil),
        consecutiveFailures: Number(state.consecutiveFailures ?? 0),
        batchLimit: state.batchLimit == null ? null : Number(state.batchLimit),
        lastError: state.lastErrorCode == null ? null : {
            code: Number(state.lastErrorCode),
            label: String(state.lastErrorLabel ?? ""),
            at: iso(state.lastErrorAt),
            detail: state.lastErrorDetail == null ? null : String(state.lastErrorDetail),
        },
        lastSuccessAt: iso(state.lastSuccessAt),
        pending: Number(state.pending ?? 0),
        retryQueued: Number(state.retryQueued ?? 0),
        failed,
        ...(running ? {
            workflowUpgradeRequired: version === null || version !== String(state.currentWorkflowVersion ?? ""),
            ...(version === null ? {} : { continueOnFailure: version.endsWith(":cof") }),
        } : {}),
        ...(state.configError !== undefined ? { configError: state.configError == null ? null : String(state.configError) } : {}),
        ...(state.tokensLastMinute !== undefined ? { tokensLastMinute: Number(state.tokensLastMinute ?? 0) } : {}),
    };
}

/** Map the embedder_managed_check() jsonb onto EmbedderConfigCheck. */
function mapManagedCheck(raw: any): EmbedderConfigCheck {
    const optionalBool = (value: unknown) => (value == null ? null : value === true);
    return {
        ok: raw.ok === true,
        managedEmbedAvailable: raw.managedEmbedAvailable === true,
        aliasRegistered: optionalBool(raw.aliasRegistered),
        columnDim: raw.columnDim == null ? null : Number(raw.columnDim),
        relabelRows: Number(raw.relabelRows ?? 0),
        verified: optionalBool(raw.verified),
        errors: Array.isArray(raw.errors) ? raw.errors.map(String) : [],
    };
}

function mapFactRow(r: any): FactRecord {
    return {
        scopeKey: r.scope_key,
        key: r.key, value: r.value, agentId: r.agent_id ?? null, sessionId: r.session_id ?? null,
        shared: !!r.shared, tags: r.tags ?? [], createdAt: r.created_at, updatedAt: r.updated_at,
        deletedAt: r.deleted_at ? new Date(r.deleted_at) : null,
        etag: Number(r.etag ?? 0),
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
