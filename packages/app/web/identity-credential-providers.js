/**
 * Identity sessions: the portal's delegated credential providers.
 *
 * The portal registers the same built-in providers as the worker, plus what only the portal can do: accept the
 * value the owner's tab obtained (the Entra provider validates it as a signed access token for the signed-in
 * owner) and check the provider's settings against the portal's own sign-in settings.
 */
import {
    createDelegatedCredentialRegistry,
    registerBuiltinDelegatedCredentialProviders,
    IDENTITY_CREDENTIAL_PROVIDERS_ENV,
    ENTRA_PROVIDER_ID,
    IdentitySessionError,
    requireSynchronousPolicyResult,
} from "pilotswarm-sdk";
import { createPortalEntraProvider } from "./identity-providers/entra-portal.js";

export const IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED = "IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED";

/**
 * After the complete token configuration holds: every configured provider's settings agree with the portal's
 * sign-in. A provider the portal has no check for refuses: the portal cannot accept its handoffs.
 */
export function assertPortalCredentialSettings(config, env, registry) {
    const providers = registry ?? createPortalDelegatedCredentialProviders(env);
    for (const [id, settings] of Object.entries(config?.providers ?? {})) {
        const portal = providers.get(id)?.portal;
        if (!portal || typeof portal.acceptHandoff !== "function") {
            throw new IdentitySessionError(
                "Delegated credentials are not configured for this provider.",
                IDENTITY_TOKEN_PORTAL_PROVIDER_NOT_CONFIGURED,
                503,
            );
        }
        requireSynchronousPolicyResult(portal.checkSettings(settings, env));
    }
}

/**
 * A registry with the portal's selected providers (PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS, as on the worker).
 * When Entra is selected, the portal's own Entra provider replaces the worker's built-in one.
 */
export function createPortalDelegatedCredentialProviders(env = process.env, suppliedRegistry = null) {
    const registry = suppliedRegistry ?? createDelegatedCredentialRegistry();
    const raw = env[IDENTITY_CREDENTIAL_PROVIDERS_ENV];
    const entraSelected = raw !== undefined && raw.split(",").some((id) => id.trim() === ENTRA_PROVIDER_ID);
    if (entraSelected && !registry.has(ENTRA_PROVIDER_ID)) registry.register(createPortalEntraProvider());
    return registerBuiltinDelegatedCredentialProviders(registry, env);
}
