import { readFileSync } from "node:fs";

/**
 * True when `pid` runs nothing: it no longer exists, or it is a zombie (Z: terminated, waiting for its parent to
 * collect it) or dead (X). A running, sleeping, disk-waiting or stopped process is not gone. One check, no waiting.
 * process.kill(pid, 0) cannot tell: it succeeds on a zombie. Linux reads /proc; elsewhere it falls back to kill(pid, 0).
 */
export function processGone(pid) {
    let stat;
    try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        let procfs = true;
        try { readFileSync("/proc/self/stat", "utf8"); } catch { procfs = false; }
        if (procfs) return true;
        try { process.kill(pid, 0); return false; } catch { return true; }
    }
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    return state === "Z" || state === "X" || state === "x";
}

/** The process state letter from /proc/<pid>/stat, "gone" when the pid no longer exists, or "unknown" without /proc. */
export function processState(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    } catch (error) {
        return error?.code === "ENOENT" ? "gone" : "unknown";
    }
}

/**
 * Wait at most `timeoutMs` for `pid` to be gone (processGone). Resolves { gone, state }: `state` is the last /proc state
 * seen, for the failure message. A zombie is gone at once; a live process fails after the bound.
 */
export async function waitForProcessGone(pid, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (processGone(pid)) return { gone: true, state: processState(pid) };
        if (Date.now() >= deadline) return { gone: false, state: processState(pid) };
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}
