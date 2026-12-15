// Run-as-me (owner-bound identities) and the calling client. The portal and other bearer clients (the MCP server, a
// CLI) can hold tokens for the same Entra audience and user, so the user alone does not tell them apart. The verified
// token's client (azp, else appid) does: a client named in PORTAL_AUTH_RESTRICTED_CLIENT_IDS, or a token whose client
// cannot be established, never sees, binds or creates an owner-bound identity. The decision is made here from the
// verified claims only and rides on the principal under a module-private symbol, so no request header or body can set
// or clear it. A scope never lifts the restriction.
import { identitySessionsEnabled } from "pilotswarm-sdk";

export const RESTRICTED_CLIENT_IDS_SETTING = "PORTAL_AUTH_RESTRICTED_CLIENT_IDS";

const CLIENT_RESTRICTION = Symbol("pilotswarm.portal.clientRestriction");

/** The configured restricted client ids (comma or whitespace separated), as a set. */
export function restrictedClientIds(env = process.env) {
    return new Set(String(env?.[RESTRICTED_CLIENT_IDS_SETTING] ?? "").split(/[\s,]+/).map((id) => id.trim()).filter(Boolean));
}

/** The verified calling client of a token's claims (azp, else appid), or null when neither is present. */
export function verifiedClientId(claims) {
    for (const name of ["azp", "appid"]) {
        const value = claims?.[name];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
}

/** Record, on a principal built from verified claims, whether its calling client is restricted. Returns the principal. */
export function stampClientRestriction(principal, claims, env = process.env) {
    if (!principal || typeof principal !== "object") return principal;
    const clientId = verifiedClientId(claims);
    const restricted = clientId === null || restrictedClientIds(env).has(clientId);
    Object.defineProperty(principal, CLIENT_RESTRICTION, { value: restricted, enumerable: false });
    return principal;
}

/** True when the request's verified credential marks its calling client restricted. */
export function isRestrictedClient(authContext) {
    return authContext?.principal?.[CLIENT_RESTRICTION] === true;
}

/**
 * Startup: with identity sessions on and Entra sign-in, the restricted client list must be set. The server does not
 * start without it (no silent allow and no silent deny). With identity sessions off nothing changes.
 */
export function assertClientRestrictionConfigured(env = process.env, providerId) {
    if (!identitySessionsEnabled(env) || providerId !== "entra") return;
    if (restrictedClientIds(env).size > 0) return;
    throw Object.assign(new Error(`${RESTRICTED_CLIENT_IDS_SETTING} is not set. With PILOTSWARM_IDENTITY_SESSIONS on and Entra `
        + `sign-in, set it to the client ids (azp or appid) that may never act as you, such as the MCP server's app registration. `
        + "The portal does not start without it."), { code: "PORTAL_CONFIG_INVALID" });
}
