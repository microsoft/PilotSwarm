/**
 * The fixed error boundary of the identity token routes
 * (submitIdentityToken, denyIdentityToken, revokeIdentityToken, listIdentityTokens, listIdentityTokenRequests, revokeAllIdentityTokens, getIdentityTokenRevokeStatus)
 * the owner's call audit view (listIdentityToolCalls) and the admin's emergency stop (getIdentityTokenStop,
 * setIdentityTokenStop) on /api/v1, /api/rpc and runtime.call.
 * Kept apart from runtime.js so both transports apply it without loading the runtime.
 */
import { identityBindErrorBody } from "./identity-bind-errors.js";
import { identityBindError, IdentitySessionError, IDENTITY_BINDING_IMMUTABLE, IDENTITY_OWNER_OVERRIDE, IDENTITY_SELECTOR_INVALID } from "pilotswarm-sdk";

/** The only codes and messages the token routes return, besides the two fixed rebind refusals. Anything else is INTERNAL_ERROR. */
const INTERNAL_ERROR_MESSAGE = "Internal server error";
const IDENTITY_TOKEN_ROUTE_ERRORS = Object.freeze({
    NOT_FOUND: { status: 404, message: "Session not found." },
    INVALID_REQUEST: { status: 400, message: "Invalid request." },
    FORBIDDEN: { status: 403, message: "Forbidden." },
    IDENTITY_SESSIONS_DISABLED: { status: 403, message: "Identity sessions are not enabled." },
    IDENTITY_TOKEN_NOT_IDENTITY_TREE: { status: 400, message: "User tokens exist only in identity sessions." },
    IDENTITY_TOKEN_REQUEST_NOT_FOUND: { status: 404, message: "No pending token request matches." },
    IDENTITY_TOKEN_INVALID: { status: 400, message: "The token was not accepted." },
    IDENTITY_TOKEN_PROFILE_MISMATCH: { status: 400, message: "The token was not accepted." },
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED: { status: 503, message: "User tokens are not configured." },
    IDENTITY_TOKEN_ENTRA_REQUIRED: { status: 403, message: "User tokens need the portal's Entra sign-in." },
    IDENTITY_TOKEN_RESOURCE_UNKNOWN: { status: 400, message: "The token resource is not configured." },
    IDENTITY_TOKEN_RESOURCE_INVALID: { status: 500, message: "The token resources are misconfigured." },
    IDENTITY_TOKEN_KEY_PROVIDER_MISSING: { status: 503, message: "No token key provider is configured." },
    IDENTITY_TOKEN_KEY_PROVIDER_REFUSED: { status: 500, message: "The token key provider was refused." },
    IDENTITY_TOKEN_KEY_PROVIDER_UNAVAILABLE: { status: 503, message: "The token key provider is unavailable." },
    IDENTITY_TOKEN_LIVE_DISABLED: { status: 503, message: "Live user tokens are disabled." },
    IDENTITY_TOKEN_STORE_UNAVAILABLE: { status: 503, message: "The token handoff could not be stored." },
    IDENTITY_TOKEN_LOGIN_BYPASSES_RLS: { status: 503, message: "User tokens are not configured." },
    IDENTITY_TOKEN_REVOKE_NOT_MARKED: { status: 409, message: "The revoke was not recorded." },
    IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH: { status: 503, message: "User tokens are not configured." },
    IDENTITY_TOKEN_POLICY_ASYNC: { status: 503, message: "User tokens are not configured." },
    IDENTITY_AUDIT_UNAVAILABLE: { status: 503, message: "The record of calls made with your sign-in is unavailable." },
    IDENTITY_TOKEN_STOPPED: { status: 503, message: "Calls made as users are stopped by an administrator." },
    IDENTITY_TOKEN_STOP_UNAVAILABLE: { status: 503, message: "The stop state of user tokens is unavailable." },
    IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED: {
        status: 503,
        message: "Delegated credentials are not configured for this provider. Contact your administrator.",
    },
});

/** The token route methods. Every failure on them, start-up and authorization included, is mapped. */
export const IDENTITY_TOKEN_ROUTE_METHODS = Object.freeze(new Set(["submitIdentityToken", "denyIdentityToken", "revokeIdentityToken", "listIdentityTokens", "listIdentityTokenRequests", "revokeAllIdentityTokens", "getIdentityTokenRevokeStatus", "listIdentityToolCalls", "getIdentityTokenStop", "setIdentityTokenStop"]));

/**
 * Map any failure on a token route to its fixed allowlisted code and message. Nothing from the upstream
 * error (message, reason, fields, stack) survives; an unknown code is INTERNAL_ERROR.
 */
export function identityTokenRouteError(error) {
    const code = typeof error?.code === "string" ? error.code : "";
    // The rebind refusals (identity-rebind-guard.js) are rebuilt from their code only, so every update op answers alike.
    if (code === IDENTITY_BINDING_IMMUTABLE) return identityBindError(code);
    if (code === IDENTITY_SELECTOR_INVALID && error.variant === IDENTITY_OWNER_OVERRIDE) return identityBindError(code, IDENTITY_OWNER_OVERRIDE);
    const entry = Object.prototype.hasOwnProperty.call(IDENTITY_TOKEN_ROUTE_ERRORS, code) ? IDENTITY_TOKEN_ROUTE_ERRORS[code] : null;
    if (!entry) return Object.assign(new Error(INTERNAL_ERROR_MESSAGE), { code: "INTERNAL_ERROR", status: 500 });
    const clean = new IdentitySessionError(entry.message, code, entry.status);
    if (entry.status >= 500) clean.expose = true;
    return clean;
}

/** The status and body a token route answers, on /api/v1 and /api/rpc alike: a rebind refusal has the same body as on every other operation. */
export function identityTokenErrorResponse(error) {
    const mapped = identityTokenRouteError(error);
    return identityBindErrorBody(mapped)
        ?? { status: mapped.status, body: { ok: false, error: { code: mapped.code, message: mapped.message } } };
}
