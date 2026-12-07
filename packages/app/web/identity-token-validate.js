/**
 * Identity sessions: validate a resource access token the owner's tab got
 * from MSAL before the portal seals it into a handoff.
 *
 * The profile (identityTokenProfile) is the configured tenant and its issuers,
 * the full configured client id (both required settings with no default; a
 * missing one refuses with IDENTITY_TOKEN_PROFILE_UNCONFIGURED), the public ADO
 * audience, exactly the scope set ["vso.code", "vso.work"] (no superset), and integer exp/nbf with no
 * skew (nbf required; a future nbf or iat is refused). The owner is checked by
 * matching the token's tid+oid against the authenticated Entra portal
 * principal's explicit oid and tid (no sub fallback) and the immutable session
 * binding; a missing claim or any mismatch fails closed. Checks, in order:
 * not-a-jwt, signature, tenant, audience, client, app-only, owner, scope,
 * expired. Refusals carry code IDENTITY_TOKEN_INVALID, status 400, a fixed
 * message and a reason; they never echo the token or its claims.
 */
import * as jose from "jose";
import { identityTokenProfile, checkDelegatedTokenClaims } from "pilotswarm-sdk";

export const IDENTITY_TOKEN_INVALID = "IDENTITY_TOKEN_INVALID";

const REASON_TEXT = {
    "not-a-jwt": "The token is not a JWT.",
    signature: "The token signature is not valid for the tenant's signing keys.",
    tenant: "The token was not issued by the expected tenant.",
    audience: "The token is not for the requested resource.",
    owner: "The token does not belong to the session owner.",
    scope: "The token does not carry exactly the approved scope.",
    expired: "The token is expired or not yet valid.",
    client: "The token was not issued to the approved application.",
    "app-only": "The token is an application token, not a delegated user token.",
    profile: "The token request does not match the approved profile.",
};

export function identityTokenInvalid(reason) {
    const key = Object.prototype.hasOwnProperty.call(REASON_TEXT, reason) ? reason : "profile";
    return Object.assign(new Error(`${IDENTITY_TOKEN_INVALID}: ${REASON_TEXT[key]}`), {
        code: IDENTITY_TOKEN_INVALID, status: 400, reason: key,
    });
}

/** The tenant's signing keys (Entra JWKS). Only the configured tenant. */
const jwksByTenant = new Map();
export function entraKeyResolver(tenantId = identityTokenProfile().tenantId) {
    let jwks = jwksByTenant.get(tenantId);
    if (!jwks) {
        jwks = jose.createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`));
        jwksByTenant.set(tenantId, jwks);
    }
    return jwks;
}

const isInt = (v) => typeof v === "number" && Number.isSafeInteger(v);

/**
 * @param {string} token
 * @param {{ resource: { key?: string, resource: string, audiences?: string[], scope: string },
 *           owner: { provider: string, subject: string },
 *           principal: { provider?: string, subject?: string, tenantId?: string } | null,
 *           keyResolver?: Function, now?: () => number,
 *           env?: Record<string, string | undefined> }} options
 * @returns {Promise<{ expiresAt: number }>}
 */
export async function validateIdentityToken(token, options = {}) {
    // Unconfigured tenant or client refuses before the token is read.
    const P = identityTokenProfile(options.env ?? process.env);
    const nowSeconds = Math.floor((options.now ? options.now() : Date.now()) / 1000);
    const resource = options.resource;
    const owner = options.owner;
    const principal = options.principal;

    if (typeof token !== "string" || token.length > 16_384 || token.split(".").length !== 3) throw identityTokenInvalid("not-a-jwt");
    let header;
    try {
        header = jose.decodeProtectedHeader(token);
    } catch {
        throw identityTokenInvalid("not-a-jwt");
    }
    if (header?.alg !== "RS256") throw identityTokenInvalid("signature");

    // The request must be the fixed ADO profile; configuration cannot widen it.
    if (!resource || resource.resource !== P.adoResource || resource.scope !== P.adoScope) throw identityTokenInvalid("profile");

    // Only the owner's Entra identity, signed in to this portal in the configured tenant, can hand over a token.
    if (owner?.provider !== "entra" || typeof owner?.subject !== "string" || !owner.subject) throw identityTokenInvalid("owner");
    // The sign-in must carry explicit oid and tid claims; `sub` is never a substitute.
    if (
        principal?.provider !== "entra"
        || typeof principal?.oid !== "string" || !principal.oid
        || principal?.tid !== P.tenantId
        || principal?.subject !== principal.oid
        || principal?.tenantId !== principal.tid
        || principal.oid !== owner.subject
    ) {
        throw identityTokenInvalid("owner");
    }

    let claims;
    try {
        const keyResolver = options.keyResolver ?? entraKeyResolver(P.tenantId);
        const { payload } = await jose.compactVerify(token, keyResolver, { algorithms: ["RS256"] });
        claims = JSON.parse(new TextDecoder().decode(payload));
    } catch {
        throw identityTokenInvalid("signature");
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw identityTokenInvalid("not-a-jwt");

    if (claims.tid !== P.tenantId || !P.issuers.includes(claims.iss)) throw identityTokenInvalid("tenant");

    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (aud.length !== 1 || !P.adoAudiences.includes(aud[0])) throw identityTokenInvalid("audience");

    const client = claims.azp ?? claims.appid;
    if (client !== P.clientId || (claims.azp != null && claims.appid != null && claims.azp !== claims.appid)) {
        throw identityTokenInvalid("client");
    }

    // The same delegated-claim check the broker applies on every handoff and cache hit: any roles claim refuses.
    try {
        checkDelegatedTokenClaims(claims);
    } catch {
        throw identityTokenInvalid("app-only");
    }
    if (typeof claims.scp !== "string" || !claims.scp.trim()) throw identityTokenInvalid("app-only");

    if (typeof claims.oid !== "string" || claims.oid !== owner.subject || claims.oid !== principal.oid || claims.tid !== principal.tid) {
        throw identityTokenInvalid("owner");
    }

    const scopes = claims.scp.split(" ").filter(Boolean);
    if (scopes.length !== P.adoScopes.length || !P.adoScopes.every((s) => scopes.includes(s))) throw identityTokenInvalid("scope");

    // No early tolerance: a token that is not yet valid is refused, never held for later dispatch.
    if (!isInt(claims.exp) || !isInt(claims.nbf)) throw identityTokenInvalid("expired");
    if (claims.exp <= nowSeconds || claims.nbf > nowSeconds || claims.nbf >= claims.exp) throw identityTokenInvalid("expired");
    if (claims.iat != null && (!isInt(claims.iat) || claims.iat > nowSeconds)) throw identityTokenInvalid("expired");

    return { expiresAt: claims.exp * 1000 };
}
