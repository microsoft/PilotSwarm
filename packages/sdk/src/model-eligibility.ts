/**
 * The model providers a session's owner may use: the one rule behind the session's model list, the picker, model
 * switches and the regeneration distiller's admission. It reads the session's own row and owner, never its logical
 * identity: changing only the identity (same owner, provider rows and grants) changes nothing here.
 *
 * @module
 * @internal
 */
import type { SessionCatalog } from "./cms.js";

/**
 * The provider names this session may use, or null when the catalog has no provider store (every configured provider).
 * An unknown session gets an empty set. A system session uses shared providers and those enabled for system use; any
 * other session the providers its owner may use. A lookup error throws.
 */
export async function eligibleModelProviderIds(catalog: SessionCatalog, sessionId: string): Promise<Set<string> | null> {
    const store = catalog.providers;
    if (!store) return null;
    const row = await catalog.getSession(sessionId).catch(() => null);
    if (!row) return new Set();
    if (row.isSystem) {
        const providers = await store.allCredentials();
        return new Set(providers
            .filter((provider) => provider.class === "shared" || provider.systemUseEnabled === true)
            .map((provider) => provider.name));
    }
    const actor = row.owner ? await store.lookupUserId(row.owner) : null;
    const providers = await store.listProviders(actor, false);
    return new Set(providers.filter((provider) => provider.usableByMe).map((provider) => provider.name));
}
