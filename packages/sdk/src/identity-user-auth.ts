/**
 * The user-auth step for identity sessions.
 *
 * An identity session (identity_mode = 'user') is bound to one person. Any
 * surface that reaches one without that person's own login calls this step
 * once per request: the hosted HTTP MCP transport now, and later the per-tree
 * stdio-to-HTTP adapter on the worker pod. It is transport-agnostic on
 * purpose: callers pass the raw Authorization header they received (never
 * logged, never stored) and what the request is about.
 *
 * In this version, user auth does not exist yet. This step ALWAYS refuses with
 * USER_AUTH_NOT_IMPLEMENTED and the same message, whatever the request
 * carries. It never reads credentials from the environment and never falls
 * back to a shared key or a service identity. The refusal names nothing about
 * the request (no session id, owner, title or header), so callers can return
 * it byte-for-byte for identity, missing and unreadable sessions alike.
 */

export const USER_AUTH_NOT_IMPLEMENTED = "USER_AUTH_NOT_IMPLEMENTED";
export const USER_AUTH_NOT_IMPLEMENTED_MESSAGE = `${USER_AUTH_NOT_IMPLEMENTED}: user auth not yet implemented`;

/** Where the request came in. */
export type UserAuthSurface = "http-mcp" | "stdio-adapter" | (string & {});

export interface UserAuthRequest {
    surface: UserAuthSurface;
    /** The raw Authorization header of THIS request, if the surface has one. Never logged. */
    authorization?: string | null;
    /** The identity tree the request targets, when known (the stdio adapter knows its tree). */
    treeId?: string | null;
    /** The session the request names, when it names one. */
    sessionId?: string | null;
    /** The operation (tool name, resource, ...) being authorized. */
    operation: string;
}

export interface UserAuthPrincipal {
    provider: string;
    subject: string;
}

export type UserAuthResult =
    | { ok: true; principal: UserAuthPrincipal }
    | { ok: false; code: typeof USER_AUTH_NOT_IMPLEMENTED; message: string };

/** The refusal as an error, for surfaces that answer by throwing (MCP resource reads). */
export class UserAuthNotImplementedError extends Error {
    readonly code = USER_AUTH_NOT_IMPLEMENTED;
    readonly status = 401;
    constructor() {
        super(USER_AUTH_NOT_IMPLEMENTED_MESSAGE);
        this.name = "UserAuthNotImplementedError";
    }
}

/** The one refusal This version gives: a fresh object each call, identical content every time. */
export function userAuthNotImplemented(): { ok: false; code: typeof USER_AUTH_NOT_IMPLEMENTED; message: string } {
    return { ok: false, code: USER_AUTH_NOT_IMPLEMENTED, message: USER_AUTH_NOT_IMPLEMENTED_MESSAGE };
}

/**
 * Authenticate the person behind one request to an identity session.
 *
 * This version always answers `{ ok: false, code: USER_AUTH_NOT_IMPLEMENTED }`.
 */
export async function authenticateIdentityUser(request: UserAuthRequest): Promise<UserAuthResult> {
    // The request is not inspected in this version: nothing it carries can authenticate a person yet.
    void request;
    // Next slice, here and only here:
    //   1. Per-request Entra validation of request.authorization (signature, issuer, audience,
    //      expiry) -> { provider: "entra", subject: <oid> }. A missing or invalid token refuses.
    //   2. Per-tree owner check: the principal must be the owner of request.treeId / the tree of
    //      request.sessionId; anything else refuses with the same answer (no existence leak).
    // Never: a shared key, PILOTSWARM_API_TOKEN, a managed/workload identity or any other service
    // credential standing in for the person.
    return userAuthNotImplemented();
}
