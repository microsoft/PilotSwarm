import { buildCopilotV2SessionModelConfig } from "../../dist/copilot-client.js";
import { resolveCopilotSdkVersion } from "../../dist/copilot-sdk-version.js";

/**
 * Format BYOK/CAPI session options for the currently active Copilot SDK version
 * (`resolveCopilotSdkVersion()`), so tests using `createCopilotClient` pass
 * identically under both default `v1` (1.0.112 / proto 3) and `--copilot-sdk-v2`
 * (1.0.119 / proto 4).
 */
export function activeCopilotSdkVersion(explicit) {
    return resolveCopilotSdkVersion({ explicit });
}

export function expectedCopilotRuntimeStatus(sdkVersion = activeCopilotSdkVersion()) {
    return sdkVersion === "v2"
        ? { version: "1.0.119", protocolVersion: 4 }
        : { version: "1.0.112", protocolVersion: 3 };
}

export function copilotSessionOptionsForTest(opts = {}, sdkVersion = activeCopilotSdkVersion()) {
    const {
        model,
        providerId,
        provider,
        reasoningEffort,
        contextTier,
        modelCapabilities,
        isResume,
        githubToken,
        onPermissionRequest = () => ({ kind: "approve-once" }),
        ...rest
    } = opts;

    if (sdkVersion === "v2") {
        const routing = buildCopilotV2SessionModelConfig({
            model,
            providerId,
            provider,
            reasoningEffort,
            contextTier,
            modelCapabilities,
            isResume,
            githubToken,
        });
        return {
            ...(routing.model ? { model: routing.model } : {}),
            github: routing.github,
            ...(routing.inference ? { inference: routing.inference } : {}),
            onPermissionRequest,
            ...rest,
        };
    }

    return {
        ...(model ? { model } : {}),
        ...(provider ? { provider } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(contextTier ? { contextTier } : {}),
        ...(modelCapabilities ? { modelCapabilities } : {}),
        onPermissionRequest,
        ...rest,
    };
}
