/**
 * Fact-store helpers that build a fact store through the RESOLVED runtime
 * storage provider, so tests exercise the same provider the worker/client use.
 *
 * In baseline mode this is the default PgFactStore; under --with-horizondb it is
 * the HorizonDB enhanced fact store. The durable in-DB embedding loop is
 * intentionally stripped so direct test fact stores stay lean and offline —
 * these helpers are for CRUD/visibility assertions, not semantic search.
 */

import { getRuntimeStorageProvider, resolveStorageConfig } from "../../src/index.ts";
import { createFactSessionClassifier } from "../../src/identity-sessions.ts";

export async function createRuntimeFactStore(env) {
    const storage = resolveStorageConfig({
        options: {
            store: env.store,
            factsSchema: env.factsSchema,
        },
    });
    const runtime = { ...storage.runtime };
    delete runtime.embedding;
    const provider = getRuntimeStorageProvider(runtime.provider);
    const factStore = await provider.createFactStore(runtime);
    await factStore.initialize();
    classifyAllManaged(factStore);
    return factStore;
}

/**
 * Session rows are private until the catalog classifies the session as managed. These fixtures write for
 * sessions with no catalog row, so they stand in for the worker's catalog classifier.
 */
export function classifyAllManaged(factStore) {
    factStore.setSessionClassifier?.(async (ids) => new Map(ids.map((id) => [id, { mode: "managed", incarnation: `fixture:${id}` }])));
    return factStore;
}

/**
 * For fixtures whose sessions exist in the catalog: classify with the catalog's own incarnations, as the
 * worker does, so the management client and worker see the rows as the same incarnation.
 */
export function classifyFromCatalog(factStore, catalog) {
    factStore.setSessionClassifier?.(createFactSessionClassifier(catalog));
    return factStore;
}

export async function listRuntimeFactRows(factStore) {
    const result = await factStore.readFacts(
        { scope: "accessible", limit: 1000 },
        { unrestricted: true },
    );
    return result.facts
        .map((fact) => ({ key: fact.key, session_id: fact.sessionId, shared: fact.shared }))
        .sort((left, right) => {
            const keyCompare = left.key.localeCompare(right.key);
            if (keyCompare !== 0) return keyCompare;
            return String(left.session_id ?? "").localeCompare(String(right.session_id ?? ""));
        });
}
