import {
    registerBrowserDelegatedCredentialAdapter,
    markBrowserDelegatedCredentialAdapterUnavailable,
} from "pilotswarm/ui-core";

const importAdapterModule = (url) => import(/* @vite-ignore */ url);

/**
 * Load the deployment's browser credential adapters, keyed by provider. An adapter that fails to import, has no
 * default export function or collides with one already registered disables only that provider's delegated flow, and
 * that provider refuses instead of falling back to portal sign-in. Ordinary portal sign-in stays available and no raw
 * module error crosses the UI boundary.
 */
export async function loadBrowserDelegatedCredentialAdapters(adapters, importModule = importAdapterModule) {
    for (const [provider, url] of Object.entries(adapters || {})) {
        try {
            const module = await importModule(url);
            if (typeof module?.default !== "function") throw new Error("adapter module has no default export");
            registerBrowserDelegatedCredentialAdapter(provider, module.default);
        } catch {
            markBrowserDelegatedCredentialAdapterUnavailable(provider);
        }
    }
}
