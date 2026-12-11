/**
 * Identity sessions: the delegated credential providers this package ships, and their registration.
 */
import {
    delegatedCredentialProviders,
    unknownProvider,
    type DelegatedCredentialProvider,
    type DelegatedCredentialRegistry,
} from "../identity-credential-provider.js";
import { identityFlagOn } from "../identity-sessions.js";
import { createEntraDelegatedCredentialProvider, ENTRA_PROVIDER_ID } from "./entra.js";

/** Comma-separated provider ids this process loads. Unset: every built-in provider loads. */
export const IDENTITY_CREDENTIAL_PROVIDERS_ENV = "PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS";

const BUILTIN_PROVIDERS: Readonly<Record<string, () => DelegatedCredentialProvider>> = Object.freeze({
    [ENTRA_PROVIDER_ID]: () => createEntraDelegatedCredentialProvider(),
});

/**
 * Register the selected built-in providers that are not registered yet; a host may register its own first.
 * A selected id that is neither registered nor built in refuses (IDENTITY_TOKEN_PROVIDER_UNKNOWN), as does an
 * empty selection.
 */
export function registerBuiltinDelegatedCredentialProviders(
    registry: DelegatedCredentialRegistry = delegatedCredentialProviders,
    env: Record<string, string | undefined> = process.env,
): DelegatedCredentialRegistry {
    const raw = env[IDENTITY_CREDENTIAL_PROVIDERS_ENV];
    const selected = raw === undefined
        ? Object.keys(BUILTIN_PROVIDERS)
        : raw.split(",").map((id) => id.trim()).filter(Boolean);
    if (selected.length === 0) throw unknownProvider();
    for (const id of selected) {
        if (registry.has(id)) continue;
        const create = Object.hasOwn(BUILTIN_PROVIDERS, id) ? BUILTIN_PROVIDERS[id] : undefined;
        if (!create) throw unknownProvider();
        registry.register(create());
    }
    return registry;
}

/** Startup parses provider selection only after the deployment enables identity sessions. */
export function registerBuiltinDelegatedCredentialProvidersForStartup(
    registry: DelegatedCredentialRegistry = delegatedCredentialProviders,
    env: Record<string, string | undefined> = process.env,
): DelegatedCredentialRegistry {
    return identityFlagOn(env) ? registerBuiltinDelegatedCredentialProviders(registry, env) : registry;
}

export * from "./entra.js";
