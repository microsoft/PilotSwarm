/**
 * Identity sessions: validate a resource access token the owner's tab got
 * from MSAL before the portal seals it into a handoff.
 *
 * The profile (identityTokenProfile) is the configured tenant and its issuers,
 * the full configured client id (both required settings with no default; a
 * missing one refuses with IDENTITY_TOKEN_PROFILE_UNCONFIGURED), an audience
 * from the configured resource (the tab asked for `<resource>/.default`), and integer exp/nbf with no
 * skew (nbf required; a future nbf or iat is refused). There is no scope
 * allow-list or deny-list: the app registration's tenant consent decides what
 * the token carries, and a write-capable consent is accepted. Application
 * tokens (any roles claim, or idtyp app) are refused. The owner is checked by
 * matching the token's tid+oid against the authenticated Entra portal
 * principal's explicit oid and tid (no sub fallback) and the immutable session
 * binding; a missing claim or any mismatch fails closed. Checks, in order:
 * not-a-jwt, signature, profile, owner, tenant, audience, client, app-only,
 * expired. Refusals carry code IDENTITY_TOKEN_INVALID, status 400, a fixed
 * message and a reason; they never echo the token or its claims.
 *
 * The token is an access token for a downstream resource, so its signature is
 * the resource's to verify, not the portal's: Microsoft first-party resources
 * (Work IQ, Graph) sign with keys a client cannot verify against the tenant's
 * JWKS. The portal decodes the claims without verifying the signature and
 * still applies every claim check. A forged token can only name the
 * signed-in owner (the owner check above) and is refused by the resource.
 * The "signature" reason now covers only a header that is not RS256.
 */
import * as jose from "jose";
import {
    identityTokenProfile, checkDelegatedTokenClaims, createEntraDelegatedCredentialProvider,
    bearerCredential, IdentitySessionError,
} from "pilotswarm-sdk";

export const IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH = "IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH";

/** The Entra-owned portal half: tenant admission plus browser handoff validation. */
export function createPortalEntraProvider() {
    return createEntraDelegatedCredentialProvider({
        async acceptHandoff(_target, browserValue, owner, options = {}) {
            const { expiresAt } = await validateIdentityToken(browserValue, {
                resource: options.resource, owner, principal: options.principal ?? null,
                keyResolver: options.keyResolver, now: options.now, env: options.env,
            });
            return { issuer: "", subject: owner.subject, expiresAt, credential: bearerCredential(browserValue) };
        },
        checkPortalSettings(env, profile) {
            const portalTenant = String(env?.PORTAL_AUTH_ENTRA_TENANT_ID ?? "").trim().toLowerCase();
            if (!portalTenant || portalTenant !== profile?.tenantId) {
                throw new IdentitySessionError("tenant", IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH, 503);
            }
        },
    });
}

export const IDENTITY_TOKEN_INVALID = "IDENTITY_TOKEN_INVALID";

const REASON_TEXT = {
    "not-a-jwt": "The token is not a JWT.",
    signature: "The token signature is not valid for the tenant's signing keys.",
    tenant: "The token was not issued by the expected tenant.",
    audience: "The token is not for the requested resource.",
    owner: "The token does not belong to the session owner.",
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

function isConfiguredResource(resource) {
    if (!resource || typeof resource.resource !== "string" || !resource.resource) return false;
    if (resource.scope !== `${resource.resource}/.default`) return false;
    return Array.isArray(resource.audiences) && resource.audiences.length > 0
        && resource.audiences.every((a) => typeof a === "string" && a.length > 0);
}

/**
 * @param {string} token
 * @param {{ resource: { key?: string, resource: string, audiences: string[], scope: string },
 *           owner: { provider: string, subject: string },
 *           principal: { provider?: string, subject?: string, tenantId?: string } | null,
 *           keyResolver?: Function (unused: the resource verifies the signature), now?: () => number,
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

    // The request must be a configured resource asking for `<resource>/.default`, with the audiences it accepts.
    if (!isConfiguredResource(resource)) throw identityTokenInvalid("profile");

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
        claims = jose.decodeJwt(token);
    } catch {
        throw identityTokenInvalid("not-a-jwt");
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw identityTokenInvalid("not-a-jwt");

    if (claims.tid !== P.tenantId || !P.issuers.includes(claims.iss)) throw identityTokenInvalid("tenant");

    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (aud.length !== 1 || !resource.audiences.includes(aud[0])) throw identityTokenInvalid("audience");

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

    if (typeof claims.oid !== "string" || claims.oid !== owner.subject || claims.oid !== principal.oid || claims.tid !== principal.tid) {
        throw identityTokenInvalid("owner");
    }

    // No early tolerance: a token that is not yet valid is refused, never held for later dispatch.
    if (!isInt(claims.exp) || !isInt(claims.nbf)) throw identityTokenInvalid("expired");
    if (claims.exp <= nowSeconds || claims.nbf > nowSeconds || claims.nbf >= claims.exp) throw identityTokenInvalid("expired");
    if (claims.iat != null && (!isInt(claims.iat) || claims.iat > nowSeconds)) throw identityTokenInvalid("expired");

    return { expiresAt: claims.exp * 1000 };
}

const JWKS_CACHE_MS = 10 * 60_000;
const jwksJsonByUrl = new Map();

/** The tenant's JWKS document, cached 10 minutes and fetched with a time limit. */
async function fetchTenantJwks(url, timeoutMs) {
    const cached = jwksJsonByUrl.get(url);
    if (cached && Date.now() - cached.at < JWKS_CACHE_MS) return cached.jwks;
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`JWKS fetch returned HTTP ${response.status}`);
    const jwks = await response.json();
    jwksJsonByUrl.set(url, { at: Date.now(), jwks });
    return jwks;
}

const DIAG_HEADER = ["alg", "kid", "typ"];
const DIAG_CLAIMS = ["aud", "iss", "tid", "scp", "roles", "appid", "azp", "ver", "iat", "nbf", "exp"];

/**
 * Diagnostics for a token handoff, for the portal log only: selected header fields, whether a nonce header
 * is present, selected claims, the tenant JWKS URL, whether the header kid is in it, and the error a
 * signature check against it gives. Never the token, its signature or any other claim. It never throws and
 * does not decide anything: validateIdentityToken alone accepts or refuses.
 */
export async function identityTokenDiagnostics(token, options = {}) {
    const out = { header: null, nonce: null, claims: null, jwksUrl: null, kidFound: null, verifyError: null };
    try {
        if (typeof token !== "string" || token.length > 16_384 || token.split(".").length !== 3) {
            out.verifyError = "not a compact JWT";
            return out;
        }
        let header;
        try {
            header = jose.decodeProtectedHeader(token);
            out.header = Object.fromEntries(DIAG_HEADER.map((k) => [k, typeof header[k] === "string" ? header[k] : null]));
            out.nonce = Object.prototype.hasOwnProperty.call(header, "nonce");
        } catch (error) {
            out.verifyError = `header: ${error?.message ?? "unreadable"}`;
            return out;
        }
        try {
            const claims = jose.decodeJwt(token);
            out.claims = Object.fromEntries(DIAG_CLAIMS.map((k) => [k, claims[k] ?? null]));
        } catch (error) {
            out.verifyError = `claims: ${error?.message ?? "unreadable"}`;
        }
        let tenantId = null;
        try { tenantId = identityTokenProfile(options.env ?? process.env).tenantId; } catch { /* unconfigured */ }
        if (!tenantId) {
            out.verifyError ??= "no tenant configured";
            return out;
        }
        out.jwksUrl = `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
        const fetchJwks = options.fetchJwks ?? fetchTenantJwks;
        let jwks;
        try {
            jwks = await fetchJwks(out.jwksUrl, options.timeoutMs ?? 3_000);
        } catch (error) {
            out.verifyError = `jwks: ${error?.message ?? "fetch failed"}`;
            return out;
        }
        const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
        out.kidFound = typeof header.kid === "string" && keys.some((k) => k?.kid === header.kid);
        try {
            await jose.compactVerify(token, jose.createLocalJWKSet({ keys }), { algorithms: ["RS256"] });
        } catch (error) {
            out.verifyError = `${error?.code ?? "ERR"}: ${error?.message ?? "verify failed"}`;
        }
    } catch (error) {
        out.verifyError = `diagnostics: ${error?.message ?? "failed"}`;
    }
    return out;
}
