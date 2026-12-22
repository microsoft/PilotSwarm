/**
 * What a session may use, from the feature policy its bound identity declares in its registration (policy.features,
 * identity-registry.ts). The identity is resolved only by its stored exact name and provider pin (bindingOf); a session
 * whose identity does not resolve, or whose identity cannot be read, gets RESTRICTIVE_IDENTITY_FEATURES. No mode is read.
 */
import { identityRegistry, RESTRICTIVE_IDENTITY_FEATURES, type IdentityFeatures } from "./identity-registry.js";

/** A stored session identity as the catalog reports it: its exact registered name and its provider pin. */
export interface StoredIdentityRef {
    identity?: string | null;
    binding?: string | null;
}

function field(stored: unknown, key: "identity" | "binding"): unknown {
    if (!stored || typeof stored !== "object") return null;
    try {
        return (stored as Record<string, unknown>)[key];
    } catch {
        return null;
    }
}

/** The feature policy of a registered identity by its exact id; restrictive when the id is not registered. */
export function registeredIdentityFeatures(identityId: unknown): IdentityFeatures {
    if (typeof identityId !== "string" || !identityId) return RESTRICTIVE_IDENTITY_FEATURES;
    return identityRegistry().get(identityId)?.features ?? RESTRICTIVE_IDENTITY_FEATURES;
}

/**
 * The feature policy of a stored session identity: the registered identity its stored name binds under its stored pin
 * (SealedIdentityRegistry.bindingOf), else RESTRICTIVE_IDENTITY_FEATURES (unknown name, legacy or NULL pin, a pin of
 * another provider, no row).
 */
export function sessionIdentityFeatures(stored: StoredIdentityRef | null | undefined): IdentityFeatures {
    const registry = identityRegistry();
    const binding = registry.bindingOf(field(stored, "identity"), field(stored, "binding"));
    return binding ? registry.get(binding.id)?.features ?? RESTRICTIVE_IDENTITY_FEATURES : RESTRICTIVE_IDENTITY_FEATURES;
}

/** sessionIdentityFeatures of `sessionId` read from `catalog`; restrictive when the catalog cannot report it or the read fails. */
export async function catalogSessionFeatures(
    catalog: { getSessionIdentity?: (sessionId: string) => Promise<unknown> } | null | undefined,
    sessionId: string | null | undefined,
): Promise<IdentityFeatures> {
    if (!sessionId || typeof catalog?.getSessionIdentity !== "function") return RESTRICTIVE_IDENTITY_FEATURES;
    try {
        return sessionIdentityFeatures(await catalog.getSessionIdentity(sessionId) as StoredIdentityRef | null);
    } catch {
        return RESTRICTIVE_IDENTITY_FEATURES;
    }
}

/**
 * The features every owner-bound identity of this process's registry allows (each key the most restrictive value among
 * them), for a deployment-level view such as Run-as-me eligibility. Restrictive when none is registered.
 */
export function ownerBoundIdentitiesFeatures(): IdentityFeatures {
    const registry = identityRegistry();
    const all = registry.ids().map((id) => registry.get(id)).filter((identity) => identity?.ownerBound).map((identity) => identity!.features);
    if (all.length === 0) return RESTRICTIVE_IDENTITY_FEATURES;
    return Object.freeze({
        workflows: all.every((f) => f.workflows),
        canvas: all.every((f) => f.canvas),
        canvasScripts: all.every((f) => f.canvasScripts),
        canvasKv: all.every((f) => f.canvasKv),
        canvasApps: all.every((f) => f.canvasApps),
        facts: all.every((f) => f.facts === "on") ? "on" : "off",
    });
}

/** The ids of registered identities whose sessions run canvas scripts (an explicit canvasScripts: true, or the implicit default). */
export function canvasScriptIdentityIds(): string[] {
    const registry = identityRegistry();
    return registry.ids().filter((id) => registry.get(id)?.features.canvasScripts === true);
}
