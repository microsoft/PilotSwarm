const ADAPTERS = new Map();
const UNAVAILABLE = new Set();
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

/**
 * A provider whose configured adapter could not be loaded. Its targets are refused rather than handed to the
 * portal's own sign-in, which belongs to another provider's flow.
 */
export function markBrowserDelegatedCredentialAdapterUnavailable(providerId) {
    const id = String(providerId ?? "");
    if (PROVIDER.test(id)) UNAVAILABLE.add(id);
}

async function unavailableAdapter() {
    throw Object.assign(new Error("Sign-in for this service is not available on this portal"), { errorCode: "sign_in_unavailable" });
}

export function browserDelegatedCredentialAdapter(providerId) {
    const id = String(providerId ?? "");
    if (UNAVAILABLE.has(id)) return unavailableAdapter;
    return ADAPTERS.get(id) ?? null;
}
