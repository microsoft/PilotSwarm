import { isIdentityBindError, identityBindError, IDENTITY_BIND_CHECK_UNAVAILABLE, isSharingDisabledError, SHARING_DISABLED_BY_IDENTITY_POLICY } from "pilotswarm-sdk";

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

/**
 * The typed 403 of a share refused by the current policy of the session's identity (SharingDisabledError), for a caller
 * already entitled to see the session and its identity: { ok: false, code, error, identityId, identityLabel, sharing },
 * code = sharing.reasonCode and error = sharing.reason. Null for any other error, or one whose fields are malformed.
 */
export function sharingDisabledErrorBody(error) {
    if (!isSharingDisabledError(error)) return null;
    const sharing = error.sharing;
    if (!sharing || sharing.allowed !== false || sharing.reasonCode !== SHARING_DISABLED_BY_IDENTITY_POLICY
        || typeof sharing.reason !== "string" || !sharing.reason || sharing.reason.length > 240
        || typeof error.identityId !== "string" || typeof error.identityLabel !== "string") return null;
    return {
        status: 403,
        body: {
            ok: false, code: SHARING_DISABLED_BY_IDENTITY_POLICY, error: sharing.reason,
            identityId: error.identityId, identityLabel: error.identityLabel,
            sharing: { allowed: false, reasonCode: SHARING_DISABLED_BY_IDENTITY_POLICY, reason: sharing.reason },
        },
    };
}
