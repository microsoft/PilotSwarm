// Run-as-me (owner-bound identities) and the calling client. The portal and other bearer clients (the MCP server, a
// CLI) can hold tokens for the same Entra audience and user, so the user alone does not tell them apart. The verified
// token's client (azp, else appid) does: a client named in PORTAL_AUTH_RESTRICTED_CLIENT_IDS, or a token whose client
// cannot be established, never sees, binds or creates an owner-bound identity. The decision is made here from the
// verified claims only and rides on the principal under a module-private symbol, so no request header or body can set
// or clear it. A scope never lifts the restriction. A principal from any ingress that recorded no unrestricted client
// (another provider, a direct call) is restricted.
import { identitySessionsEnabled } from "pilotswarm-sdk";

export const RESTRICTED_CLIENT_IDS_SETTING = "PORTAL_AUTH_RESTRICTED_CLIENT_IDS";

const CLIENT_RESTRICTION = Symbol("pilotswarm.portal.clientRestriction");
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A client id in canonical form (a lowercase GUID), or null when the value is not a GUID. */
export function canonicalClientId(value) {
    if (typeof value !== "string") return null;
    const id = value.trim().toLowerCase();
    return GUID.test(id) ? id : null;
}

/** The configured restricted client ids (comma or whitespace separated): canonical ids, and the entries that are not GUIDs. */
export function parseRestrictedClientIds(env = process.env) {
    const entries = String(env?.[RESTRICTED_CLIENT_IDS_SETTING] ?? "").split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
    const ids = new Set();
    const invalid = [];
    for (const entry of entries) {
        const id = canonicalClientId(entry);
        if (id) ids.add(id); else invalid.push(entry);
    }
    return { ids, invalid };
}

/** The verified calling client of a token's claims (azp, else appid) as a canonical GUID, or null when it is not established. */
export function verifiedClientId(claims) {
    for (const name of ["azp", "appid"]) {
        const value = claims?.[name];
        if (typeof value === "string" && value.trim()) return canonicalClientId(value);
    }
    return null;
}

function stamp(principal, restricted) {
    if (!principal || typeof principal !== "object") return principal;
    Object.defineProperty(principal, CLIENT_RESTRICTION, { value: restricted === true, enumerable: false });
    return principal;
}

/**
 * Record, on a principal built from verified Entra claims, whether its calling client is restricted: a client the list
 * names, a client that is not a GUID, or none at all. A malformed list restricts every caller (the portal does not
 * start with one while identity sessions are on). Returns the principal.
 */
export function stampClientRestriction(principal, claims, env = process.env) {
    const clientId = verifiedClientId(claims);
    const { ids, invalid } = parseRestrictedClientIds(env);
    return stamp(principal, clientId === null || invalid.length > 0 || ids.has(clientId));
}

/**
 * Record that a principal's ingress is a trusted interactive one whose client needs no claim (the dev provider's
 * local personas). No other provider calls this; any principal without a record is restricted.
 */
export function stampTrustedInteractiveClient(principal) {
    return stamp(principal, false);
}

/** True unless the request's verified credential recorded an unrestricted calling client (fail closed: no record restricts). */
export function isRestrictedClient(authContext) {
    return authContext?.principal?.[CLIENT_RESTRICTION] !== false;
}

/**
 * Startup: with identity sessions on and Entra sign-in, the restricted client list must be set and every entry must be a
 * GUID. The server does not start otherwise (no silent allow and no silent deny). With identity sessions off nothing
 * changes.
 */
export function assertClientRestrictionConfigured(env = process.env, providerId) {
    if (!identitySessionsEnabled(env) || providerId !== "entra") return;
    const { ids, invalid } = parseRestrictedClientIds(env);
    if (invalid.length > 0) {
        throw Object.assign(new Error(`${RESTRICTED_CLIENT_IDS_SETTING} holds ${invalid.length} entr${invalid.length === 1 ? "y" : "ies"} `
            + "that are not client ids (GUIDs). The portal does not start until every entry is a GUID."), { code: "PORTAL_CONFIG_INVALID" });
    }
    if (ids.size > 0) return;
    throw Object.assign(new Error(`${RESTRICTED_CLIENT_IDS_SETTING} is not set. With PILOTSWARM_IDENTITY_SESSIONS on and Entra `
        + `sign-in, set it to the client ids (azp or appid) that may never act as you, such as the MCP server's app registration. `
        + "The portal does not start without it."), { code: "PORTAL_CONFIG_INVALID" });
}
