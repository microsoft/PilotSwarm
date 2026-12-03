/**
 * The Linux OOM killer's preference for the Copilot runtime (issue 441).
 *
 * The kernel kills the process with the highest score: its memory use plus `oom_score_adj` / 1000 of the memory
 * limit. A worker's node process is usually the largest, so it is usually the one killed, and every session on the
 * worker drops. Since #329 a killed runtime is replaced and its turns retry, so a deployment may ask for the runtime
 * to be the victim instead. Processes the runtime starts after the write, including its tools, inherit the score.
 *
 * The setting is a victim preference, never an exemption: -1000 (OOM-immune) is refused, a value below the worker's
 * own score is not written, and when the worker cannot read its own score only 0 or more is written.
 *
 * @internal
 */
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";

/** -1000 makes a process OOM-immune, so the lowest accepted value is -999. */
export const OOM_SCORE_ADJ_MIN = -999;
export const OOM_SCORE_ADJ_MAX = 1000;

/** A whole number from -999 to 1000, or undefined. A string may carry surrounding spaces. */
export function parseOomScoreAdj(raw: unknown): number | undefined {
    const value = typeof raw === "number" ? raw
        : typeof raw === "string" && /^\s*-?\d+\s*$/.test(raw) ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isInteger(value) || value < OOM_SCORE_ADJ_MIN || value > OOM_SCORE_ADJ_MAX) return undefined;
    return value === 0 ? 0 : value;
}

export interface OomScoreHost {
    platform: NodeJS.Platform;
    selfPid: number;
    read(path: string): string;
    /** Write to an existing file, never creating or truncating one. */
    write(path: string, data: string): void;
    warn(message: string): void;
}

/** @internal Write `data` to a file that must already exist (a `/proc` file); never creates or truncates one. */
export function writeExistingFile(path: string, data: string): void {
    const fd = openSync(path, constants.O_WRONLY);
    try {
        writeSync(fd, data);
    } finally {
        closeSync(fd);
    }
}

function defaultOomScoreHost(): OomScoreHost {
    return {
        platform: process.platform,
        selfPid: process.pid,
        read: (path) => readFileSync(path, "utf8"),
        write: writeExistingFile,
        warn: (message) => console.warn(message),
    };
}

/**
 * Whether `/proc` shows this process's own PID namespace, so that `/proc/<pid>` names the process this worker
 * spawned. `NStgid` lists the process's pid from the namespace of the `/proc` mount inward: exactly one entry, equal
 * to our pid, means the mount is ours. A `/proc` from another namespace either lists more entries or has no
 * `/proc/self` for us at all.
 */
export function procIsOwnPidNamespace(host: OomScoreHost): boolean {
    const match = /^NStgid:[ \t]*(.*)$/m.exec(host.read("/proc/self/status"));
    if (!match) return false;
    const ids = match[1].trim().split(/\s+/);
    return ids.length === 1 && ids[0] === String(host.selfPid);
}

/** This process's own oom_score_adj, or undefined when it cannot be read (not Linux, or no readable `/proc`). */
export function readOwnOomScoreAdj(host: OomScoreHost = defaultOomScoreHost()): number | undefined {
    if (host.platform !== "linux") return undefined;
    try {
        const text = host.read("/proc/self/oom_score_adj").trim();
        const value = /^-?\d+$/.test(text) ? Number(text) : Number.NaN;
        return Number.isInteger(value) && value >= -1000 && value <= 1000 ? value : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The startup warning when `configured` gives the runtime no preference over the worker, or undefined. `own` is the
 * worker's score from readOwnOomScoreAdj.
 */
export function oomScorePreferenceWarning(configured: number, own: number | undefined): string | undefined {
    if (own === undefined || configured > own) return undefined;
    return `[PilotSwarmWorker] copilotRuntimeOomScoreAdj ${configured} is ${configured === own ? "equal to" : "below"} `
        + `this worker's own oom_score_adj ${own}: ${configured === own
            ? "Copilot runtimes get no preference as OOM victims."
            : "it is not written, so Copilot runtimes keep the worker's score."}`;
}

/** @internal `String(value)`, or a placeholder when that throws (an object without a prototype, for example). */
export function printable(value: unknown): string {
    try {
        return String(value);
    } catch {
        return `unprintable ${typeof value}`;
    }
}

/** @internal A thrown value's message; never throws. */
export function errorMessage(error: unknown): string {
    try {
        return error instanceof Error ? printable(error.message) : printable(error);
    } catch {
        return `unprintable ${typeof error}`;
    }
}

/** A failure's string `code` when it has one, so repeats group by code, else its message; never throws. */
function errorReason(error: unknown): string {
    try {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === "string") return code;
    } catch { /* fall through to the message */ }
    return errorMessage(error);
}

/**
 * Writes the configured score to each runtime this worker starts. Repeated failures with the same reason are counted
 * and logged at the 1st, 10th, 100th, ... occurrence, so a persistent failure does not log once per spawn.
 */
export class RuntimeOomScoreSetter {
    private readonly failures = new Map<string, number>();

    constructor(private readonly host: OomScoreHost = defaultOomScoreHost()) {}

    /**
     * Write `value` to `/proc/<pid>/oom_score_adj` of a runtime this worker started. Linux only, and never this
     * process. Returns whether the kernel took the value; otherwise the runtime keeps the score it inherited.
     */
    set(pid: unknown, value: unknown): boolean {
        if (this.host.platform !== "linux") return false;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === this.host.selfPid) return false;
        const score = parseOomScoreAdj(value);
        if (score === undefined) return this.fail("INVALID", `invalid value ${printable(value)}`, pid);
        let ownNamespace: boolean;
        try {
            ownNamespace = procIsOwnPidNamespace(this.host);
        } catch {
            ownNamespace = false;
        }
        if (!ownNamespace) return this.fail("PID_NAMESPACE", "/proc is not this worker's PID namespace", pid, score);
        const own = readOwnOomScoreAdj(this.host);
        if (own === undefined ? score < 0 : score < own) {
            return this.fail("BELOW_WORKER", own === undefined
                ? "the worker's own score is unreadable, so only values of 0 or more are written"
                : `it is below the worker's own score ${own}`, pid, score);
        }
        try {
            this.host.write(`/proc/${pid}/oom_score_adj`, String(score));
            return true;
        } catch (error: unknown) {
            const reason = errorReason(error);
            return this.fail(reason, reason, pid, score);
        }
    }

    private fail(key: string, reason: string, pid: number, score?: number): false {
        const count = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, count);
        let power = count;
        while (power % 10 === 0) power /= 10;
        if (power === 1) {
            this.host.warn(`[SessionManager] did not set oom_score_adj${score === undefined ? "" : ` ${score}`} on Copilot `
                + `runtime pid ${pid} (${reason}); it keeps its current score.${count > 1 ? ` Seen ${count} times.` : ""}`);
        }
        return false;
    }
}
