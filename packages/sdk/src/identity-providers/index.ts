/**
 * Identity sessions: the delegated credential providers this package ships, and their registration.
 */
import {
    delegatedCredentialProviders,
    type DelegatedCredentialRegistry,
} from "../identity-credential-provider.js";
import { createEntraDelegatedCredentialProvider, ENTRA_PROVIDER_ID } from "./entra.js";

/** Register the built-in providers that are not registered yet; a host may register its own first. */
export function registerBuiltinDelegatedCredentialProviders(
    registry: DelegatedCredentialRegistry = delegatedCredentialProviders,
): DelegatedCredentialRegistry {
    if (!registry.has(ENTRA_PROVIDER_ID)) registry.register(createEntraDelegatedCredentialProvider());
    return registry;
}

export * from "./entra.js";
