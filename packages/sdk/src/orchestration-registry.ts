import {
    DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION,
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_RETIRED_MIN_VERSION,
    parseSessionOrchestrationPatch,
    retiredSessionOrchestrationError,
} from "./orchestration-version.js";
import { durableSessionOrchestration_1_0_82 } from "./orchestration_1_0_82/index.js";
import { durableSessionOrchestration_1_0_83 } from "./orchestration_1_0_83/index.js";
import { durableSessionOrchestration_1_0_84 } from "./orchestration_1_0_84/index.js";
import { durableSessionOrchestration_1_0_85 } from "./orchestration_1_0_85/index.js";
import { durableSessionOrchestration_1_0_86 } from "./orchestration_1_0_86/index.js";
import { durableSessionOrchestration_1_0_87 } from "./orchestration_1_0_87/index.js";
import { durableSessionOrchestration_1_0_88 } from "./orchestration_1_0_88/index.js";
import { durableSessionOrchestration_1_0_89 } from "./orchestration_1_0_89/index.js";
import { durableSessionOrchestration_1_0_90 } from "./orchestration_1_0_90/index.js";
import { durableSessionOrchestration_1_0_91 } from "./orchestration/index.js";

export { DURABLE_SESSION_ORCHESTRATION_NAME, DURABLE_SESSION_LATEST_VERSION } from "./orchestration-version.js";

export const DURABLE_SESSION_ORCHESTRATION_REGISTRY: ReadonlyArray<{
    version: string;
    handler: any;
}> = [
    { version: "1.0.82", handler: durableSessionOrchestration_1_0_82 },
    { version: "1.0.83", handler: durableSessionOrchestration_1_0_83 },
    { version: "1.0.84", handler: durableSessionOrchestration_1_0_84 },
    { version: "1.0.85", handler: durableSessionOrchestration_1_0_85 },
    { version: "1.0.86", handler: durableSessionOrchestration_1_0_86 },
    { version: "1.0.87", handler: durableSessionOrchestration_1_0_87 },
    { version: "1.0.88", handler: durableSessionOrchestration_1_0_88 },
    { version: "1.0.89", handler: durableSessionOrchestration_1_0_89 },
    { version: "1.0.90", handler: durableSessionOrchestration_1_0_90 },
    { version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_91 },
];

export type RetiredSentinelObserver = (info: {
    version: string;
    sessionId?: string;
    error: ReturnType<typeof retiredSessionOrchestrationError>;
}) => void;

export function createRetiredOrchestrationSentinel(
    version: string,
    onTriggered?: RetiredSentinelObserver,
) {
    return function* retiredDurableSessionOrchestration(ctx: any, input: any): Generator<any, string, any> {
        const sessionId = typeof input?.sessionId === "string" && input.sessionId.trim()
            ? input.sessionId.trim()
            : undefined;
        const err = retiredSessionOrchestrationError(version, {
            ...(sessionId ? { sessionId } : {}),
            operation: "replay",
        });
        ctx?.traceInfo?.(
            `[orch] ${err.code} version=${version}${sessionId ? ` session=${sessionId}` : ""}`,
        );
        if (onTriggered) {
            try {
                onTriggered({ version, ...(sessionId ? { sessionId } : {}), error: err });
            } catch {
                // Never mask the retired error with an observer failure.
            }
        }
        throw err;
    };
}

function buildRetiredSentinels(): ReadonlyArray<{ version: string; handler: any }> {
    const active = new Set(DURABLE_SESSION_ORCHESTRATION_REGISTRY.map((entry) => entry.version));
    const minPatch = parseSessionOrchestrationPatch(DURABLE_SESSION_RETIRED_MIN_VERSION) ?? 26;
    const floorPatch = parseSessionOrchestrationPatch(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION) ?? 82;
    const sentinels: Array<{ version: string; handler: any }> = [];
    for (let patch = minPatch; patch < floorPatch; patch += 1) {
        const version = `1.0.${patch}`;
        if (active.has(version)) continue;
        sentinels.push({ version, handler: createRetiredOrchestrationSentinel(version) });
    }
    return sentinels;
}

/**
 * Fast-fail Duroxide sentinel handlers for retired orchestration versions
 * (1.0.26..1.0.81 by default). Registered on workers so any background timer,
 * cron wake, or queued message on a retired instance fails immediately on step
 * 0 with `ORCHESTRATION_VERSION_RETIRED` instead of spinning or logging an
 * unregistered-version error.
 */
export const DURABLE_SESSION_RETIRED_ORCHESTRATION_SENTINELS: ReadonlyArray<{
    version: string;
    handler: any;
}> = buildRetiredSentinels();
