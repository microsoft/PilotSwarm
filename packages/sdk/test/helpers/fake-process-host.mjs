/**
 * An in-memory process table for process-tree.ts (its ProcessHost), so the
 * kill rules run the same on every platform. Starts are epoch milliseconds,
 * as `ps` gives them. A SIGKILL removes the process; `-pgid` removes its
 * whole group, as the kernel does.
 *
 * Opt-in modes (issue 385), all off by default:
 *   - `lingerOnKill`: a killed process stays listed and running until
 *     `host.reap()`, as one whose exit has not completed yet.
 *   - `unknown`: pids whose row cannot be read: `read` gives null, and a
 *     snapshot leaves them out and is marked `partial`.
 *   - `hidden`: pids this process may not read (a /proc that hides them):
 *     `read` gives null, and a snapshot leaves them out without a mark.
 *   - `unknownReads`: pids whose `read` gives null while snapshots list them.
 *   - `killError`: pid -> error code; a signal to that pid throws it and the
 *     process stays. A group signal spares such members, and throws the code
 *     only when no other member was signalled.
 *   - `onKill(target, host)`: called after each signal took effect.
 * Each set is also on the host (`host.unknown`, ...) to change mid-test.
 */
export function fakeProcessHost({
    platform = "linux", selfPid = 1000, freshReads = true, processes = [], now,
    lingerOnKill = false, unknown = [], hidden = [], unknownReads = [], killError = [], onKill,
} = {}) {
    const table = new Map();
    const kills = [];
    const lingering = new Set();
    let clock = 0;
    const add = (entry) => {
        const pgid = entry.pgid ?? entry.pid;
        table.set(entry.pid, {
            ppid: 1, pgid, zombie: false, start: 0, ...entry,
            sid: platform === "linux" ? (entry.sid ?? pgid) : undefined,
        });
    };
    for (const entry of processes) add(entry);
    const copy = (info) => (info ? { ...info } : undefined);
    const failure = (code, target) => Object.assign(new Error(`kill ${code} ${target}`), { code });
    const host = {
        platform,
        selfPid,
        freshReads,
        snapshots: 0,
        snapshot() {
            host.snapshots++;
            const rows = new Map();
            for (const [pid, info] of table) {
                if (host.unknown.has(pid)) rows.partial = true;
                else if (!host.hidden.has(pid)) rows.set(pid, { ...info });
            }
            return rows;
        },
        read: (pid) => (host.unknown.has(pid) || host.hidden.has(pid) || host.unknownReads.has(pid) ? null : copy(table.get(pid))),
        exists: (pid) => table.has(pid),
        startEpochMs: (info) => (Number.isFinite(info.start) ? info.start : undefined),
        kill(target, signal) {
            const listed = target < 0
                ? [...table.values()].filter((info) => info.pgid === -target)
                : [table.get(target)].filter(Boolean);
            const victims = listed.filter((info) => !host.killError.has(info.pid));
            if (victims.length === 0) {
                const spared = listed.find((info) => host.killError.has(info.pid));
                throw failure(spared ? host.killError.get(spared.pid) : "ESRCH", target);
            }
            if (signal === 0) return;
            kills.push(target);
            for (const victim of victims) {
                if (lingerOnKill) lingering.add(victim.pid);
                else table.delete(victim.pid);
            }
            host.onKill?.(target, host);
        },
        now: now ?? (() => clock),
        // Test controls.
        table,
        kills,
        add,
        remove: (pid) => { lingering.delete(pid); return table.delete(pid); },
        setClock: (ms) => { clock = ms; },
        reap: () => { for (const pid of lingering) table.delete(pid); lingering.clear(); },
        unknown: new Set(unknown),
        hidden: new Set(hidden),
        unknownReads: new Set(unknownReads),
        killError: new Map(killError),
        onKill,
    };
    return host;
}

/**
 * A session's background tasks as ManagedSession.cancelBackgroundTasks reads
 * them, on a fake process host. `cancel(task)` answers one cancel (default:
 * end the shell's process and confirm). A shell task is listed while its
 * process lives, as the CLI lists it while its pid runs.
 */
export function fakeTaskSession(host, tasks, cancel) {
    const calls = [];
    const listed = () => tasks.filter((task) => task.type !== "shell" || host.table.has(task.pid));
    return {
        calls,
        processHost: host,
        copilotSession: {
            rpc: {
                tasks: {
                    list: async () => {
                        calls.push("list");
                        return { tasks: listed().map((task) => ({ status: "running", ...task })) };
                    },
                    cancel: async ({ id }) => {
                        calls.push(`cancel:${id}`);
                        const task = tasks.find((candidate) => candidate.id === id);
                        if (cancel) return cancel(task);
                        host.remove(task.pid);
                        return { cancelled: true };
                    },
                },
            },
        },
    };
}
