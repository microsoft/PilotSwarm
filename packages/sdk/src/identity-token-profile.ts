/**
 * The one approved user-token profile.
 *
 * A user token is accepted only when it matches all of: the configured tenant
 * and its issuers, the full configured client id, the public Azure DevOps
 * audience, exactly the scope set ["vso.code", "vso.work"] (no subset, no
 * superset, never /.default), and strict integer exp/nbf with
 * no skew (a future nbf is refused). The owner is checked by a match of the
 * token tid+oid against the authenticated portal principal and the immutable
 * identity-session binding; there is no oid allowlist. ADO egress goes only to
 * https://dev.azure.com and the configured organization, read-only.
 *
 * The tenant, client and organization are deployment settings with no
 * defaults: a missing or malformed value refuses with a fixed code. The ADO
 * resource, audience, scope and origin are public constants, not settings.
 */
import { IdentitySessionError } from "./identity-sessions.js";

export const IDENTITY_TOKEN_TENANT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_TENANT_ID";
export const IDENTITY_TOKEN_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID";
export const IDENTITY_ADO_ORGANIZATION_ENV = "PILOTSWARM_IDENTITY_ADO_ORGANIZATION";

export const IDENTITY_TOKEN_PROFILE_MISMATCH = "IDENTITY_TOKEN_PROFILE_MISMATCH";
export const IDENTITY_TOKEN_PROFILE_UNCONFIGURED = "IDENTITY_TOKEN_PROFILE_UNCONFIGURED";
export const IDENTITY_ADO_ORGANIZATION_INVALID = "IDENTITY_ADO_ORGANIZATION_INVALID";

/** The public Azure DevOps resource (first-party app id) and its fixed profile. */
export const IDENTITY_ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
export const IDENTITY_ADO_PROFILE = Object.freeze({
    adoResource: IDENTITY_ADO_RESOURCE,
    adoAudiences: Object.freeze([IDENTITY_ADO_RESOURCE]),
    // Code read (repos, PRs) and work-item read (WIQL). Requested together, space-separated; the token must carry exactly these.
    adoScope: `${IDENTITY_ADO_RESOURCE}/vso.code ${IDENTITY_ADO_RESOURCE}/vso.work`,
    adoScopes: Object.freeze(["vso.code", "vso.work"]),
    adoOrigin: "https://dev.azure.com",
    // No early tolerance: a future nbf or iat is refused.
    clockSkewSeconds: 0,
});

export interface IdentityTokenProfile {
    tenantId: string;
    clientId: string;
    issuers: readonly string[];
    adoResource: string;
    adoAudiences: readonly string[];
    adoScope: string;
    adoScopes: readonly string[];
    adoOrigin: string;
    clockSkewSeconds: number;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORGANIZATION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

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
        ...IDENTITY_ADO_PROFILE,
        tenantId,
        clientId,
        issuers: Object.freeze([
            `https://sts.windows.net/${tenantId}/`,
            `https://login.microsoftonline.com/${tenantId}/v2.0`,
        ]),
    });
}

/**
 * The configured Azure DevOps organization (a bare organization name). Missing or malformed refuses with
 * IDENTITY_ADO_ORGANIZATION_INVALID; there is no default.
 */
export function identityAdoOrganization(env: Env = process.env): string {
    const value = String(env?.[IDENTITY_ADO_ORGANIZATION_ENV] ?? "").trim();
    if (!ORGANIZATION.test(value)) {
        throw new IdentitySessionError(
            `${IDENTITY_ADO_ORGANIZATION_INVALID}: the Azure DevOps organization is not configured.`,
            IDENTITY_ADO_ORGANIZATION_INVALID, 503);
    }
    return value;
}
