/**
 * The Linux OOM killer's preference for the Copilot runtime (issue 441).
 *
 * The kernel kills the process with the highest score: its memory use plus `oom_score_adj` / 1000 of the memory
 * limit. A worker's node process is usually the largest, so it is usually the one killed, and every session on the
 * worker drops. Since #329 a killed runtime is replaced and its turns retry, so a deployment may ask for the runtime
 * to be the victim instead. Its tools' processes inherit the score.
 *
 * @internal
 */
import { writeFileSync } from "node:fs";

export const OOM_SCORE_ADJ_MIN = -1000;
export const OOM_SCORE_ADJ_MAX = 1000;

/** A whole number from -1000 to 1000, or undefined. A string may carry surrounding spaces. */
export function parseOomScoreAdj(raw: unknown): number | undefined {
    const value = typeof raw === "number" ? raw
        : typeof raw === "string" && /^\s*-?\d+\s*$/.test(raw) ? Number(raw.trim())
            : Number.NaN;
    return Number.isInteger(value) && value >= OOM_SCORE_ADJ_MIN && value <= OOM_SCORE_ADJ_MAX ? value : undefined;
}

export interface OomScoreHost {
    platform: NodeJS.Platform;
    selfPid: number;
    write(path: string, data: string): void;
    warn(message: string): void;
}

function defaultOomScoreHost(): OomScoreHost {
    return {
        platform: process.platform,
        selfPid: process.pid,
        write: (path, data) => writeFileSync(path, data),
        warn: (message) => console.warn(message),
    };
}

/**
 * Write `value` to `/proc/<pid>/oom_score_adj` of a runtime this worker started. Linux only, and never this process.
 * Returns whether the kernel took the value. A failed write logs one warning and leaves the runtime's score as it
 * was: a value below the process's floor needs CAP_SYS_RESOURCE (EACCES), and a runtime that already exited has no
 * file (ENOENT).
 */
export function setRuntimeOomScoreAdj(pid: unknown, value: number, host: OomScoreHost = defaultOomScoreHost()): boolean {
    if (host.platform !== "linux") return false;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === host.selfPid) return false;
    try {
        host.write(`/proc/${pid}/oom_score_adj`, String(value));
        return true;
    } catch (error: unknown) {
        const code = (error as { code?: unknown } | null)?.code;
        const reason = typeof code === "string" ? code : error instanceof Error ? error.message : String(error);
        host.warn(`[SessionManager] could not set oom_score_adj ${value} on Copilot runtime pid ${pid} (${reason}); `
            + "it keeps its current score.");
        return false;
    }
}
