/**
 * Identity sessions (S1): a session created under its owner's identity
 * context (sessions.identity_mode = 'user', migration 0106). The identity is
 * bound at creation and never changes; the session cannot be shared, and it
 * can only be reached by its owner (portal) or from its own spawn tree
 * (agent tools). Children inherit the identity.
 *
 * Gate: PILOTSWARM_IDENTITY_SESSIONS ("1" | "true") enables CREATING identity
 * sessions. Isolation of rows that already are identity sessions applies
 * regardless of the gate (fail closed).
 */

export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const IDENTITY_SESSIONS_DISABLED = "IDENTITY_SESSIONS_DISABLED";
export const IDENTITY_SESSIONS_ENV = "PILOTSWARM_IDENTITY_SESSIONS";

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

/** True when creating identity sessions is enabled (PILOTSWARM_IDENTITY_SESSIONS = "1" | "true"). */
export function identitySessionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    const value = String(env?.[IDENTITY_SESSIONS_ENV] ?? "").trim().toLowerCase();
    return value === "1" || value === "true";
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

/** Transaction-local request the 0106 triggers read (fields joined by chr(31)). */
export const IDENTITY_REQUEST_GUC = "pilotswarm.identity_request";

export function identityRequestValue(provider: string, subject: string, sessionId: string): string {
    return ["user", provider, subject, sessionId].join("\x1f");
}
