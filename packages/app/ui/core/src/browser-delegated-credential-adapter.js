const ADAPTERS = new Map();
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Register a browser adapter for one delegated credential provider.
 * `adapter(target, options)` receives the provider's opaque request object unchanged.
 */
export function registerBrowserDelegatedCredentialAdapter(providerId, adapter) {
    const id = String(providerId ?? "");
    if (!PROVIDER.test(id) || typeof adapter !== "function") {
        throw new Error("A browser delegated credential adapter needs a valid provider id and function.");
    }
    if (ADAPTERS.has(id)) throw new Error(`A browser delegated credential adapter for "${id}" is already registered.`);
    ADAPTERS.set(id, adapter);
    return adapter;
}

export function browserDelegatedCredentialAdapter(providerId) {
    return ADAPTERS.get(String(providerId ?? "")) ?? null;
}
