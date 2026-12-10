/**
 * Identity sessions: the portal's delegated credential providers.
 *
 * The portal registers the same built-in providers as the worker, plus what only the portal can do: accept the
 * value the owner's tab obtained (the Entra provider validates it as a signed access token for the signed-in
 * owner) and check the provider's settings against the portal's own sign-in settings.
 */
import {
    createDelegatedCredentialRegistry,
    createEntraDelegatedCredentialProvider,
    registerBuiltinDelegatedCredentialProviders,
    IDENTITY_CREDENTIAL_PROVIDERS_ENV,
    ENTRA_PROVIDER_ID,
    bearerCredential,
    IdentitySessionError,
} from "pilotswarm-sdk";
import { validateIdentityToken } from "./identity-token-validate.js";

export const IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH = "IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH";

function createPortalEntraProvider() {
    return createEntraDelegatedCredentialProvider({
        // options: { resource, principal, keyResolver?, now?, env? } from the submit route.
        async acceptHandoff(_target, browserValue, owner, options = {}) {
            const { expiresAt } = await validateIdentityToken(browserValue, {
                resource: options.resource, owner, principal: options.principal ?? null,
                keyResolver: options.keyResolver, now: options.now, env: options.env,
            });
            return { issuer: "", subject: owner.subject, expiresAt, credential: bearerCredential(browserValue) };
        },
    });
}

/** Per provider: the portal's sign-in settings must agree with the provider's settings. */
const PORTAL_SETTINGS_CHECKS = Object.freeze({
    // The portal's Entra sign-in tenant must be the token tenant.
    entra(profile, env) {
        const portalTenant = String(env?.PORTAL_AUTH_ENTRA_TENANT_ID ?? "").trim().toLowerCase();
        if (!portalTenant || portalTenant !== profile?.tenantId) {
            throw new IdentitySessionError("tenant", IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH, 503);
        }
    },
});

/**
 * After the complete token configuration holds: every configured provider's settings agree with the portal's
 * sign-in. A provider the portal has no check for refuses: the portal cannot accept its handoffs.
 */
export function assertPortalCredentialSettings(config, env) {
    for (const [id, settings] of Object.entries(config?.providers ?? {})) {
        const check = Object.prototype.hasOwnProperty.call(PORTAL_SETTINGS_CHECKS, id) ? PORTAL_SETTINGS_CHECKS[id] : null;
        if (!check) throw new IdentitySessionError("provider", IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH, 503);
        check(settings, env);
    }
}

/**
 * A registry with the portal's selected providers (PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS, as on the worker).
 * When Entra is selected, the portal's own Entra provider replaces the worker's built-in one.
 */
export function createPortalDelegatedCredentialProviders(env = process.env) {
    const registry = createDelegatedCredentialRegistry();
    const raw = env[IDENTITY_CREDENTIAL_PROVIDERS_ENV];
    const entraSelected = raw === undefined || raw.split(",").some((id) => id.trim() === ENTRA_PROVIDER_ID);
    if (entraSelected) registry.register(createPortalEntraProvider());
    return registerBuiltinDelegatedCredentialProviders(registry, env);
}
