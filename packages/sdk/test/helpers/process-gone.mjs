import { readFileSync } from "node:fs";

/**
 * True when `pid` runs nothing. One check, no waiting; it never throws.
 *
 * The probe is chosen by platform. On Linux it reads /proc/<pid>/stat: a pid that no longer exists (ENOENT) is gone,
 * and so is a zombie (Z: terminated, waiting for its parent to collect it) or a dead process (X, x); a running,
 * sleeping, disk-waiting or stopped process is not gone. Any other /proc read error falls back to kill(pid, 0); it never
 * means gone by default. Elsewhere (Windows, macOS: no /proc) it uses kill(pid, 0) only: ESRCH is gone, success or
 * EPERM is alive. kill(pid, 0) alone cannot see a zombie: it succeeds on one.
 */
export function processGone(pid) {
    if (process.platform === "linux") {
        let stat;
        try {
            stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        } catch (error) {
            if (error?.code === "ENOENT") return true;
            return killProbeGone(pid);
        }
        const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        return state === "Z" || state === "X" || state === "x";
    }
    return killProbeGone(pid);
}

function killProbeGone(pid) {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return error?.code === "ESRCH";
    }
}

/** The process state letter from /proc/<pid>/stat on Linux, "gone" when the pid no longer exists, else "unknown". */
export function processState(pid) {
    if (process.platform !== "linux") return "unknown";
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    } catch (error) {
        return error?.code === "ENOENT" ? "gone" : "unknown";
    }
}

/**
 * Wait at most `timeoutMs` for `pid` to be gone (processGone). Resolves { gone, state }: `state` is the last /proc state
 * seen ("unknown" without /proc), for the failure message. A zombie is gone at once; a live process fails after the bound.
 */
export async function waitForProcessGone(pid, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (processGone(pid)) return { gone: true, state: processState(pid) };
        if (Date.now() >= deadline) return { gone: false, state: processState(pid) };
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}
