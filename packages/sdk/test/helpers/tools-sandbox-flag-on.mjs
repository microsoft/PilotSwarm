/**
 * A real feature flag cache in which "Tool sandboxes" is on for everybody, for a SessionManager without a
 * worker or a database: `manager.setFeatureFlagCache(await toolSandboxesOn())`.
 */
import { FeatureFlagCache } from "../../dist/feature-flag-cache.js";
import { FEATURE_FLAGS, TOOLS_SANDBOX_FEATURE as featureKey } from "../../dist/feature-flags.js";

export async function toolSandboxesOn() {
    const cache = new FeatureFlagCache({
        revisions: async () => [{ featureKey, revision: "1" }],
        snapshot: async () => ({
            definitions: [{ featureKey, ...FEATURE_FLAGS[featureKey], revision: "1" }],
            settings: [{ featureKey, scope: "cluster", userId: null, enabled: true, allowUserOverride: true, revision: "1" }],
        }),
    });
    await cache.pollRevisionsAndRefresh();
    return cache;
}
