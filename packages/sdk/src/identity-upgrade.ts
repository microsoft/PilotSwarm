/**
 * The compatibility default of the one-time upgrade from main 0112 (CMS migration 0114).
 *
 * Rows written before identities existed ran on the worker's own credentials, shareable, with no owner binding, every
 * session feature on, the regular session (no restriction) and every tool run in the session's own ambient context. They
 * are bound once to the registry's default identity, and only when that default cannot give them more than that
 * (authority-equivalent or narrower):
 * - on the built-in ambient provider (pin "ambient"), not owner-bound, and sharing "allowed";
 * - its features and session policy are each the prior value or the narrower one (the registration schema admits no
 *   other value; this is checked again here);
 * - no declared tool or MCP method visible to it runs as another identity that is owner-bound or not on the ambient
 *   provider (main never ran a tool on anyone else's credentials).
 * A deployment without identity configuration has the implicit { default }, which qualifies. Otherwise the upgrade
 * stops before any row changes. Configuration changed after the upgrade applies to fresh and migrated default sessions
 * alike; it is never an upgrade-only grant.
 *
 * @module
 */

import {
    IDENTITY_ID_PATTERN, identityPinMatches, identityProviderKind, REGULAR_SESSION_POLICY, type EffectiveToolIdentityDeclaration,
    type SealedIdentityRegistry,
} from "./identity-registry.js";
import type { IdentityUpgradeDefault } from "./cms-migrations.js";

/** What a session had before identities existed: every feature on (the implicit default's features). */
export const PRIOR_SESSION_FEATURES = Object.freeze({
    workflows: true, canvas: true, canvasScripts: true, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on",
} as const);
const NARROWER_FEATURE: Readonly<Record<string, unknown>> = Object.freeze({
    workflows: false, canvas: false, canvasScripts: false, canvasActions: false, canvasKv: false, canvasApps: false, facts: "off",
});
const NARROWER_SESSION: Readonly<Record<string, unknown>> = Object.freeze({
    nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false, skills: "byName", workflowBinding: false,
    agents: "eligible",
});

/** The declared tools and MCP methods the upgrade checks (the process's own declarations, as the catalog passes them). */
export interface UpgradeToolDeclarations {
    readonly tools?: Iterable<EffectiveToolIdentityDeclaration>;
}

/** Keys whose value is neither the prior one nor the narrower one (each a field of `actual`). */
function widerKeys(actual: unknown, prior: Readonly<Record<string, unknown>>, narrower: Readonly<Record<string, unknown>>): string[] {
    if (!actual || typeof actual !== "object") return ["(unreadable)"];
    const record = actual as Record<string, unknown>;
    const keys = new Set([...Object.keys(prior), ...Object.keys(record)]);
    return [...keys].filter((key) => record[key] !== prior[key] && record[key] !== narrower[key]).sort();
}

export function identityUpgradeDefault(
    registry: Pick<SealedIdentityRegistry, "defaultIdentity"> & Partial<Pick<SealedIdentityRegistry, "get">>,
    declarations: UpgradeToolDeclarations = {},
): IdentityUpgradeDefault {
    let candidate: ReturnType<SealedIdentityRegistry["defaultIdentity"]> | null;
    try { candidate = registry.defaultIdentity(); } catch { candidate = null; }
    if (!candidate || typeof candidate.id !== "string" || !IDENTITY_ID_PATTERN.test(candidate.id)) {
        return { refused: "the registry has no default identity" };
    }
    // The provider object decides its kind (the built-in ambient provider itself), not a field beside it.
    const kind = identityProviderKind(candidate.provider);
    if (kind === "custom") return { refused: `the default identity ${candidate.id} uses a custom provider` };
    if (kind !== "ambient" || candidate.providerKind !== "ambient" || !identityPinMatches(candidate, "ambient")) {
        return { refused: `the default identity ${candidate.id} is not on the built-in ambient provider` };
    }
    if (candidate.ownerBound) return { refused: `the default identity ${candidate.id} is owner-bound` };
    if (candidate.sharing !== "allowed") return { refused: `the default identity ${candidate.id} is not shareable` };
    const features = widerKeys((candidate as { features?: unknown }).features ?? PRIOR_SESSION_FEATURES, PRIOR_SESSION_FEATURES, NARROWER_FEATURE);
    if (features.length) return { refused: `the default identity ${candidate.id} declares features wider than a session had before identities (${features.join(", ")})` };
    const session = widerKeys((candidate as { session?: unknown }).session ?? REGULAR_SESSION_POLICY, REGULAR_SESSION_POLICY, NARROWER_SESSION);
    if (session.length) return { refused: `the default identity ${candidate.id} declares a session policy wider than the regular session (${session.join(", ")})` };
    for (const row of declarations.tools ?? []) {
        if (!row?.visibleTo?.includes(candidate.id) || row.runAs?.kind !== "exact" || row.runAs.id === candidate.id) continue;
        const target = registry.get?.(row.runAs.id) ?? null;
        if (!target || target.ownerBound || target.providerKind !== "ambient") {
            return { refused: `the default identity ${candidate.id} can call ${row.binding} as ${row.runAs.id}, which is owner-bound or not on the ambient provider; a session never ran a tool on other credentials before identities` };
        }
    }
    return { identity: candidate.id };
}
