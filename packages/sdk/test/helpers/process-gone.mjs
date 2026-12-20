import { readFileSync } from "node:fs";

/** True when `pid` is gone. */
export function processGone(pid) {
    // The probe line 603 used before ZOMBIE-603: kill(pid, 0). It cannot tell a zombie from a live process.
    try { process.kill(pid, 0); return false; } catch { return true; }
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
