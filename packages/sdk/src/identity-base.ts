/**
 * Identity sessions: the error type, the mode names and the platform refusal. A leaf module (no imports), so the identity
 * registry and every tool module can use it without an import cycle; identity-sessions.ts re-exports it. Whether
 * Owner-bound sessions exist is the sealed identity registry's answer (identity-registry.ts), never a setting.
 */
export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const IDENTITY_SESSIONS_DISABLED = "IDENTITY_SESSIONS_DISABLED";
/** The fact store (facts, graph, curated-skill search) is off in identity sessions for the MVP. */
export const IDENTITY_FACTS_DISABLED = "IDENTITY_FACTS_DISABLED";

/** The mode of a session that runs as the deployment's default identity (the worker's own credentials). */
export const DEFAULT_IDENTITY_MODE = "default" as const;
/** "default": runs as the deployment's default identity. "user": an owner-bound session, bound to its owner for good. */
export type SessionIdentityMode = typeof DEFAULT_IDENTITY_MODE | "user";

export class IdentitySessionError extends Error {
    readonly code: string;
    readonly status: number;
    /** True only for a refusal a later attempt can lift: a transient lineage read failure before any effect. */
    readonly retryable: boolean;
    constructor(message: string, code: string = IDENTITY_SESSION_DENIED, status = 403, retryable = false) {
        super(message);
        this.name = "IdentitySessionError";
        this.code = code;
        this.status = status;
        this.retryable = retryable;
    }
}

/** The typed refusal of a share, a shared visibility or a public link on a session whose identity policy says private. */
export const SHARING_DISABLED_BY_IDENTITY_POLICY = "SHARING_DISABLED_BY_IDENTITY_POLICY" as const;
/** The reason of a private identity that registered none. */
export const LEGACY_PRIVATE_SHARING_REASON = "This session\u2019s identity policy does not allow sharing.";

export type SharingDisabled = Readonly<{ allowed: false; reasonCode: typeof SHARING_DISABLED_BY_IDENTITY_POLICY; reason: string }>;
/** What an identity's sessions may be shared for: not at all, to read, or to read and write. */
export type IdentitySharingLevel = "private" | "read" | "allowed";
/** Sharing to read only: `reason` is why a write share is refused. */
export type SharingReadOnly = Readonly<{ allowed: true; access: "read"; reasonCode: typeof SHARING_DISABLED_BY_IDENTITY_POLICY; reason: string }>;
/**
 * allowed: true means the identity's policy permits the ordinary sharing checks; it is neither a share nor permission.
 * `usesOwnerSignIn`: the session acts with its owner's own sign-in, so whoever may write to it can use that sign-in.
 */
export type SessionSharing = Readonly<{ allowed: true; access?: undefined; usesOwnerSignIn?: true }> | (SharingReadOnly & { readonly usesOwnerSignIn?: true }) | SharingDisabled;

export const SHARING_ALLOWED: SessionSharing = Object.freeze({ allowed: true as const });
/** The reason a write share is refused when the read-only identity registered none. */
export const READ_ONLY_SHARING_REASON = "This session\u2019s identity policy allows sharing to read only.";
/** The reason a public canvas link is refused on a session that acts with its owner's sign-in. */
export const OWNER_BOUND_LINK_REASON = "Public canvas links are not available for sessions that use their owner\u2019s sign-in.";

export function sharingDisabled(reason: string): SharingDisabled {
    return Object.freeze({ allowed: false as const, reasonCode: SHARING_DISABLED_BY_IDENTITY_POLICY, reason });
}

/**
 * A share, shared visibility or public link refused by the current policy of the session's identity. Only thrown for a
 * caller already entitled to see the session and its identity; its body is the typed 403 (toJSON).
 */
export class SharingDisabledError extends IdentitySessionError {
    readonly identityId: string;
    readonly identityLabel: string;
    readonly sharing: SharingDisabled;
    constructor(identityId: string, identityLabel: string, sharing: SharingDisabled) {
        super(sharing.reason, SHARING_DISABLED_BY_IDENTITY_POLICY, 403, false);
        this.name = "SharingDisabledError";
        this.identityId = identityId;
        this.identityLabel = identityLabel;
        this.sharing = sharing;
    }
    toJSON(): { ok: false; code: typeof SHARING_DISABLED_BY_IDENTITY_POLICY; error: string; identityId: string; identityLabel: string; sharing: SharingDisabled } {
        return { ok: false, code: SHARING_DISABLED_BY_IDENTITY_POLICY, error: this.sharing.reason, identityId: this.identityId, identityLabel: this.identityLabel, sharing: { ...this.sharing } };
    }
}

export function isSharingDisabledError(error: unknown): error is SharingDisabledError {
    return error instanceof SharingDisabledError;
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
 * catalog. Independent of the identity registry.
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

/** A session names a parent whose row could not be read (the read threw or timed out): its identity is not established. */
export const IDENTITY_PARENT_UNAVAILABLE = "IDENTITY_PARENT_UNAVAILABLE";
/** A parent that does not exist or was deleted: the same code as PARENT_DELETED in cms.ts. */
const PARENT_MISSING_CODE = "PARENT_DELETED";

/**
 * A session with a parent id is never a root: a parent read that failed refuses (retryable only for a transient read
 * failure). The catalog's error text is never part of the message.
 */
export function identityParentUnavailable(sessionId: string | null, parentSessionId: string, retryable: boolean): IdentitySessionError {
    return new IdentitySessionError(
        `${sessionId ? `Session ${sessionId}: its` : "The"} parent session ${parentSessionId} could not be read, so the identity cannot be established; nothing was run.`,
        IDENTITY_PARENT_UNAVAILABLE, 503, retryable);
}

/** A session with a parent id is never a root: a parent that is not there refuses, for good. */
export function identityParentMissing(sessionId: string | null, parentSessionId: string): IdentitySessionError {
    return new IdentitySessionError(
        `${sessionId ? `Session ${sessionId}: its` : "The"} parent session ${parentSessionId} does not exist; a session with a parent is never a root, so nothing was run.`,
        PARENT_MISSING_CODE, 409);
}

/** How long a turn, spawn or create waits for a parent read before it refuses (IDENTITY_PARENT_UNAVAILABLE, retryable). */
export const PARENT_READ_TIMEOUT_MS = 30_000;

/** A parent read that does not answer within `ms` fails as a transient read failure (ETIMEDOUT): never a default. */
export function parentReadWithin<T>(read: Promise<T>, ms: number = PARENT_READ_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("The parent read did not answer in time."), { code: "ETIMEDOUT" })), ms);
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
