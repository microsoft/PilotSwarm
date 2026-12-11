/**
 * Identity sessions: the Entra delegated credential provider.
 *
 * Everything that depends on Entra lives here: the tenant and client settings and the issuers they imply, the
 * `<resource>/.default` request, the delegated-token claim check, the Bearer header and the `oid` subject.
 *
 * A user token is accepted only when it matches all of: the configured tenant and its issuers, the full
 * configured client id, an audience of the configured resource it was requested for (the browser asks for
 * `<resource>/.default`), no application-token claims (roles, idtyp app), and strict integer exp/nbf with no
 * skew. There is no scope allow-list or deny-list: the app registration's tenant consent decides the token's
 * scopes. The owner is checked by a match of the token tid+oid against the authenticated portal principal and
 * the immutable identity-session binding. The tenant and client are deployment settings with no defaults.
 *
 * Validating a browser token needs a JWKS client, which the SDK does not ship: the portal injects
 * `acceptHandoff`. Without one, this provider refuses every handoff.
 */
import { IdentitySessionError } from "../identity-sessions.js";
import {
    IDENTITY_TOKEN_CLAIMS_REFUSED,
    IDENTITY_TOKEN_PROFILE_MISMATCH,
    IDENTITY_TOKEN_PROFILE_UNCONFIGURED,
    credentialUnsupported,
    requireSynchronousPolicyResult,
    type CredentialOwner,
    type CredentialTarget,
    type DelegatedCredential,
    type DelegatedCredentialProvider,
    type LegacyCredentialTarget,
    type ResolvedCredentialTarget,
    type ValidatedCredential,
} from "../identity-credential-provider.js";

export const ENTRA_PROVIDER_ID = "entra";

export const IDENTITY_TOKEN_TENANT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_TENANT_ID";
export const IDENTITY_TOKEN_CLIENT_ID_ENV = "PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID";

export { IDENTITY_TOKEN_PROFILE_MISMATCH, IDENTITY_TOKEN_PROFILE_UNCONFIGURED, IDENTITY_TOKEN_CLAIMS_REFUSED };
const IDENTITY_TOKEN_RESOURCE_INVALID = "IDENTITY_TOKEN_RESOURCE_INVALID";

/** No early tolerance: a future nbf or iat is refused. */
const CLOCK_SKEW_SECONDS = 0;
/** A cached token this close to expiry is renewed. */
const RENEW_WINDOW_SECONDS = 10 * 60;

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

function claimsRefused(reason: string): never {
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

/**
 * Refuse anything but a plain claims object of a delegated user token: an application token (an `idtyp` of
 * "app" or any `roles` claim, null and [] included) is refused. Scopes are not checked: consent decides them.
 */
export function checkDelegatedTokenClaims(claims: unknown): Record<string, unknown> {
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) claimsRefused("malformed");
    const c = claims as Record<string, unknown>;
    if (c.idtyp === "app" || Object.prototype.hasOwnProperty.call(c, "roles")) claimsRefused("app-only");
    return c;
}

/** The owner subject Entra issues for a user: the object id. It must not change, or sessions lose their owner. */
export function entraSubjectOf(claims: unknown): string {
    const c = claims && typeof claims === "object" ? claims as Record<string, unknown> : {};
    return typeof c.oid === "string" ? c.oid : "";
}

function invalidTarget(message: string): IdentitySessionError {
    return new IdentitySessionError(message, IDENTITY_TOKEN_RESOURCE_INVALID, 500);
}

/**
 * One configured Entra target: its resource (application ID URI or GUID) and the audiences the portal accepts.
 * The browser always asks for `<resource>/.default`; a target cannot name its own scopes.
 */
export function resolveEntraTarget(key: string, value: Record<string, unknown>): ResolvedCredentialTarget {
    const resource = String(value.resource ?? "").trim().replace(/\/+$/u, "");
    if (!resource) throw invalidTarget(`Identity token resource "${key}" needs a resource.`);
    if (!/^[A-Za-z0-9][A-Za-z0-9:/._-]{0,240}$/.test(resource) || /\/\.default$/i.test(resource)) {
        throw invalidTarget(`Identity token resource "${key}" has a resource that is not valid.`);
    }
    const scope = `${resource}/.default`;
    if (value.scope != null && String(value.scope).trim() !== scope) {
        throw invalidTarget(`Identity token resource "${key}" cannot name its scopes; the browser asks for ${scope}.`);
    }
    const audiences = Array.isArray(value.audiences) && value.audiences.length
        ? value.audiences.map((a) => String(a)).filter(Boolean)
        : [resource];
    return { resource, scope, audiences, request: { resource, scope } };
}

export interface EntraProviderOptions {
    /** The portal's token validator (JWKS, tenant, client, audience, times, owner). Without one, handoffs refuse. */
    acceptHandoff?: NonNullable<DelegatedCredentialProvider["portal"]>["acceptHandoff"];
    /** Extra settings checks on top of the profile (the portal adds its sign-in tenant). */
    checkConfig?: (env: Env, profile: IdentityTokenProfile) => void;
    /** Portal-only settings check, separate from the worker's deployment profile. */
    checkPortalSettings?: (env: Env, profile: IdentityTokenProfile) => void;
}

function audienceKey(value: unknown): string {
    return typeof value === "string" ? value.trim().replace(/\/+$/u, "").toLowerCase() : "";
}

/** A settings check returns nothing or throws; a promise or an explicit false is a refusal, never ignored. */
function checkedPolicy(result: unknown): void {
    if (requireSynchronousPolicyResult(result) === false) throw unconfigured();
}

export function createEntraDelegatedCredentialProvider(options: EntraProviderOptions = {}): DelegatedCredentialProvider {
    const accept = options.acceptHandoff;
    const extraConfig = options.checkConfig;
    const checkPortalSettings = options.checkPortalSettings;
    return Object.freeze({
        id: ENTRA_PROVIDER_ID,
        delegated: true as const,
        resolveTarget: resolveEntraTarget,
        checkConfig(env: Env) {
            const profile = identityTokenProfile(env);
            if (extraConfig) checkedPolicy(extraConfig(env, profile));
            return profile;
        },
        credentialKinds: Object.freeze(["bearer"]),
        // Rows from before providers existed were Entra bearer tokens; each is used only for the target its token names.
        admitLegacyBearer(credential: DelegatedCredential, target: LegacyCredentialTarget) {
            const token = credential?.token;
            if (credential?.kind !== "bearer" || typeof token !== "string" || !token) throw credentialUnsupported();
            const claims = checkDelegatedTokenClaims(identityTokenClaimsOf(token));
            const named = new Set([target?.resource, ...(target?.audiences ?? [])].map(audienceKey).filter(Boolean));
            const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
            if (!aud.some((value) => typeof value === "string" && named.has(audienceKey(value)))) throw credentialUnsupported();
        },
        browser: Object.freeze({
            displayName: "Microsoft",
            revokeUrl: "https://github.com/microsoft/PilotSwarm/blob/main/docs/identity-sessions-emergency-revocation.md",
            passRequest: false,
        }),
        portal: Object.freeze({
            checkSettings(profile: IdentityTokenProfile, env: Env) {
                if (!accept) throw unconfigured();
                if (checkPortalSettings) checkedPolicy(checkPortalSettings(env, profile));
            },
            acceptHandoff: async (
                target: CredentialTarget,
                browserValue: string,
                owner: CredentialOwner,
                opts?: Record<string, unknown>,
            ): Promise<ValidatedCredential> => {
                if (!accept) throw unconfigured();
                return accept(target, browserValue, owner, opts);
            },
        }),
        recheck(stored: ValidatedCredential) {
            const token = stored?.credential?.token;
            if (stored?.credential?.kind !== "bearer" || typeof token !== "string" || !token) throw credentialUnsupported();
            checkDelegatedTokenClaims(identityTokenClaimsOf(token));
        },
        async apply(req: Request, cred: DelegatedCredential, _target: CredentialTarget): Promise<Request> {
            if (cred?.kind !== "bearer" || typeof cred.token !== "string" || !cred.token) throw credentialUnsupported();
            const headers = new Headers(req.headers);
            headers.set("authorization", `Bearer ${cred.token}`);
            return new Request(req, { headers });
        },
        redactionPatterns: Object.freeze([
            /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
            /\bBearer\s+[^\s"',;]+/gi,
        ]) as readonly RegExp[],
        renewWindowSeconds: RENEW_WINDOW_SECONDS,
    });
}
