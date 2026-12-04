import fs from "node:fs";
import path from "node:path";
import type { CopilotSdkMajor } from "./copilot-client.js";

/** The feature flag that puts new sessions on Copilot SDK 2. */
export const COPILOT_SDK_V2_FEATURE = "copilot.sdk_v2";

/**
 * The worker's cap on Copilot SDK 2 (`PILOTSWARM_COPILOT_SDK_V2`):
 * - `off` (default): new sessions use SDK 1 whatever the flag says.
 * - `flag`: the `copilot.sdk_v2` feature flag decides for each new session.
 * - `force`: new sessions use SDK 2 whatever the flag says.
 *
 * `off` is the default because nothing routes a turn away from a worker that
 * has only SDK 1: the operator sets `flag` or `force` only after every worker
 * that can take turns runs a build with both SDKs.
 *
 * A session keeps the SDK it was created on in every mode, so `off` does not
 * move an SDK 2 session back to SDK 1.
 */
export type CopilotSdkV2Setting = "off" | "flag" | "force";

export function resolveCopilotSdkV2(value: unknown = process.env.PILOTSWARM_COPILOT_SDK_V2): CopilotSdkV2Setting {
    if (value == null || value === "") return "off";
    if (value === "off" || value === "flag" || value === "force") return value;
    throw new Error("copilotSdkV2 / PILOTSWARM_COPILOT_SDK_V2 must be off, flag or force");
}

/** The SDK for a new session under the worker setting and the session owner's flag decision. */
export function newSessionCopilotSdk(setting: CopilotSdkV2Setting, flagEnabled: boolean): CopilotSdkMajor {
    if (setting === "force") return 2;
    if (setting === "off") return 1;
    return flagEnabled ? 2 : 1;
}

/** The SDK for work outside a session (model listing) under the worker setting. */
export function workerCopilotSdk(setting: CopilotSdkV2Setting): CopilotSdkMajor {
    return setting === "force" ? 2 : 1;
}

/**
 * The SDK of transcript generation `epoch` from the session's claim. No
 * claim, or a claim for an older generation, means the generation was
 * created without one (before the upgrade, or by a worker without this
 * code): SDK 1. A claim for a newer generation means this attempt is stale.
 */
export function claimedCopilotSdk(claim: { sdk: 1 | 2; epoch: number } | null | undefined, epoch: number, sessionId: string): CopilotSdkMajor {
    if (!claim || claim.epoch < epoch) return 1;
    if (claim.epoch > epoch) {
        throw new Error(`Session ${sessionId} runs transcript generation ${claim.epoch}; this turn is for generation ${epoch} and is stale.`);
    }
    return claim.sdk;
}

/**
 * The marker an SDK 2 session's own state carries: the SDK and transcript
 * generation that wrote it. It travels with the session's snapshots, so a
 * worker can check the state it resumes. SDK 1 state has no marker, exactly
 * as before SDK 2 existed.
 */
export const COPILOT_SDK_MARKER_FILE = ".ps-copilot-sdk";

/**
 * Saved state whose Copilot SDK is unknown or another SDK's. It is never
 * resumed and never replaced by a create; the turn fails instead.
 */
export class CopilotSdkStateError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CopilotSdkStateError";
    }
}

/**
 * The SDK marker of a session's state: null when the state has none (state
 * from before the marker: SDK 1). An unreadable or invalid marker throws:
 * the SDK that wrote the state is unknown, so it must not be guessed.
 */
export function readCopilotSdkMarker(sessionDir: string): { sdk: CopilotSdkMajor; epoch: number } | null {
    let raw: string;
    try {
        raw = fs.readFileSync(path.join(sessionDir, COPILOT_SDK_MARKER_FILE), "utf8");
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw new CopilotSdkStateError(`The Copilot SDK marker in ${sessionDir} could not be read: ${(error as Error)?.message ?? error}`);
    }
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if ((parsed?.sdk !== 1 && parsed?.sdk !== 2) || !Number.isSafeInteger(parsed?.epoch) || parsed.epoch < 0) {
        throw new CopilotSdkStateError(`The Copilot SDK marker in ${sessionDir} is not valid.`);
    }
    return { sdk: parsed.sdk, epoch: parsed.epoch };
}

export function writeCopilotSdkMarker(sessionDir: string, sdk: CopilotSdkMajor, epoch: number): void {
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, COPILOT_SDK_MARKER_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ sdk, epoch }));
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * Whether every registered worker can run SDK 2 sessions: each reports
 * `copilotSdkV2Capability` in its feature-flag state, which only workers with
 * both SDKs do. A worker without it would resume an SDK 2 session on SDK 1.
 *
 * Every row counts, however old its last heartbeat: a worker whose heartbeat
 * fails may still take turns. The registry drops a row after an hour of
 * silence. This is a guard, not a routing fence; see PILOTSWARM_COPILOT_SDK_V2.
 */
export function copilotSdkFleetReady(
    workers: ReadonlyArray<{ workerNodeId: string; state?: Record<string, unknown> | null }>,
): { ready: boolean; blocking: string[] } {
    const blocking: string[] = [];
    for (const worker of workers) {
        const capability = (worker.state?.["feature-flags"] as { copilotSdkV2Capability?: unknown } | undefined)?.copilotSdkV2Capability;
        if (capability !== "off" && capability !== "flag" && capability !== "force") blocking.push(worker.workerNodeId);
    }
    return { ready: blocking.length === 0, blocking };
}
