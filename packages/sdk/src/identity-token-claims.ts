/**
 * Identity sessions: the claim checks the broker applies to every user token it returns, from a handoff or the
 * cache. The portal applies the same checks before it seals a handoff.
 *
 * A user token is delegated: an application token (an `idtyp` of "app" or any `roles` claim, null and [] included)
 * is refused. The scopes the token carries are not checked here: the app registration's consent decides them.
 */
import { IdentitySessionError } from "./identity-sessions.js";

export const IDENTITY_TOKEN_CLAIMS_REFUSED = "IDENTITY_TOKEN_CLAIMS_REFUSED";

function refused(reason: string): never {
    throw new IdentitySessionError(
        `${IDENTITY_TOKEN_CLAIMS_REFUSED}: the token is not a delegated user token (${reason}).`,
        IDENTITY_TOKEN_CLAIMS_REFUSED, 403);
}

/** The claims of a token, read without verification (the portal verified it); undefined when it does not decode. */
export function identityTokenClaimsOf(token: string): unknown {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3) return undefined;
    try {
        return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
        return undefined;
    }
}

/** Refuse anything but a plain claims object of a delegated user token. */
export function checkDelegatedTokenClaims(claims: unknown): Record<string, unknown> {
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) refused("malformed");
    const c = claims as Record<string, unknown>;
    // Any `roles` property refuses, whatever its value: a delegated token never carries it.
    if (c.idtyp === "app" || Object.prototype.hasOwnProperty.call(c, "roles")) refused("app-only");
    return c;
}
