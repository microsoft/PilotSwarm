/**
 * The facts accessor a worker-registered tool receives on its invocation
 * context as `invocation.facts` (see docs/proposals/tool-context-facts-accessor.md).
 *
 * Three scopes, one session binding each:
 *   session (default)  this session's scope key      dies with the session
 *   root               the root session of this tree  dies with the root
 *   shared             the cluster-wide key           until deleted
 *
 * A tool can never name an arbitrary session. Reads are EXACT (by scope key),
 * never a LIKE pattern: `bindings/my_service` must not also match
 * `bindings/myXservice`.
 *
 * `readEntry` also returns the row's etag, and `storeIf` writes only while the
 * etag is still the one the caller read or last wrote (or, with `null`, while
 * the key has no live row), so two tools that share one document never lose
 * each other's update (FactStore.storeFactIf).
 *
 * Runtime context only: not part of any tool schema, never sent to the model.
 * Keys under `tools/` (TOOL_PRIVATE_FACT_PREFIX) are reachable ONLY here — the
 * agent-facing fact tools refuse them for every agent identity.
 */
import {
    computeScopeKey,
    FactsConditionalUnsupportedError,
    normalizeIfMatch,
    supportsConditionalStore,
    type FactRecord,
    type FactStore,
} from "./facts-store.js";

export type ToolFactsScope = "session" | "root" | "shared";

export interface ToolFactsScopeOptions {
    scope?: ToolFactsScope;
}

/** A live row with its etag, as `readEntry` returns it. */
export interface ToolFactEntry {
    value: unknown;
    /** Pass it to `storeIf` to write only while nobody else has written the key since. */
    etag: number;
}

/**
 * The answer of `storeIf`. `stored: true` carries the row's new etag, the one to
 * pass to the next `storeIf`. `stored: false` wrote nothing; `etag` is then the
 * current etag, or `null` when the key has no live row.
 */
export type ToolFactsStoreIfResult =
    | { stored: true; etag: number }
    | { stored: false; etag: number | null };

export interface ToolFactsAccessor {
    /** The calling PilotSwarm session. */
    readonly durableSessionId: string;
    /** The root of the calling session's spawn tree (itself for a top-level session). */
    readonly rootSessionId: string;
    /** Exact read of `key` in the chosen scope. `null` when absent. */
    read(key: string, opts?: ToolFactsScopeOptions): Promise<unknown | null>;
    /** Exact read of `key` in the chosen scope, with the row's etag. `null` when absent. */
    readEntry(key: string, opts?: ToolFactsScopeOptions): Promise<ToolFactEntry | null>;
    /** Upsert `key` in the chosen scope. */
    store(key: string, value: unknown, opts?: ToolFactsScopeOptions): Promise<void>;
    /**
     * Conditional store of `key` in the chosen scope, compared and written in one
     * statement. It writes only while the row's etag is `ifMatch` (the etag the
     * caller read with `readEntry` or got back from its last `storeIf`), or, with
     * `ifMatch: null`, only while the key has no live row. Otherwise it writes
     * nothing and returns `stored: false`.
     *
     * Throws a TypeError for any other `ifMatch` (`undefined` included) or for an
     * `undefined` value, and a
     * `FactsConditionalUnsupportedError` (`code: "FACTS_CONDITIONAL_UNSUPPORTED"`)
     * when the worker's fact store has no conditional store; it never falls back
     * to an unconditional write. A thrown database error leaves the outcome
     * unknown: read the entry again before trying again. It guards the row only
     * against writers that also use `storeIf`: a plain `store` still overwrites it.
     */
    storeIf(key: string, value: unknown, ifMatch: number | null, opts?: ToolFactsScopeOptions): Promise<ToolFactsStoreIfResult>;
    /** Remove the exact `key` in the chosen scope. True when a row was removed. */
    delete(key: string, opts?: ToolFactsScopeOptions): Promise<boolean>;
}

/** Keys under this prefix belong to tools; no agent can read, write, delete or search them. */
export { TOOL_PRIVATE_FACT_PREFIX } from "./facts-tools.js";

function normalizeKey(key: unknown): string {
    const text = typeof key === "string" ? key.trim() : "";
    if (!text) throw new Error("facts accessor: key must be a non-empty string");
    return text;
}

export function createToolFactsAccessor(opts: {
    factStore: FactStore;
    durableSessionId: string;
    rootSessionId?: string | null;
    /** Recorded as the writing agent on stored facts (provenance only). */
    agentId?: string | null;
}): ToolFactsAccessor {
    const { factStore } = opts;
    const durableSessionId = String(opts.durableSessionId || "").trim();
    if (!durableSessionId) throw new Error("facts accessor: durableSessionId is required");
    const rootSessionId = String(opts.rootSessionId || "").trim() || durableSessionId;
    const agentId = opts.agentId ?? null;

    // scope → { shared, sessionId the row is bound to }
    const resolve = (scopeOpts?: ToolFactsScopeOptions): { shared: boolean; sessionId: string } => {
        const scope = scopeOpts?.scope ?? "session";
        if (scope === "shared") return { shared: true, sessionId: durableSessionId };
        if (scope === "root") return { shared: false, sessionId: rootSessionId };
        if (scope === "session") return { shared: false, sessionId: durableSessionId };
        throw new Error(`facts accessor: unknown scope '${String(scope)}'`);
    };

    // The live row of `key` in its scope, read by its exact scope key.
    const readRow = async (key: unknown, scopeOpts?: ToolFactsScopeOptions): Promise<FactRecord | null> => {
        const k = normalizeKey(key);
        const { shared, sessionId } = resolve(scopeOpts);
        const result = await factStore.readFacts(
            {
                scopeKeys: [computeScopeKey(k, shared, sessionId)],
                scope: shared ? "shared" : "accessible",
                limit: 1,
            },
            { readerSessionId: sessionId },
        );
        return result?.facts?.[0] ?? null;
    };

    return {
        durableSessionId,
        rootSessionId,
        async read(key, scopeOpts) {
            const fact = await readRow(key, scopeOpts);
            return fact ? (fact.value ?? null) : null;
        },
        async readEntry(key, scopeOpts) {
            const fact = await readRow(key, scopeOpts);
            if (!fact) return null;
            const etag = Number(fact.etag);
            if (!Number.isSafeInteger(etag) || etag < 0) {
                throw new Error(`facts accessor: the store returned no etag for '${fact.key}'`);
            }
            return { value: fact.value ?? null, etag };
        },
        async store(key, value, scopeOpts) {
            const k = normalizeKey(key);
            const { shared, sessionId } = resolve(scopeOpts);
            await factStore.storeFact({ key: k, value, shared, sessionId, agentId });
        },
        async storeIf(key, value, ifMatch, scopeOpts) {
            const k = normalizeKey(key);
            const expected = normalizeIfMatch(ifMatch, "facts accessor storeIf");
            if (value === undefined) {
                throw new TypeError("facts accessor storeIf: value must not be undefined (store null, or delete the key).");
            }
            const { shared, sessionId } = resolve(scopeOpts);
            if (!supportsConditionalStore(factStore)) throw new FactsConditionalUnsupportedError();
            const result = await factStore.storeFactIf({ key: k, value, shared, sessionId, agentId, ifMatch: expected });
            if (typeof result?.stored !== "boolean") {
                throw new Error(`facts accessor: storeIf of '${k}' got no answer from the store; the outcome is unknown`);
            }
            if (result.stored) {
                // A landed write must name its new etag; without one the caller could not write again safely.
                if (typeof result.etag !== "number" || !Number.isSafeInteger(result.etag)) {
                    throw new Error(`facts accessor: storeIf of '${k}' landed but the store returned no etag`);
                }
                return { stored: true, etag: result.etag };
            }
            return { stored: false, etag: typeof result.etag === "number" ? result.etag : null };
        },
        async delete(key, scopeOpts) {
            const k = normalizeKey(key);
            const { shared, sessionId } = resolve(scopeOpts);
            const result = await factStore.deleteFact({ key: k, shared, sessionId, pattern: false });
            return Boolean((result as { deleted?: boolean })?.deleted);
        },
    };
}
