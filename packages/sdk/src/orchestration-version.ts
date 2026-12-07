/**
 * Shared durable-session orchestration version constants.
 *
 * The latest version is the canonical target for new starts and every
 * continue-as-new handoff. Frozen orchestration files keep their own
 * CURRENT_ORCHESTRATION_VERSION for replay/tracing, but must not hard-code
 * the latest target themselves.
 *
 * The compatibility floor documents the oldest orchestration input wire
 * format that the latest handler must continue to normalize while that
 * version remains registered in the repo.
 *
 * @internal
 */
export const DURABLE_SESSION_ORCHESTRATION_NAME = "durable-session-v2";
export const DURABLE_SESSION_LATEST_VERSION = "1.0.87";
export const DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION = "1.0.82";

export const DURABLE_SESSION_RETIRED_MIN_VERSION = "1.0.26";
export const DURABLE_SESSION_RETIRED_MAX_VERSION = "1.0.81";
export const DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH = "waldemort/archive-tui-and-legacy-orchestrations";
export const DURABLE_SESSION_LEGACY_ARCHIVE_URL =
    "https://github.com/microsoft/PilotSwarm/tree/waldemort/archive-tui-and-legacy-orchestrations";
export const DURABLE_SESSION_LEGACY_BUILD_DOC = "docs/developer/legacy-orchestration-build.md";
export const ORCHESTRATION_VERSION_RETIRED_CODE = "ORCHESTRATION_VERSION_RETIRED";

/**
 * Session workspaces: the first orchestration version that applies the
 * results of set_session_workspace and the spawn `workspace` parameter.
 */
export const WORKSPACE_ORCHESTRATION_MIN_VERSION = "1.0.80";

const SESSION_ORCHESTRATION_VERSION_RE = /^1\.0\.(0|[1-9]\d*)$/;

export function parseSessionOrchestrationPatch(version: string | null | undefined): number | null {
    if (typeof version !== "string") return null;
    const match = SESSION_ORCHESTRATION_VERSION_RE.exec(version);
    if (!match) return null;
    const patch = Number(match[1]);
    return Number.isSafeInteger(patch) && patch >= 0 ? patch : null;
}

/**
 * Returns true when `version` is a retired 1.0.N session orchestration below
 * the active compatibility floor (1.0.0..1.0.81, covering 1.0.26..1.0.81).
 */
export function isRetiredSessionOrchestrationVersion(version: string | null | undefined): boolean {
    const patch = parseSessionOrchestrationPatch(version);
    const floorPatch = parseSessionOrchestrationPatch(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION);
    if (patch === null || floorPatch === null) return false;
    return patch < floorPatch;
}

/**
 * Extracts the session orchestration version from a Duroxide InstanceInfo
 * record, returning null when the instance is missing or belongs to a
 * different orchestration name (for example a custom host or test stub).
 */
export function extractSessionOrchestrationVersion(
    info: { orchestrationName?: string | null; orchestrationVersion?: string | null } | null | undefined,
): string | null {
    if (!info || typeof info !== "object") return null;
    if (typeof info.orchestrationName === "string") {
        const name = info.orchestrationName.trim();
        if (name && name !== DURABLE_SESSION_ORCHESTRATION_NAME) return null;
    }
    const version = typeof info.orchestrationVersion === "string"
        ? info.orchestrationVersion.trim()
        : "";
    return version || null;
}

export type RetiredSessionOrchestrationError = Error & {
    code: typeof ORCHESTRATION_VERSION_RETIRED_CODE;
    statusCode: 409;
    status: 409;
    version: string;
    retiredRange: string;
    supportedRange: string;
    archiveBranch: string;
    archiveUrl: string;
    buildGuide: string;
    exposeDetails: true;
    details: {
        version: string;
        retiredRange: string;
        supportedRange: string;
        archiveBranch: string;
        archiveUrl: string;
        buildGuide: string;
        sessionId?: string;
        operation?: string;
    };
};

export function retiredSessionOrchestrationError(
    version: string,
    opts?: { sessionId?: string; operation?: string },
): RetiredSessionOrchestrationError {
    const floorPatch = parseSessionOrchestrationPatch(DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION) ?? 82;
    const minPatch = parseSessionOrchestrationPatch(DURABLE_SESSION_RETIRED_MIN_VERSION) ?? 26;
    const retiredMax = floorPatch > 0 ? `1.0.${floorPatch - 1}` : DURABLE_SESSION_RETIRED_MAX_VERSION;
    const retiredMin = floorPatch <= minPatch ? "1.0.0" : DURABLE_SESSION_RETIRED_MIN_VERSION;
    const retiredRange = floorPatch <= 0 ? "none" : `${retiredMin}..${retiredMax}`;
    const supportedRange = `${DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION}..${DURABLE_SESSION_LATEST_VERSION}`;
    const subject = opts?.sessionId
        ? `Session ${opts.sessionId.slice(0, 8)} uses retired orchestration version ${version}`
        : `Orchestration version ${version} is retired`;
    const opPrefix = opts?.operation ? `Cannot ${opts.operation}: ` : "";
    const message =
        `${opPrefix}${subject} (retired range ${retiredRange}; supported versions ${supportedRange}). ` +
        `Start a new session, or build a legacy-enabled worker from archive branch ` +
        `'${DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH}' (${DURABLE_SESSION_LEGACY_ARCHIVE_URL}) ` +
        `following ${DURABLE_SESSION_LEGACY_BUILD_DOC}.`;
    const details: RetiredSessionOrchestrationError["details"] = {
        version,
        retiredRange,
        supportedRange,
        archiveBranch: DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
        archiveUrl: DURABLE_SESSION_LEGACY_ARCHIVE_URL,
        buildGuide: DURABLE_SESSION_LEGACY_BUILD_DOC,
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.operation ? { operation: opts.operation } : {}),
    };
    return Object.assign(new Error(message), {
        code: ORCHESTRATION_VERSION_RETIRED_CODE as typeof ORCHESTRATION_VERSION_RETIRED_CODE,
        statusCode: 409 as const,
        status: 409 as const,
        version,
        retiredRange,
        supportedRange,
        archiveBranch: DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
        archiveUrl: DURABLE_SESSION_LEGACY_ARCHIVE_URL,
        buildGuide: DURABLE_SESSION_LEGACY_BUILD_DOC,
        exposeDetails: true as const,
        details,
    });
}
