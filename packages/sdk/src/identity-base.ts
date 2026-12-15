/**
 * Identity sessions: the error type, the flag and the platform refusal. A leaf module (no imports), so the identity
 * registry and every tool module can use it without an import cycle; identity-sessions.ts re-exports it.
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
