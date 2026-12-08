/**
 * The one approved user-token profile.
 *
 * A user token is accepted only when it matches all of: the configured tenant
 * and its issuers, the full configured client id, an audience of the
 * configured resource it was requested for (the browser asks for
 * `<resource>/.default`), no application-token claims (roles, idtyp app), and
 * strict integer exp/nbf with no skew (a future nbf is refused). There is no
 * scope allow-list or deny-list: the app registration's tenant consent decides
 * the token's scopes, and a write-capable consent is accepted. The owner is checked by a match of the
 * token tid+oid against the authenticated portal principal and the immutable
 * identity-session binding; there is no oid allowlist. Where a token may be
 * sent is the calling tool's own policy, not the SDK's.
 *
 * The tenant and client are deployment settings with no defaults: a missing
 * or malformed value refuses with a fixed code.
 */
import { IdentitySessionError } from "./identity-sessions.js";

export const IDENTITY_TOKEN_TENANT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_TENANT_ID";
export const IDENTITY_TOKEN_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID";

export const IDENTITY_TOKEN_PROFILE_MISMATCH = "IDENTITY_TOKEN_PROFILE_MISMATCH";
export const IDENTITY_TOKEN_PROFILE_UNCONFIGURED = "IDENTITY_TOKEN_PROFILE_UNCONFIGURED";

/** No early tolerance: a future nbf or iat is refused. */
const CLOCK_SKEW_SECONDS = 0;

export interface IdentityTokenProfile {
    tenantId: string;
    clientId: string;
    issuers: readonly string[];
    clockSkewSeconds: number;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Env = Record<string, string | undefined>;

function unconfigured(): IdentitySessionError {
    return new IdentitySessionError(
        `${IDENTITY_TOKEN_PROFILE_UNCONFIGURED}: the identity token tenant and client are not configured.`,
        IDENTITY_TOKEN_PROFILE_UNCONFIGURED, 503);
}

/** A lowercase GUID setting, or null when missing or malformed (never normalized from another form). */
function guidSetting(env: Env, name: string): string | null {
    const value = String(env?.[name] ?? "").trim();
    return GUID.test(value) ? value : null;
}

/**
 * The profile from settings. Both the tenant and the client must be present lowercase GUIDs; anything else
 * refuses with IDENTITY_TOKEN_PROFILE_UNCONFIGURED. There is no default and no fallback.
 */
export function identityTokenProfile(env: Env = process.env): IdentityTokenProfile {
    const tenantId = guidSetting(env, IDENTITY_TOKEN_TENANT_ID_ENV);
    const clientId = guidSetting(env, IDENTITY_TOKEN_CLIENT_ID_ENV);
    if (!tenantId || !clientId) throw unconfigured();
    return Object.freeze({
        clockSkewSeconds: CLOCK_SKEW_SECONDS,
        tenantId,
        clientId,
        issuers: Object.freeze([
            `https://sts.windows.net/${tenantId}/`,
            `https://login.microsoftonline.com/${tenantId}/v2.0`,
        ]),
    });
}

