import type { FeatureDecision, FeatureOwner, ResolveOptions } from "./feature-flags.js";

/** Code-owned feature key selecting @microsoft/copilot-sdk 2.x side-by-side with 1.x. */
export const COPILOT_SDK_V2_FEATURE = "copilot.sdk_v2" as const;

export type CopilotSdkVersion = "v1" | "v2";

export interface CopilotSdkFeatureCacheLike {
    resolve(key: string, owner?: FeatureOwner | null, options?: ResolveOptions): FeatureDecision;
}

export interface ResolveCopilotSdkVersionOptions {
    /** Explicit per-call override (highest precedence). */
    explicit?: CopilotSdkVersion | null;
    /** Environment map; defaults to `process.env`. */
    env?: Record<string, string | undefined>;
    /** Optional worker FeatureFlagCache for cluster/user flag lookup. */
    cache?: CopilotSdkFeatureCacheLike | null;
    /** Session owner used for per-user override resolution. */
    owner?: FeatureOwner | null;
    /** Ignore PILOTSWARM_COPILOT_SDK_V2 env override (used by feature-flag tests). */
    ignoreEnvOverride?: boolean;
}

/**
 * Parse `PILOTSWARM_COPILOT_SDK_V2` from an environment record.
 * Accepts `"1" | "true" | "v2"` -> `"v2"` and `"0" | "false" | "v1"` -> `"v1"`.
 * Anything else, including empty and the deploy scripts' `__PS_UNSET__`
 * sentinel, means no override: the flag decides.
 */
export function parseCopilotSdkVersionEnv(
    env: Record<string, string | undefined> = process.env,
): CopilotSdkVersion | undefined {
    const raw = env?.PILOTSWARM_COPILOT_SDK_V2;
    if (typeof raw !== "string") return undefined;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "v2") return "v2";
    if (normalized === "0" || normalized === "false" || normalized === "v1") return "v1";
    return undefined;
}

/**
 * Resolve which Copilot SDK runtime backend a session or one-shot helper uses:
 * 1. Explicit `explicit` (`"v1"` or `"v2"`)
 * 2. `PILOTSWARM_COPILOT_SDK_V2` env override (unless `ignoreEnvOverride === true`)
 * 3. `cache.resolve("copilot.sdk_v2", owner, { fallback: false })`
 * 4. Default `"v1"` (`@github/copilot-sdk@1.0.34`)
 */
export function resolveCopilotSdkVersion(options: ResolveCopilotSdkVersionOptions = {}): CopilotSdkVersion {
    if (options.explicit === "v1" || options.explicit === "v2") {
        return options.explicit;
    }
    if (options.ignoreEnvOverride !== true) {
        const fromEnv = parseCopilotSdkVersionEnv(options.env ?? process.env);
        if (fromEnv) return fromEnv;
    }
    if (options.cache) {
        const decision = options.cache.resolve(COPILOT_SDK_V2_FEATURE, options.owner ?? null, { fallback: false });
        return decision.enabled ? "v2" : "v1";
    }
    return "v1";
}
