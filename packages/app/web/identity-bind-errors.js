import { isIdentityBindError, identityBindError, IDENTITY_BIND_CHECK_UNAVAILABLE } from "pilotswarm-sdk";

/**
 * The fixed wire form of an identity-selection failure (team API contract): HTTP status and
 * { ok: false, code, error, fix? }, with the registry's fixed message and fix only (or the code's named fixed variant).
 * Null for any other error.
 * A malformed instance of a bind code never passes its own text through: the body is rebuilt from the code.
 */
export function identityBindErrorBody(error) {
    if (!isIdentityBindError(error)) return null;
    let fixed;
    try { fixed = identityBindError(error.code, error.variant); } catch { fixed = identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE); }
    return {
        status: fixed.status,
        body: { ok: false, code: fixed.code, error: fixed.message, ...(fixed.fix ? { fix: fixed.fix } : {}) },
    };
}
