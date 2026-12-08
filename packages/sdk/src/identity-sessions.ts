/**
 * Identity sessions: a session created under its owner's identity
 * context (sessions.identity_mode = 'user', migration 0106). The identity is
 * bound at creation and never changes; the session cannot be shared, and it
 * can only be reached by its owner (portal) or from its own spawn tree
 * (agent tools). Children inherit the identity.
 *
 * Gate: PILOTSWARM_IDENTITY_SESSIONS ("1" | "true") enables CREATING identity
 * sessions, unless the platform refuses identity mode (managed
 * identity database auth, or a facts store outside the session catalog's
 * database; see identityPlatformRefusal). Isolation of rows that already are identity sessions applies
 * regardless of the gate (fail closed).
 */

export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const IDENTITY_SESSIONS_DISABLED = "IDENTITY_SESSIONS_DISABLED";
export const IDENTITY_SESSIONS_ENV = "PILOTSWARM_IDENTITY_SESSIONS";
/** The fact store (facts, graph, curated-skill search) is off in identity sessions for the MVP. */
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
 * No cluster managed identity in identity mode. Identity
 * mode refuses to enable, and identity sessions refuse to start, when the
 * platform database uses managed identity (Entra) auth
 * (PILOTSWARM_USE_MANAGED_IDENTITY, or the useManagedIdentity option seen by
 * the session catalog).
 */
export const IDENTITY_PLATFORM_MI_ENV = "PILOTSWARM_USE_MANAGED_IDENTITY";
export const IDENTITY_PLATFORM_MI_REASON = "the platform database uses managed identity (Entra) auth";

/** Same truthiness as storage-config.ts boolFromEnv. */
const PLATFORM_TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function envValue(env: Record<string, string | undefined> | null | undefined, name: string): string | undefined {
    const value = env?.[name];
    const t = typeof value === "string" ? value.trim() : "";
    return t ? t : undefined;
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
    return null;
}

/** Refusal reason from the environment (mirrors resolveStorageConfig's env resolution), or null. */
function identityPlatformRefusalFromEnv(env: Record<string, string | undefined> | null | undefined): string | null {
    const mi = envValue(env, IDENTITY_PLATFORM_MI_ENV)?.toLowerCase();
    if (mi !== undefined && PLATFORM_TRUE_VALUES.has(mi)) return IDENTITY_PLATFORM_MI_REASON;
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
 * Why identity mode cannot run on this platform, or null when the platform
 * allows it. Checks the environment, then the explicit options, then the
 * catalog. Independent of the
 * PILOTSWARM_IDENTITY_SESSIONS flag.
 */
export function identityPlatformRefusal(
    env: Record<string, string | undefined> = process.env,
    opts?: { useManagedIdentity?: boolean; storage?: IdentityPlatformStorage | null; catalog?: unknown },
): string | null {
    return identityPlatformRefusalFromEnv(env)
        ?? (opts?.useManagedIdentity === true ? IDENTITY_PLATFORM_MI_REASON : null)
        ?? identityPlatformRefusalForStorage(opts?.storage)
        ?? catalogIdentityPlatformRefusal(opts?.catalog);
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
 * (no managed-identity database auth).
 */
export function identitySessionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    return identityFlagOn(env) && identityPlatformRefusal(env) === null;
}

export interface SessionIdentity {
    mode: SessionIdentityMode;
    provider: string | null;
    subject: string | null;
    rootSessionId: string | null;
    /** Immutable per catalog row (CMS 0119); a reused session ID gets a new one. */
    incarnation?: string | null;
}

/** A catalog that can report session identities (optional on SessionCatalog for legacy doubles). */
export interface SessionIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    getSessionIdentities?(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>>;
}

/**
 * Identities of the given sessions, deleted sessions included where the catalog can say so. A catalog with only
 * getSessionIdentity answers for live sessions; the callers below treat the rest as unknown.
 */
export async function lookupSessionIdentities(catalog: SessionIdentityCatalog, ids: string[]): Promise<Map<string, SessionIdentity>> {
    if (catalog.getSessionIdentities) return catalog.getSessionIdentities(ids, { includeDeleted: true });
    const identities = new Map<string, SessionIdentity>();
    for (const sid of ids) {
        const identity = await catalog.getSessionIdentity!(sid);
        if (identity) identities.set(sid, identity);
    }
    return identities;
}

/** Error code thrown when a catalog exists but cannot report session identities. */
export const IDENTITY_LOOKUP_UNAVAILABLE = "IDENTITY_LOOKUP_UNAVAILABLE";

/** True when the catalog can report session identities. */
export function catalogHasIdentityLookup(catalog: SessionIdentityCatalog | null | undefined): boolean {
    return Boolean(catalog && (catalog.getSessionIdentities || catalog.getSessionIdentity));
}

function identityLookupUnavailable(): Error {
    return Object.assign(new Error("The session catalog cannot report session identities, so Run-as-me facts cannot be kept private."), {
        code: IDENTITY_LOOKUP_UNAVAILABLE,
    });
}

/**
 * Drop the facts of Run-as-me sessions from a cross-session read (crawler queue, operator reads): a Run-as-me tree's
 * facts stay inside the tree, also after the session is deleted. Facts without a session pass. A session the catalog
 * does not know is treated as private and dropped; `onUnknown` receives those ids so the caller can record them as
 * private. With no catalog there is no CMS and no Run-as-me session can exist, so rows pass. A catalog without
 * identity lookup, or a failed lookup, throws, so the caller refuses instead of returning the rows (fail closed).
 */
export async function dropIdentitySessionFacts<T>(
    catalog: SessionIdentityCatalog | null | undefined,
    rows: readonly T[],
    opts?: { onUnknown?: (sessionIds: string[]) => Promise<void> | void },
): Promise<T[]> {
    const sessionOf = (row: any): string | null => {
        if (typeof row?.sessionId === "string" && row.sessionId) return row.sessionId;
        if (typeof row?.session_id === "string" && row.session_id) return row.session_id;
        const scopeKey = typeof row?.scopeKey === "string" ? row.scopeKey : "";
        return scopeKey.startsWith("session:") ? scopeKey.split(":")[1] || null : null;
    };
    const ids = [...new Set(rows.map(sessionOf).filter((sid): sid is string => Boolean(sid)))];
    if (ids.length === 0 || !catalog) return [...rows];
    if (!catalogHasIdentityLookup(catalog)) throw identityLookupUnavailable();
    const identities = await lookupSessionIdentities(catalog, ids);
    const unknown = ids.filter((sid) => !identities.has(sid));
    if (unknown.length > 0 && opts?.onUnknown) await opts.onUnknown(unknown);
    return rows.filter((row) => {
        const sid = sessionOf(row);
        if (!sid) return true;
        const identity = identities.get(sid);
        return Boolean(identity) && identity!.mode !== "user";
    });
}

/** Store support for classifying fact sessions as managed or private. */
export interface FactSessionClassificationStore {
    listUnclassifiedFactSessionIds?(after: string | null, limit: number): Promise<string[]>;
    bindIdentitySessions?(sessions: Array<{ sessionId: string; mode: "managed" | "private" | "unknown"; incarnation?: string | null }>): Promise<string[]>;
    listIdentityManagedSessionIds?(after: string | null, limit: number): Promise<string[]>;
}

function supportsClassification(store: FactSessionClassificationStore | null | undefined): boolean {
    return Boolean(store?.listUnclassifiedFactSessionIds && store.bindIdentitySessions && store.listIdentityManagedSessionIds);
}

/** The catalog's answer as a binding: managed and Run-as-me sessions carry their incarnation; unknown is private. */
function bindingFor(sessionId: string, identity: SessionIdentity | undefined) {
    const incarnation = identity?.incarnation || null;
    if (!identity) return { sessionId, mode: "private" as const, incarnation: null };
    return { sessionId, mode: identity.mode === "managed" && incarnation ? "managed" as const : "private" as const, incarnation };
}

/**
 * One classification pass over the sessions with facts that are neither managed nor private (including marks a
 * reset made pending), deleted sessions included. Each is bound to the catalog's answer and incarnation: a
 * managed session opens its rows only when they belong to that incarnation; Run-as-me, unknown and mismatched
 * sessions are recorded private. Until a session is classified the store keeps its rows private, so a pass can
 * run at any time and as often as needed. Each pass then rebinds every managed mark to the catalog's current
 * answer, so a restored catalog or a reused id closes the earlier rows even before the session writes again.
 */
export async function backfillIdentityPrivateSessions(
    catalog: SessionIdentityCatalog | null | undefined,
    store: FactSessionClassificationStore | null | undefined,
    opts: { batchSize?: number } = {},
): Promise<{ ready: boolean; marked: string[]; managed: string[] }> {
    if (!supportsClassification(store) || !catalogHasIdentityLookup(catalog)) return { ready: false, marked: [], managed: [] };
    const batchSize = Math.max(1, opts.batchSize ?? 200);
    const marked: string[] = [];
    const managed: string[] = [];
    let after: string | null = null;
    for (;;) {
        const ids = await store!.listUnclassifiedFactSessionIds!(after, batchSize);
        if (ids.length === 0) break;
        const identities = await lookupSessionIdentities(catalog!, ids);
        const bindings = ids.map((sid) => bindingFor(sid, identities.get(sid)));
        const mismatched = new Set(await store!.bindIdentitySessions!(bindings));
        for (const b of bindings) (b.mode === "managed" && !mismatched.has(b.sessionId) ? managed : marked).push(b.sessionId);
        after = ids[ids.length - 1];
        if (ids.length < batchSize) break;
    }
    // Revalidate every managed mark: a catalog restore or an id reused for a Run-as-me session must not keep a
    // stale mark open until that session writes again. Run-as-me and unknown sessions become private.
    after = null;
    for (;;) {
        const ids = await store!.listIdentityManagedSessionIds!(after, batchSize);
        if (ids.length === 0) break;
        const identities = await lookupSessionIdentities(catalog!, ids);
        const bindings = ids.map((sid) => bindingFor(sid, identities.get(sid)));
        const mismatched = new Set(await store!.bindIdentitySessions!(bindings));
        marked.push(...bindings.filter((b) => b.mode !== "managed" || mismatched.has(b.sessionId)).map((b) => b.sessionId));
        after = ids[ids.length - 1];
        if (ids.length < batchSize) break;
    }
    return { ready: true, marked, managed };
}

/**
 * Classifier for the fact store's writes, reads and deletes: each known session is "managed" or "private" with
 * its catalog incarnation, and ids the catalog does not know (or knows without an incarnation) are "unknown",
 * which withdraws a managed mark and leaves the rows private for the periodic pass. Null when the catalog
 * cannot report identities.
 */
export function createFactSessionClassifier(
    catalog: SessionIdentityCatalog | null | undefined,
): ((sessionIds: string[]) => Promise<Map<string, { mode: "managed" | "private" | "unknown"; incarnation: string | null }>>) | null {
    if (!catalogHasIdentityLookup(catalog)) return null;
    return async (sessionIds: string[]) => {
        const identities = await lookupSessionIdentities(catalog!, sessionIds);
        const out = new Map<string, { mode: "managed" | "private" | "unknown"; incarnation: string | null }>();
        for (const sid of sessionIds) {
            const identity = identities.get(sid);
            const incarnation = identity?.incarnation || null;
            out.set(sid, !identity || !incarnation
                ? { mode: "unknown", incarnation: null }
                : { mode: identity.mode === "managed" ? "managed" : "private", incarnation });
        }
        return out;
    };
}

/**
 * State of the Run-as-me facts classifier. "ready" means the last pass classified every session it found;
 * rows written later stay private until the next pass. "pending" means the last pass failed and is retried.
 */
export interface IdentityRegistryStatus {
    state: "ready" | "pending" | "unsupported";
    ready: boolean;
    attempts: number;
    lastAttemptAt: string | null;
    lastError: string | null;
    nextRetryAt: string | null;
    marked: number;
    managed: number;
    unclassified: number | null;
}

const DEFAULT_BACKFILL_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 300_000];
const DEFAULT_CLASSIFY_INTERVAL_MS = 300_000;

/**
 * Runs the Run-as-me facts classification pass on a schedule and keeps its state visible. A failed pass is
 * retried with backoff (the last delay repeats); a good pass schedules the next one after `intervalMs`, so rows
 * written later (an older SDK, say) are classified too. retryNow() runs a pass at once.
 */
export function createIdentityRegistryBackfill(
    catalog: SessionIdentityCatalog | null | undefined,
    store: FactSessionClassificationStore | null | undefined,
    opts: {
        retryDelaysMs?: number[];
        intervalMs?: number;
        now?: () => number;
        setTimer?: (fn: () => Promise<void>, ms: number) => unknown;
        clearTimer?: (handle: unknown) => void;
        log?: (message: string) => void;
        label?: string;
    } = {},
) {
    const delays = opts.retryDelaysMs?.length ? opts.retryDelaysMs : DEFAULT_BACKFILL_RETRY_DELAYS_MS;
    const intervalMs = opts.intervalMs && opts.intervalMs > 0 ? opts.intervalMs : DEFAULT_CLASSIFY_INTERVAL_MS;
    const now = opts.now ?? (() => Date.now());
    const setTimer = opts.setTimer ?? ((fn: () => Promise<void>, ms: number) => {
        const t = setTimeout(() => { void fn(); }, ms);
        (t as any).unref?.();
        return t;
    });
    const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as any));
    const log = opts.log ?? ((m: string) => console.error(m));
    const label = opts.label ?? "[identity]";
    const supported = supportsClassification(store);
    const status: IdentityRegistryStatus = {
        state: supported ? "pending" : "unsupported", ready: false, attempts: 0,
        lastAttemptAt: null, lastError: null, nextRetryAt: null, marked: 0, managed: 0, unclassified: null,
    };
    let timer: unknown = null;
    let stopped = false;
    let failures = 0;
    let running: Promise<void> | null = null;

    const cancel = () => {
        if (timer !== null) { clearTimer(timer); timer = null; }
        status.nextRetryAt = null;
    };
    const schedule = (ms: number) => {
        if (stopped) return;
        status.nextRetryAt = new Date(now() + ms).toISOString();
        timer = setTimer(async () => { timer = null; await attempt(); }, ms);
    };
    const runOnce = async () => {
        status.attempts += 1;
        status.lastAttemptAt = new Date(now()).toISOString();
        status.nextRetryAt = null;
        try {
            const result = await backfillIdentityPrivateSessions(catalog, store);
            status.marked += result.marked.length;
            status.managed += result.managed.length;
            if (result.ready) {
                failures = 0;
                status.state = "ready";
                status.ready = true;
                status.lastError = null;
                status.unclassified = 0;
                schedule(intervalMs);
                return;
            }
            status.lastError = "the session catalog cannot report session identities";
        } catch (err: any) {
            status.lastError = err?.message ?? String(err);
        }
        failures += 1;
        status.state = "pending";
        status.ready = false;
        status.unclassified = null;
        log(`${label} Run-as-me facts classification failed (attempt ${status.attempts}): ${status.lastError}; unclassified session facts stay private; retrying`);
        schedule(delays[Math.min(failures - 1, delays.length - 1)]);
    };
    const attempt = (): Promise<void> => {
        if (!supported || stopped) return Promise.resolve();
        if (!running) running = runOnce().finally(() => { running = null; });
        return running;
    };
    return {
        start: (): Promise<void> => { cancel(); return attempt(); },
        status: (): IdentityRegistryStatus => ({ ...status }),
        async retryNow(): Promise<IdentityRegistryStatus> {
            cancel();
            await attempt();
            return { ...status };
        },
        stop(): void {
            stopped = true;
            cancel();
        },
    };
}

export type IdentityRegistryBackfill = ReturnType<typeof createIdentityRegistryBackfill>;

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

/** A transport or catalog that cannot enforce identity isolation. */
export const IDENTITY_TRANSPORT_INCOMPATIBLE = "IDENTITY_TRANSPORT_INCOMPATIBLE";

/**
 * The only tools an identity session can call. Every
 * one acts inside the session's own tree and runs no external effect with the
 * stamp's credentials. Anything not listed is denied: CLI built-ins (shell,
 * files, web), MCP servers, native tasks, artifacts, cross-session messages,
 * shared/curated knowledge, packages, workspaces and every other tool.
 */
export const IDENTITY_SESSION_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle", "load_skill",
    "spawn_agent", "message_agent", "check_agents", "wait_for_agents",
    "complete_agent", "cancel_agent", "delete_agent", "stop_agent_turn", "read_agent_events",
    // The application's own ado_rest, run only through the owner's delegated token (see the guard).
    "ado_rest",
]);

/**
 * Tools that act as the owner in an identity session. Same name and parameters as in a regular
 * session; in an identity tree the guard runs them only through the worker's trusted user-token delegate and
 * refuses them otherwise. A worker that registers one offers it to identity sessions.
 */
export const IDENTITY_OWNER_TOKEN_TOOLS: readonly string[] = Object.freeze(["ado_rest"]);

/**
 * Tool names the worker added at registration because a statically registered tool carries the
 * IDENTITY_KUSTO_FETCH_DELEGATION binding. Each acts as the owner exactly like ado_rest: only through the trusted
 * delegate, refused otherwise.
 */
const registeredOwnerTokenTools = new Set<string>();
const OWNER_TOKEN_TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Internal: called only by attachIdentityToolDelegates for a statically registered, marked tool. */
export function registerIdentityOwnerTokenTool(name: string): boolean {
    if (typeof name !== "string" || !OWNER_TOKEN_TOOL_NAME.test(name)) return false;
    if (IDENTITY_OWNER_TOKEN_TOOLS.includes(name) || registeredOwnerTokenTools.has(name)) return true;
    // A tool the identity guard already handles another way never becomes an owner-token tool.
    if (IDENTITY_SESSION_TOOL_ALLOWLIST.includes(name) || IDENTITY_SESSION_CREDENTIAL_TOOLS.includes(name)
        || IDENTITY_FACTS_DISABLED_TOOLS.includes(name) || IDENTITY_CANVAS_TREE_TOOLS.includes(name)
        || IDENTITY_CANVAS_UNSUPPORTED_TOOLS.includes(name) || isIdentityWorkflowTool(name)) return false;
    registeredOwnerTokenTools.add(name);
    return true;
}

/** Every tool that acts as the owner in a Run-as-me session: ado_rest plus the marked tools this worker registered. */
export function identityOwnerTokenToolNames(): string[] {
    return [...IDENTITY_OWNER_TOKEN_TOOLS, ...registeredOwnerTokenTools];
}

export function isIdentityOwnerTokenTool(name: unknown): boolean {
    return typeof name === "string" && (IDENTITY_OWNER_TOKEN_TOOLS.includes(name) || registeredOwnerTokenTools.has(name));
}

/** Delegates created by the worker's identity token path, with the binding each serves. A tool cannot supply its own. */
const trustedIdentityToolDelegates = new WeakMap<Function, string>();

/** Internal: called only by createIdentityAdoDelegation. Not exported from the package index. */
export function trustIdentityToolDelegate(delegate: Function, delegation: string): void {
    trustedIdentityToolDelegates.set(delegate, delegation);
}

/** True when the delegate is trusted and serves exactly the binding the tool carries (ado_rest: the ADO binding). */
function trustedDelegateFor(tool: any, delegate: unknown): boolean {
    if (typeof delegate !== "function") return false;
    const served = trustedIdentityToolDelegates.get(delegate);
    if (tool?.name === "ado_rest") return served === IDENTITY_ADO_FETCH_DELEGATION;
    return served === IDENTITY_KUSTO_FETCH_DELEGATION && tool?.identityDelegation === IDENTITY_KUSTO_FETCH_DELEGATION;
}

/** Base-prompt sections that teach tools a Run-as-me session does not have, or teach them with shared or stamp access. */
const IDENTITY_SESSION_ABSENT_SECTIONS = ["Visuals and the Canvas", "Facts Table", "Shared Knowledge Pipeline", "Workflows"];

/** Which optional tool families a Run-as-me session is offered. The prompt names only what is really there. */
export interface IdentitySessionOfferedTools {
    /** store_fact, read_facts and delete_fact, kept inside the session's own tree. */
    facts?: boolean;
    /** draw_canvas, update_canvas, read_canvas and show_canvas, display only, on this tree's own canvases. */
    canvas?: boolean;
    /** The Workflow tools, on this tree's own Workflows: scripts run sandboxed with no credentials (declared owner tools run host-side, with the session's Allow prompt), agents run as the user. */
    workflows?: boolean;
}

/** What a Run-as-me session is told about its Workflows when they are offered. */
export const IDENTITY_SESSION_WORKFLOWS_NOTE = `## Workflows in this session

Workflows are available in this Run-as-me session, with these limits:

- A Workflow you start runs inside this session tree only. You cannot read, change or answer another tree's Workflows.
- Agent steps act as the signed-in user, with the same tool limits and approvals as this session. They never use a cluster, managed, or workload identity.
- Script steps run in a sandbox with no network and no credentials: no cluster identity and no user token. A script can call ado_rest as the user when the Workflow lists it in \`scriptTools\`. The call runs outside the sandbox, with the same Allow prompt and the same approval as an agent step's call, and the script gets only the result. Any other credential tool fails with IDENTITY_USER_AUTH_UNAVAILABLE.
- The deployment's step-kind policy can turn off script or agent steps in Run-as-me sessions. A run that uses a step kind it turns off is refused, also after a restart.
- If the worker cannot sandbox a script, the run is refused with IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE. It never runs unsandboxed.`;

/** Stands in for the dropped sections, so the model neither offers nor promises a tool it does not have. */
export function identitySessionUnavailableNote(offered?: IdentitySessionOfferedTools | null): string {
    const missing = [...(offered?.canvas ? [] : ["Canvas"]), ...(offered?.workflows ? [] : ["Workflows"]), ...(offered?.facts ? [] : ["facts"])];
    const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}`;
    const single: Record<string, string> = { Canvas: "a Canvas", Workflows: "a Workflow", facts: "facts" };
    const plural = missing.length > 1 || missing[0] === "Workflows" || missing[0] === "facts";
    const parts: string[] = [];
    if (missing.length) {
        parts.push(`## Not available in this session

${list} ${plural ? "are" : "is"} not available in this Run-as-me session. Do not offer, promise or plan to use ${plural ? "them" : "it"}. Show results as Markdown tables or text in your reply${offered?.facts ? "" : ", and keep state in the conversation"}. If the user asks for ${missing.length === 1 ? single[missing[0]] : "one of them"}, say plainly that this session cannot use it, and that a regular session can.`);
    }
    if (offered?.workflows) parts.push(IDENTITY_SESSION_WORKFLOWS_NOTE);
    if (offered?.facts) {
        parts.push(`## Facts in this session

store_fact, read_facts and delete_fact keep facts inside this Run-as-me session tree: this session, its parent and its sub-agents. Shared facts, intake/ keys, fact search, the knowledge graph and skill search are not available. A call that asks for them is refused.`);
    }
    if (offered?.canvas) {
        parts.push(`## Canvas in this session

draw_canvas, update_canvas, read_canvas and show_canvas show a display-only page on this session's own canvas or an ancestor's in this tree. Interactive canvases (responseContract), canvas_kv, publishing and the app catalog are not available. Only the signed-in user can see these canvases.`);
    }
    return parts.join("\n\n");
}

/** The note when no optional family is offered. */
export const IDENTITY_SESSION_UNAVAILABLE_NOTE = identitySessionUnavailableNote();

/** The signed-in user a Run-as-me session acts as, for display only (never a subject or object id). */
export interface IdentitySessionPrincipal {
    displayName?: string | null;
    email?: string | null;
}

/** Binding value of a tool that calls its provider with the session user's own delegated token. */
export const IDENTITY_ADO_FETCH_DELEGATION = "ado-fetch-v1";

/**
 * Binding value of a statically registered Kusto tool that, in a Run-as-me session, sends its queries only through
 * the identity tool context's kustoFetch with the session user's delegated token.
 */
export const IDENTITY_KUSTO_FETCH_DELEGATION = "kusto-fetch-v1";

/** Binding values that mark a tool as acting as the session user. A tool's description cannot claim this; only its binding. */
const IDENTITY_USER_DELEGATIONS: ReadonlySet<string> = new Set([IDENTITY_ADO_FETCH_DELEGATION, IDENTITY_KUSTO_FETCH_DELEGATION]);

/** True when the tool's binding says it authenticates as the session user in a Run-as-me session. */
export function identityToolActsAsSessionUser(tool: { name?: string; identityDelegation?: unknown } | null | undefined): boolean {
    return isIdentityOwnerTokenTool(tool?.name)
        && typeof tool?.identityDelegation === "string" && IDENTITY_USER_DELEGATIONS.has(tool.identityDelegation);
}

const CLUSTER_IDENTITY_WORDING = /\b(?:workload|managed|cluster)[\s-]+identit(?:y|ies)(?:'s)?/i;
const IDENTITY_TOOL_ACTS_AS_USER_LEAD = "In this Run-as-me session this tool acts as the signed-in user, after the user approves.";
const AS_CLUSTER_IDENTITY = /\b(?:the\s+)?(?:[A-Z][\w-]*\s+)?(?:workload|managed|cluster)[\s-]+identit(?:y|ies)(?:'s)?/;

/**
 * A tool's description as declared in a Run-as-me session. A tool whose binding acts as the session user names
 * the signed-in user in place of the identity it names in a regular session; any other sentence that names a
 * cluster, managed or workload identity is dropped. A regular session never calls this.
 */
export function identitySessionToolDescription(tool: { name?: string; description?: unknown; identityDelegation?: unknown }): string {
    const text = typeof tool?.description === "string" ? tool.description : "";
    const actsAsUser = identityToolActsAsSessionUser(tool);
    if (!CLUSTER_IDENTITY_WORDING.test(text)) return text;
    let named = false;
    const lines = text.split("\n").map((line) => (line.match(/[^.!?]*[.!?]*\s*/g) ?? []).filter(Boolean).map((sentence) => {
        if (!CLUSTER_IDENTITY_WORDING.test(sentence)) return sentence;
        if (actsAsUser && !named) {
            // The first sentence that names an identity keeps its meaning, now as the signed-in user.
            const rewritten = sentence.replace(AS_CLUSTER_IDENTITY, "the signed-in user");
            if (!CLUSTER_IDENTITY_WORDING.test(rewritten)) {
                named = true;
                return rewritten;
            }
        }
        return "";
    }).join("").trimEnd());
    const body = lines.filter((line, i) => line.length > 0 || (i > 0 && lines[i - 1].length > 0)).join("\n").trim();
    if (!actsAsUser || named) return body;
    return [IDENTITY_TOOL_ACTS_AS_USER_LEAD, body].filter(Boolean).join(" ");
}

/** The declarations a Run-as-me session sends to the model: descriptions per identitySessionToolDescription. */
export function identitySessionToolDeclarations<T extends { name: string; description?: unknown }>(tools: readonly T[]): T[] {
    return tools.map((tool) => {
        const description = identitySessionToolDescription(tool as any);
        return description === tool.description ? tool : { ...tool, description };
    });
}

function principalText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/[#`<>]/g, "").replace(/\s+/g, " ").trim();
    if (!text) return null;
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The one platform notice in every Run-as-me session (root and child). Auth only: it says who tools that
 * authenticate act as. It holds no guidance about tool inputs and names no provider; each tool documents
 * its own inputs.
 */
export function identitySessionActsAsNotice(principal: IdentitySessionPrincipal | null | undefined): string {
    const name = principalText(principal?.displayName);
    const email = principalText(principal?.email);
    const who = name && email && name !== email ? `${name} (${email})` : name ?? email ?? "the signed-in user";
    return `## Who this session acts as

The signed-in user for this Run-as-me session is ${who}. When a tool needs to authenticate, it acts only as this user or does not make the call. It never uses a cluster, managed, or workload identity, even if a tool description says otherwise. When approval is required, only this user can grant it in the portal. If the user declines, report that the call was not made and stop. If the approval request expires, offer to ask again.`;
}

/** A Run-as-me session's base instructions: the sections for absent tools removed, one plain note in their place, and who the session acts as. */
export function identitySessionBasePrompt(text: string, principal?: IdentitySessionPrincipal | null, offered?: IdentitySessionOfferedTools | null): string {
    const kept: string[] = [];
    let skipping = false;
    for (const line of text.split("\n")) {
        const heading = /^## (.+?)\s*$/.exec(line);
        // The Workflows section stays when this session is offered its tree's Workflows; the note adds the limits.
        if (heading) skipping = IDENTITY_SESSION_ABSENT_SECTIONS.includes(heading[1]) && !(offered?.workflows && heading[1] === "Workflows");
        else if (/^# /.test(line)) skipping = false;
        if (!skipping) kept.push(line);
    }
    return `${kept.join("\n").trimEnd()}\n\n${identitySessionUnavailableNote(offered)}\n\n${identitySessionActsAsNotice(principal)}`;
}

export function isIdentitySessionToolAllowed(toolName: string | null | undefined): boolean {
    return typeof toolName === "string" && (IDENTITY_SESSION_TOOL_ALLOWLIST.includes(toolName) || registeredOwnerTokenTools.has(toolName));
}

/**
 * Tools that read or write the fact store, the knowledge graph or curated skills. In an identity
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
    "canvas_kv", "publish_canvas_app", "find_canvas_app",
    "decide", "use_package", "search_capabilities", "load_agent_guidelines", "list_session_capabilities", "load_agent",
    "set_session_workspace", "get_session_workspace", "create_session_clone", "push_branch",
    "send_session_message", "reply_session_message", "message_agent_session", "manage_agent_session",
    "create_agent_session", "list_sessions", "list_all_sessions", "read_session_info", "read_user_stats",
    "bulk_store_facts", "facts_search", "facts_similar", "search_skills", "graph_search_nodes", "graph_upsert_node",
    "regenerate_context", "regenerate_agent",
    "create_work_pod", "exec_in_pod", "send_email", "github_repo_rest",
]);

/** The fact tools an identity tree can use when its fact store keeps the tree's facts apart from shared facts. */
export const IDENTITY_FACTS_TREE_TOOLS: readonly string[] = Object.freeze(["store_fact", "read_facts", "delete_fact"]);

/** Same value as the ado tool module's code; kept here so this module imports nothing from it. */
const TOOL_NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";

/**
 * The canvas tools an identity tree can use when its catalog reports identities: display-only, on the session's own
 * canvas or an ancestor's in the tree. The handlers (canvas-operations) enforce the tree and display-only rules.
 */
export const IDENTITY_CANVAS_TREE_TOOLS: readonly string[] = Object.freeze(["draw_canvas", "update_canvas", "read_canvas", "show_canvas"]);

/** Canvas tools that share state or reach outside the tree; refused in an identity tree with IDENTITY_TOOL_NOT_SUPPORTED. */
export const IDENTITY_CANVAS_UNSUPPORTED_TOOLS: readonly string[] = Object.freeze(["canvas_kv", "publish_canvas_app", "find_canvas_app"]);

/**
 * Workflow tools. In an identity tree whose catalog reports identities and keeps a Workflow store
 * (treeWorkflowsEnabled), they run on the tree's own Workflows: the bridge refuses any other tree, agent steps
 * inherit Run-as-me (identity-tagged, identity allowlist, owner delegation) and script steps run sandboxed with no
 * credentials (workflow/script-sandbox.ts). Otherwise each one refuses with IDENTITY_TOOL_NOT_SUPPORTED and a next step.
 */
export const IDENTITY_WORKFLOW_TOOLS: readonly string[] = Object.freeze([
    "enable_workflows", "spawn_workflow", "update_workflow", "read_workflow", "send_workflow_input",
    "workflow_definition", "complete_workflow_node", "child_workflows", "respond_session_request",
]);

/** The Workflow tools an identity tree runs when treeWorkflowsEnabled; same set as IDENTITY_WORKFLOW_TOOLS. */
export const IDENTITY_WORKFLOW_TREE_TOOLS: readonly string[] = IDENTITY_WORKFLOW_TOOLS;

export function isIdentityWorkflowTool(toolName: string | null | undefined): boolean {
    return typeof toolName === "string" && IDENTITY_WORKFLOW_TOOLS.includes(toolName);
}

/** A refusal returned as a tool result: the Copilot SDK hides thrown messages, a failure result reaches the model and chat. */
export interface IdentityToolRefusal {
    resultType: "failure";
    textResultForLlm: string;
    error: string;
    code: string;
}

function safeToolName(name: unknown): string {
    return String(name ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || "unknown";
}

/** Build a coded refusal. The text is fixed wording plus the tool name only: no argument, token or key is ever echoed. */
export function identityToolRefusal(code: string, message: string): IdentityToolRefusal {
    const body = message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message;
    return { resultType: "failure", textResultForLlm: `${code}: ${body}`, error: body, code };
}

/** Test hook: observes every entry into openIdentityOwnerTokenTool (agent and script callers alike). */
let ownerTokenEntryObserver: ((entry: { tool: string; durableSessionId: string | undefined; interactive: true }) => void) | null = null;
export function __observeIdentityOwnerTokenEntryForTests(observer: typeof ownerTokenEntryObserver): void {
    ownerTokenEntryObserver = observer;
}

/**
 * The host's check at the send boundary of a Workflow script step's owner-token call (SEC-WFST-005). The trusted fetch
 * runs it after the token's dispatch check and immediately before it sends: a stopped caller (signal) sends nothing.
 * `state` is set by the fetch: "dispatched" once the request may have reached the service, "answered" once it answered.
 * Consent is the session's Allow prompt, asked by the token broker exactly as for an agent step.
 */
export interface IdentitySendGate {
    signal?: AbortSignal;
    state?: "dispatched" | "answered";
}

/** Marks a tool that openIdentityOwnerTokenTool refused because no trusted delegate exists. That refusal never reaches
 * the delegate's audit writer, so a caller that audits records it. */
export const IDENTITY_UNDELEGATED_TOOL = Symbol.for("pilotswarm.identity.undelegatedTool");

/**
 * The one entry point to an owner-token tool (WF-SCRIPT-TOOLS design rev 3, SEC-WFST-002). Agent steps reach it through
 * guardIdentitySessionToolHandlers; Workflow script steps reach it through workflow/identity-script-tools.ts. Nothing else
 * calls a trusted delegate. The tool acts as the owner only through the worker's trusted delegate, never with its own
 * (stamp) credential; without one it answers IDENTITY_SESSION_DENIED. Every caller gets the same token request, so a
 * script step's call asks the owner with the same Allow prompt as an agent step's call.
 */
export function openIdentityOwnerTokenTool<T extends { name: string; handler?: (...args: any[]) => any }>(
    tool: T, durableSessionId: string | undefined,
    opts?: { sendGate?: IdentitySendGate; workflow?: { runId: string; nodeExecutionId: string; step: number } },
): T {
    const name = safeToolName(tool?.name);
    ownerTokenEntryObserver?.({ tool: name, durableSessionId, interactive: true });
    const delegate = (tool as any)?.identityDelegate;
    if (isIdentityOwnerTokenTool(tool?.name) && trustedDelegateFor(tool, delegate) && typeof tool.handler === "function") {
        const handler = opts?.sendGate || opts?.workflow
            ? delegate(tool.handler, durableSessionId, {
                ...(opts.sendGate ? { sendGate: opts.sendGate } : {}),
                ...(opts.workflow ? { workflow: opts.workflow } : {}),
            })
            : delegate(tool.handler, durableSessionId);
        return { ...tool, handler };
    }
    const refusal = identityToolRefusal(IDENTITY_SESSION_DENIED,
        `Tool ${name} cannot act as you on this worker: user tokens are not configured, and a Run-as-me session never uses the cluster identity. `
        + "Next: ask an administrator to turn on user tokens, or use a regular session (it runs as the cluster identity, not as you).");
    return { ...tool, handler: async () => ({ ...refusal }), [IDENTITY_UNDELEGATED_TOOL]: true };
}

/**
 * Execution-time guard for an identity session's tool handlers (root, child or
 * Workflow agent in the tree). Every tool is kept so a call never falls through
 * to another dispatcher, but a tool outside the allowlist runs a handler that
 * returns a coded refusal (IDENTITY_SESSION_DENIED or IDENTITY_FACTS_DISABLED)
 * and never reaches the original.
 */
export function guardIdentitySessionToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(
    tools: readonly T[],
    opts?: { durableSessionId?: string; treeFactsEnabled?: boolean; treeCanvasEnabled?: boolean; treeWorkflowsEnabled?: boolean },
): T[] {
    return tools.map(tool => {
        const name = safeToolName(tool?.name);
        // The tree fact tools run their own handlers, which keep every read and write inside the tree.
        if (opts?.treeFactsEnabled === true && IDENTITY_FACTS_TREE_TOOLS.includes(tool?.name)) return tool;
        // The tree canvas tools run their own handlers, which keep every canvas display-only and inside the tree.
        if (opts?.treeCanvasEnabled === true && IDENTITY_CANVAS_TREE_TOOLS.includes(tool?.name)) return tool;
        if (IDENTITY_CANVAS_UNSUPPORTED_TOOLS.includes(tool?.name)) {
            const refusal = identityToolRefusal(TOOL_NOT_SUPPORTED,
                `Tool ${name} is not available in a Run-as-me session: its canvases are display-only and stay in its tree. Nothing was done. `
                + "Next: use a regular session for interactive or shared canvases (it runs as the cluster identity, not as you).");
            return { ...tool, handler: async () => ({ ...refusal }) };
        }
        // The Workflow tools run their own bridge handlers, which keep every Workflow inside the tree (assertIdentityWorkflowTreeAccess).
        if (opts?.treeWorkflowsEnabled === true && isIdentityWorkflowTool(tool?.name)) return tool;
        if (isIdentityWorkflowTool(tool?.name)) {
            const refusal = identityToolRefusal(TOOL_NOT_SUPPORTED,
                `Tool ${name} is not available in a Run-as-me session: a Workflow cannot run as you yet. Nothing was started. `
                + "Next: use a regular session for Workflows (it runs as the cluster identity, not as you).");
            return { ...tool, handler: async () => ({ ...refusal }) };
        }
        if (isIdentityOwnerTokenTool(tool?.name)) return openIdentityOwnerTokenTool(tool, opts?.durableSessionId);
        if (isIdentitySessionToolAllowed(tool?.name)) return tool;
        if (isIdentityFactsDisabledTool(tool?.name)) {
            const refusal = identityToolRefusal(IDENTITY_FACTS_DISABLED, identityFactsDisabledError(name).message);
            return { ...tool, handler: async () => ({ ...refusal }) };
        }
        const refusal = identityToolRefusal(IDENTITY_SESSION_DENIED,
            `Tool ${name} is not available in an identity session: it could act with stamp credentials.`);
        return { ...tool, handler: async () => ({ ...refusal }) };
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
 * The Workflow bridge's tree rule (update_workflow, read_workflow, send_workflow_input, respond_session_request).
 * A caller whose identity lookup answers { mode: "managed" } is not checked here (regular sessions are unchanged; the
 * Workflow access rules still apply). Any other answer fails closed as Run-as-me: no lookup, a throw, no row or an
 * unknown mode. Such a caller reaches only a Workflow of its own tree: a target that is missing, unknown, managed, in
 * another tree or whose lookup fails is refused with IDENTITY_SESSION_DENIED before anything is read or changed.
 */
export async function assertIdentityWorkflowTreeAccess(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string,
    targetSessionId: string | null | undefined,
): Promise<void> {
    const refuse = (why: string): never => {
        throw new IdentitySessionError(`${IDENTITY_SESSION_DENIED}: Workflow access refused: ${why}. Nothing was read or changed.`);
    };
    let caller: SessionIdentity | null = null;
    let lookup: SessionIdentityCatalog["getSessionIdentity"] | undefined;
    try { lookup = catalog?.getSessionIdentity; } catch { lookup = undefined; }
    if (typeof lookup === "function") {
        try { caller = await lookup.call(catalog, callerSessionId); } catch { caller = null; }
        if (caller && caller.mode === "managed") return;
    }
    if (typeof lookup !== "function") refuse("the session catalog cannot report session identities");
    if (!caller || caller.mode !== "user") refuse("this session's identity could not be established");
    if (!targetSessionId) refuse("the Workflow is not known");
    if (targetSessionId === callerSessionId) return;
    let target: SessionIdentity | null;
    try { target = await lookup!.call(catalog, targetSessionId!); } catch { return refuse("the Workflow's identity lookup failed"); }
    if (!target || target.mode !== "user") refuse("the Workflow is not in this Run-as-me session tree");
    if (treeRoot(target!, targetSessionId!) !== treeRoot(caller!, callerSessionId)) refuse("the Workflow is in another session tree");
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

/** ENG-WF-001: the error code when a Workflow agent step's persisted row is not the step its Run-as-me Workflow expects. */
export const IDENTITY_STEP_MISMATCH = "IDENTITY_STEP_MISMATCH";

/**
 * ENG-WF-001: the worker's Workflow agent host sets this key on a createSession config for an agent step's session. It is
 * a symbol, so no JSON request body (portal, web API) can carry it. It only replaces the identityAccess check when the
 * parent is a live Run-as-me Workflow session bound to the config's owner; the created row is then verified (parent, mode,
 * identity, root) before the session is used. Every other parent is checked as before.
 */
export const WORKFLOW_STEP_PARENT: unique symbol = Symbol("pilotswarm.workflowStepParent");

/** The verified Run-as-me Workflow parent of an agent step: the identity and root the created step must carry. */
export interface WorkflowStepParent { provider: string; subject: string; rootSessionId: string }

/**
 * ENG-WF-001: whether `parentSessionId` may take an agent step for `owner` without identityAccess. Null for a managed
 * parent (the ordinary check then applies, unchanged). For a Run-as-me parent: it must be a live Workflow session bound to
 * exactly `owner`, else refused. A failed or unknown lookup is refused (fail closed).
 */
export async function authorizeWorkflowStepParent(
    catalog: (SessionIdentityCatalog & { getSession(sessionId: string): Promise<{ deletedAt?: Date | null; sessionKind?: string | null } | null> }) | null | undefined,
    parentSessionId: string,
    owner: { provider?: string | null; subject?: string | null } | null | undefined,
): Promise<WorkflowStepParent | null> {
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError("Spawn under refused: the session catalog cannot report session identities.", IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    let identity: SessionIdentity | null;
    let row: { deletedAt?: Date | null; sessionKind?: string | null } | null;
    try {
        [identity, row] = await Promise.all([catalog.getSessionIdentity(parentSessionId), catalog.getSession(parentSessionId)]);
    } catch {
        throw new IdentitySessionError("Spawn under refused: the session identity lookup failed.");
    }
    if (!identity) throw new IdentitySessionError(`Spawn under refused: session ${parentSessionId} has no known identity mode.`);
    if (identity.mode !== "user") return null;
    if (!row || row.deletedAt || row.sessionKind !== "workflow" || !principalMatchesIdentity(identity, owner)
        || String(owner?.provider ?? "") !== identity.provider || String(owner?.subject ?? "") !== identity.subject) {
        throw new IdentitySessionError(
            `Spawn under refused: session ${parentSessionId} is not a live Workflow of this owner's identity session.`);
    }
    return { provider: identity.provider as string, subject: identity.subject as string, rootSessionId: treeRoot(identity, parentSessionId) };
}

/**
 * ENG-WF-001: the created agent step, as stored, must be the step its Workflow expects: a child of that Workflow, Run-as-me,
 * bound to the same identity, in the same tree. Otherwise IDENTITY_STEP_MISMATCH, before the session is used or enqueued.
 */
export async function assertWorkflowStepRow(
    catalog: SessionIdentityCatalog & { getSession(sessionId: string): Promise<{ parentSessionId?: string | null } | null> },
    sessionId: string,
    parentSessionId: string,
    expected: WorkflowStepParent,
): Promise<void> {
    let identity: SessionIdentity | null = null;
    let row: { parentSessionId?: string | null } | null = null;
    try {
        [identity, row] = await Promise.all([catalog.getSessionIdentity!(sessionId), catalog.getSession(sessionId)]);
    } catch {
        identity = null;
    }
    if (!row || row.parentSessionId !== parentSessionId || !identity || identity.mode !== "user"
        || identity.provider !== expected.provider || identity.subject !== expected.subject
        || treeRoot(identity, sessionId) !== expected.rootSessionId) {
        throw new IdentitySessionError(
            `Spawn under refused: session ${sessionId} is not an agent step of Workflow ${parentSessionId} in its identity tree.`,
            IDENTITY_STEP_MISMATCH, 403);
    }
}

/** Transaction-local request the 0106 triggers read (fields joined by chr(31)). */
export const IDENTITY_REQUEST_GUC = "pilotswarm.identity_request";

export function identityRequestValue(provider: string, subject: string, sessionId: string): string {
    return ["user", provider, subject, sessionId].join("\x1f");
}
