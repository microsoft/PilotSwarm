/**
 * Process helpers for stopping background shells the Copilot CLI will not
 * cancel (session workspaces, docs/proposals/session-workspaces.md 4.5).
 *
 * Verified on CLI 1.0.83:
 *   - after session.abort(), rpc.tasks.cancel answers { cancelled: false }
 *     for a detached shell, and the shell keeps running
 *   - the pid the CLI reports for a detached shell is not a process-group
 *     leader, so a group kill misses its children
 *   - after the process dies, the CLI still lists the task as running
 *
 *   - after a detached shell ended by itself, CLI 1.0.83 kept listing it as
 *     running with its pid, which the host may give to another process;
 *     CLI 1.0.112 reports it completed
 *
 * Verified on SDK 1.0.34 (Linux): the reported pid's parent is a wrapper
 * that leads a new session and process group, below the CLI process.
 * Neither CopilotClient.stop() nor the CLI's exit ends that session, and a
 * descendant that leaves the shell's tree (a daemon re-parented to init)
 * stays in it, so shellProcessScope and killShellProcessScopes stop it by its
 * session.
 *
 * The CLI runs on this host, so its pids are ours. These helpers read the
 * process table once per pass (/proc on Linux, one `ps -A` elsewhere) and
 * signal a numeric pid only while it still runs the process that was bound:
 * the same pid and the same start time, exactly as recorded, checked
 * synchronously right before the signal together with the caller's deadline.
 * When the start time cannot be read, nothing is signalled. A process this
 * process may not read (a /proc mounted to hide other users' processes) is
 * not found. A kill is confirmed only when every process it had to check was
 * signalled or proven gone. A killed process
 * is reaped by its parent, or by the init process once it is re-parented; in
 * a container whose PID 1 does not reap, it stays a zombie that holds only
 * its pid. On Windows these helpers signal nothing.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

/**
 * Kill every process of a process group (Workflow Simplified stage 2.4, PR 235 6e2a1fec: a script leads its own group, so
 * a process it started that left the tree, a daemon reparented to init, is still found). False when the group is gone or
 * cannot be signalled. POSIX only; false on Windows.
 */
export function killProcessGroup(pgid: unknown): boolean {
    if (process.platform === "win32" || typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
    try {
        process.kill(-pgid, "SIGKILL");
        return true;
    } catch {
        return false;
    }
}

/** True while the process exists (EPERM: it exists, under another user). */
export function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: any) {
        return error?.code === "EPERM";
    }
}

/** One process as the host lists it. */
export interface ProcessInfo {
    pid: number;
    ppid: number;
    pgid: number;
    /** Linux only: `ps` elsewhere gives no session id. */
    sid?: number;
    /** Ended and not yet reaped: it holds its pid but runs nothing. */
    zombie: boolean;
    /**
     * When it started, in the host's own unit: clock ticks after boot on Linux (exact), epoch milliseconds to the
     * second elsewhere. NaN when unreadable. Compare it only with a start read on the same host.
     */
    start: number;
}

/** A process bound by its pid and start time; a pid whose start differs now runs another process. */
export interface ProcessIdentity {
    pid: number;
    start: number;
}

/**
 * The host's process table. `partial` is set when a listed process could not be read, so a kill that used the table
 * cannot tell that it reached every process; a process hidden from this process is left out without it.
 */
export type ProcessTable = Map<number, ProcessInfo> & { partial?: boolean };
export type ProcessSnapshot = ReadonlyMap<number, ProcessInfo> & { readonly partial?: boolean };

/** The host's process table and signals. Injectable for tests; defaultProcessHost() is the real one. */
export interface ProcessHost {
    platform: NodeJS.Platform;
    selfPid: number;
    /**
     * True when read() is cheap (/proc). Every signal reads its target again first on every host; this only decides
     * whether taskProcessAlive reads a process it has no start time to compare with.
     */
    freshReads: boolean;
    /**
     * Every process, or undefined when the host cannot list them (always on Windows). No read starts after `deadline`
     * (host.now() ms): `ps` gives up at it, as when the read fails; /proc gives undefined when it passed before the
     * read, and otherwise finishes the file it is reading and marks the table partial when rows are left unread.
     */
    snapshot(deadline?: number): ProcessTable | undefined;
    /** The process now: its row, undefined when it is gone, null when it cannot be read (it may still run), as once `deadline` has passed. */
    read(pid: number, deadline?: number): ProcessInfo | undefined | null;
    exists(pid: number): boolean;
    /**
     * A start (ProcessInfo.start) in epoch milliseconds, or undefined when the host cannot tell. No read starts after
     * `deadline`: on Linux the boot time and tick rate are read once, so a conversion needing them then gives undefined.
     */
    startEpochMs(info: ProcessInfo, deadline?: number): number | undefined;
    /**
     * Reads what startEpochMs needs and has not read yet, unless `deadline` has passed. Code that converts starts
     * (taskProcessAlive, the shell binders) calls it before its read, so a read that ends at the deadline still
     * converts; a teardown or shutdown checks that each shell runs before it reads a table to bind them. A kill
     * compares raw starts and never calls it (#456 review). Hosts that need no reads leave it out.
     */
    warmStartClock?(deadline?: number): void;
    kill(target: number, signal: NodeJS.Signals | 0): void;
    now(): number;
}

/** AT_CLKTCK in the ELF auxiliary vector: the clock tick rate, which sysconf(_SC_CLK_TCK) gives. */
const AT_CLKTCK = 17;
/** @internal The auxiliary vector holds pairs of native words; these architectures' are 32-bit. */
export const AUXV_WORD_BYTES: 4 | 8 = ["arm", "ia32", "mips", "mipsel", "ppc", "s390"].includes(process.arch) ? 4 : 8;

/** @internal The clock ticks per second in an auxiliary vector (/proc/self/auxv), or undefined when it has none. */
export function auxvClockTicks(auxv: Uint8Array, wordBytes: 4 | 8 = AUXV_WORD_BYTES, littleEndian = os.endianness() === "LE"): number | undefined {
    const view = new DataView(auxv.buffer, auxv.byteOffset, auxv.byteLength);
    const word = (at: number) => (wordBytes === 8 ? Number(view.getBigUint64(at, littleEndian)) : view.getUint32(at, littleEndian));
    for (let at = 0; at + 2 * wordBytes <= auxv.byteLength; at += 2 * wordBytes) {
        const type = word(at);
        if (type === 0) break;
        if (type === AT_CLKTCK) {
            const ticks = word(at + wordBytes);
            return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : undefined;
        }
    }
    return undefined;
}

/**
 * @internal Converts a Linux process start (clock ticks after boot) to epoch milliseconds. The boot time (/proc/stat)
 * and the tick rate (/proc/self/auxv) are file reads, made once, and none starts once `deadline` (now() ms) has passed
 * (#456 review): a conversion that needs one then gives undefined. A boot time that cannot be read is read again next
 * time; a tick rate that cannot be read is taken as 100.
 */
export function linuxStartClock(readFile: (path: string) => Buffer = (path) => fs.readFileSync(path), now: () => number = () => Date.now()) {
    let bootSeconds: number | undefined;
    let ticksPerSecond: number | undefined;
    const ready = (deadline: number): boolean => {
        if (bootSeconds === undefined && now() < deadline) {
            try {
                const seconds = Number(/^btime (\d+)$/m.exec(readFile("/proc/stat").toString("utf8"))?.[1]);
                if (Number.isFinite(seconds) && seconds > 0) bootSeconds = seconds;
            } catch { /* unknown */ }
        }
        if (bootSeconds !== undefined && ticksPerSecond === undefined && now() < deadline) {
            try {
                ticksPerSecond = auxvClockTicks(readFile("/proc/self/auxv")) ?? 100;
            } catch {
                ticksPerSecond = 100;
            }
        }
        return bootSeconds !== undefined && ticksPerSecond !== undefined;
    };
    return {
        /** Read what is not read yet, unless `deadline` has passed. */
        warm(deadline = Number.POSITIVE_INFINITY): void { ready(deadline); },
        epochMs(start: number, deadline = Number.POSITIVE_INFINITY): number | undefined {
            if (!Number.isFinite(start) || !ready(deadline)) return undefined;
            return bootSeconds! * 1000 + Math.round((start / ticksPerSecond!) * 1000);
        },
    };
}

const linuxClock = linuxStartClock();

/** /proc/<pid>/stat: "pid (comm) state ppid pgrp session ... starttime"; comm may hold spaces and parens. */
function parseLinuxStat(pid: number, stat: string): ProcessInfo | undefined {
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const [ppid, pgid, sid, start] = [Number(fields[1]), Number(fields[2]), Number(fields[3]), Number(fields[19])];
    if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(sid)) return undefined;
    return { pid, ppid, pgid, sid, zombie: fields[0] === "Z" || fields[0] === "X", start: Number.isFinite(start) ? start : Number.NaN };
}

/** A /proc read: the row, or "gone" (no such process), "hidden" (this process may not read it) or "unknown". */
function readLinuxStat(pid: number): ProcessInfo | "gone" | "hidden" | "unknown" {
    let stat: string;
    try {
        stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error: any) {
        const code = error?.code;
        if (code === "ENOENT" || code === "ESRCH") return "gone";
        return code === "EACCES" || code === "EPERM" ? "hidden" : "unknown";
    }
    return parseLinuxStat(pid, stat) ?? "unknown";
}

function readLinuxProcess(pid: number): ProcessInfo | undefined | null {
    const read = readLinuxStat(pid);
    if (read === "gone") return undefined;
    return typeof read === "string" ? null : read;
}

const PS_FIELDS = "pid=,ppid=,pgid=,stat=,lstart=";

/** One `ps -o pid=,ppid=,pgid=,stat=,lstart=` line; lstart ("Tue Nov 24 21:41:58 2026") holds spaces. */
function parsePsLine(line: string): ProcessInfo | undefined {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) return undefined;
    const [pid, ppid, pgid] = parts.slice(0, 3).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) return undefined;
    const start = Date.parse(parts.slice(4).join(" "));
    return { pid, ppid, pgid, zombie: parts[3].startsWith("Z"), start: Number.isFinite(start) ? start : Number.NaN };
}

const PS_TIMEOUT_MS = 5_000;

/**
 * `ps` output; "" when ps exits 1 having listed nothing (for `-p`: no such process); undefined when ps failed, or when
 * `deadline` (Date.now() ms) passed before or while it ran.
 */
function runPs(args: string[], deadline = Number.POSITIVE_INFINITY): string | undefined {
    const left = deadline - Date.now();
    if (!(left > 0)) return undefined;
    const timeout = Math.min(PS_TIMEOUT_MS, Math.ceil(left));
    try {
        return execFileSync("ps", args, { encoding: "utf8", timeout, env: { ...process.env, LC_ALL: "C" } });
    } catch (error: any) {
        return error?.status === 1 && !String(error?.stdout ?? "").trim() ? "" : undefined;
    }
}

const signalOf = (target: number, signal: NodeJS.Signals | 0) => { process.kill(target, signal); };

const linuxHost: ProcessHost = {
    platform: "linux",
    get selfPid() { return process.pid; },
    freshReads: true,
    snapshot(deadline = Number.POSITIVE_INFINITY) {
        if (!(Date.now() < deadline)) return undefined;
        let entries: string[];
        try {
            entries = fs.readdirSync("/proc");
        } catch {
            return undefined;
        }
        const table: ProcessTable = new Map();
        for (const entry of entries) {
            if (!/^\d+$/.test(entry)) continue;
            // #385 (PR review): a kill's deadline. The rows not read leave the table partial, so the kill is not confirmed.
            if (!(Date.now() < deadline)) {
                table.partial = true;
                break;
            }
            const info = readLinuxStat(Number(entry));
            if (info === "unknown") table.partial = true;
            else if (typeof info !== "string") table.set(info.pid, info);
        }
        return table;
    },
    read(pid, deadline = Number.POSITIVE_INFINITY) {
        return Date.now() < deadline ? readLinuxProcess(pid) : null;
    },
    exists: processAlive,
    startEpochMs: (info, deadline) => linuxClock.epochMs(info.start, deadline),
    warmStartClock: (deadline) => linuxClock.warm(deadline),
    kill: signalOf,
    now: () => Date.now(),
};

const psHost: ProcessHost = {
    platform: process.platform,
    get selfPid() { return process.pid; },
    freshReads: false,
    snapshot(deadline) {
        const out = runPs(["-A", "-o", PS_FIELDS], deadline);
        if (!out?.trim()) return undefined;
        const table: ProcessTable = new Map();
        for (const line of out.split("\n")) {
            if (!line.trim()) continue;
            const info = parsePsLine(line);
            if (info) table.set(info.pid, info);
            else table.partial = true;
        }
        return table;
    },
    read(pid, deadline) {
        const out = runPs(["-o", PS_FIELDS, "-p", String(pid)], deadline);
        if (out === undefined) return null;
        return out.trim() ? parsePsLine(out) ?? null : undefined;
    },
    exists: processAlive,
    startEpochMs: (info) => (Number.isFinite(info.start) ? info.start : undefined),
    kill: signalOf,
    now: () => Date.now(),
};

const windowsHost: ProcessHost = {
    platform: "win32",
    get selfPid() { return process.pid; },
    freshReads: false,
    snapshot: () => undefined,
    read: () => null,
    exists: processAlive,
    startEpochMs: () => undefined,
    kill: signalOf,
    now: () => Date.now(),
};

// Chosen at load, so no call under a deadline probes /proc.
const hostProcessHost: ProcessHost = process.platform === "win32"
    ? windowsHost
    : fs.existsSync("/proc/self/stat") ? linuxHost : psHost;

/**
 * The host of a session whose Copilot runtime runs on another machine. A pid that runtime lists names one of its own
 * processes, never one here, so this host reads, lists and signals nothing: no process of this worker is ever selected
 * or killed for it. A task's own status stands for its process (exists), so the cancel still reaches that runtime.
 * No process there is this worker (selfPid 0, which no task has): a remote shell whose pid equals the worker's is a
 * running task of that runtime like any other.
 */
export const REMOTE_PROCESS_HOST: ProcessHost = Object.freeze({
    platform: process.platform,
    selfPid: 0,
    freshReads: false,
    snapshot: () => undefined,
    read: () => undefined,
    exists: () => true,
    startEpochMs: () => undefined,
    kill: () => {},
    now: () => Date.now(),
});

/** The real process table of this host: /proc on Linux, `ps` on other POSIX hosts, none on Windows. */
export function defaultProcessHost(): ProcessHost {
    return hostProcessHost;
}

/** One process as the host lists it now, or undefined when it is gone or the host cannot tell (always on Windows). */
export function readProcess(pid: number, host: ProcessHost = defaultProcessHost()): ProcessInfo | undefined {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    return host.read(pid) ?? undefined;
}

/**
 * When a process started, in epoch milliseconds, or undefined when this host
 * cannot tell. Linux: field 22 of /proc/<pid>/stat (clock ticks after boot)
 * plus the boot time from /proc/stat. Elsewhere: `ps -o lstart=`, to the
 * second.
 */
export function processStartTimeMs(pid: number): number | undefined {
    const host = defaultProcessHost();
    const info = readProcess(pid, host);
    return info ? host.startEpochMs(info) : undefined;
}

/**
 * A process's parent, process group and, on Linux, session. Undefined when it is gone or this host cannot tell
 * (always on Windows). Elsewhere `ps` gives no session id, so only the group is known.
 */
export function processIds(pid: number): { ppid: number; pgid: number; sid?: number } | undefined {
    const info = readProcess(pid);
    if (!info) return undefined;
    return info.sid === undefined ? { ppid: info.ppid, pgid: info.pgid } : { ppid: info.ppid, pgid: info.pgid, sid: info.sid };
}

/** How much later than its task a process may seem to start: the boot time and `ps` are in whole seconds. */
const START_TIME_SLACK_MS = 2_000;

function taskStartMs(startedAt: unknown): number {
    return typeof startedAt === "string" ? Date.parse(startedAt)
        : typeof startedAt === "number" ? startedAt : Number.NaN;
}

const signallable = (host: ProcessHost, pid: unknown): pid is number => host.platform !== "win32"
    && typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid !== host.selfPid;

/**
 * True while `pid` still runs the process a task started at `startedAt`.
 * CLI 1.0.83 keeps a detached shell's pid after the shell ends, and the host
 * may give that pid to another process later. A process that started after
 * the task is that other process. When either start time is unknown, a live
 * pid counts: this answers whether a task still runs (the busy check), and
 * never decides a signal; the kills bind the process by its exact start.
 * A zombie (ended, not yet reaped) does not run. With a `deadline`
 * (host.now() ms), no read starts after it, and a pid or start not read counts (#456).
 */
export function taskProcessAlive(pid: unknown, startedAt?: unknown, host: ProcessHost = defaultProcessHost(), deadline?: number): boolean {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === host.selfPid) return false;
    if (!host.exists(pid)) return false;
    const taskStart = taskStartMs(startedAt);
    if (Number.isFinite(taskStart)) host.warmStartClock?.(deadline);
    // /proc reads are cheap; `ps` runs only when a start time is to be compared.
    const info = host.freshReads || Number.isFinite(taskStart) ? host.read(pid, deadline) : undefined;
    if (info?.zombie) return false;
    if (!Number.isFinite(taskStart) || !info) return true;
    const processStart = host.startEpochMs(info, deadline);
    if (processStart === undefined) return true;
    return processStart <= taskStart + START_TIME_SLACK_MS;
}

/** True when `info` is the process its task started: it started no later than the task. False when either start is unknown. */
function startedByTask(host: ProcessHost, info: ProcessInfo, startedAt: unknown, deadline?: number): boolean {
    const taskStart = taskStartMs(startedAt);
    if (!Number.isFinite(taskStart)) return false;
    const processStart = host.startEpochMs(info, deadline);
    return processStart !== undefined && processStart <= taskStart + START_TIME_SLACK_MS;
}

/**
 * What signalProcess did. "skipped": nothing to signal, as the process is gone, ended, now another process, outside
 * the caller's scope, or already signalled by this kill. "failed": the process may still run, because its start or its
 * row could not be read, the deadline passed, or the signal failed.
 */
type SignalResult = "signalled" | "skipped" | "failed";

/**
 * SIGKILL `pid` only if it still runs the process recorded as `start` (and `belongs` to the caller's scope), and only
 * before `deadline`. The process is read again first (/proc, or `ps -p`), not taken from an earlier table, so a pid
 * that changed hands since is skipped. No read starts once the deadline has passed, and a `ps` read gives up at it.
 * Everything between that read and the signal is synchronous, so a caller that gave up (its deadline passed, also
 * while the read ran) never signals, and a pid cannot change hands between the read and the kill except by an exit in
 * that instant.
 * `signalled` holds the processes (pid:start) this kill signalled one by one; they are not signalled again.
 */
function signalProcess(
    host: ProcessHost, pid: number, start: number, deadline: number,
    belongs?: (info: ProcessInfo) => boolean, signalled?: Set<string>,
): SignalResult {
    if (!signallable(host, pid)) return "skipped";
    if (!Number.isFinite(start)) return "failed";
    const key = `${pid}:${start}`;
    if (signalled?.has(key)) return "skipped";
    if (!(host.now() < deadline)) return "failed";
    const info = host.read(pid, deadline);
    if (info === null || (info && !Number.isFinite(info.start))) return "failed";
    if (!info || info.zombie || info.start !== start || (belongs && !belongs(info))) return "skipped";
    if (!(host.now() < deadline)) return "failed";
    try {
        host.kill(pid, "SIGKILL");
    } catch (error: any) {
        return error?.code === "ESRCH" ? "skipped" : "failed";
    }
    signalled?.add(key);
    return "signalled";
}

export interface KillOptions {
    /** Absolute time (ms, host.now()) after which nothing is signalled. */
    deadline?: number;
    host?: ProcessHost;
}

/**
 * Whether a kill signalled anything, and whether every process it had to check was signalled or proven gone.
 * `unresolved`: the processes it could not read or signal, so a later kill can try them by identity.
 */
interface KillResult {
    killed: boolean;
    complete: boolean;
    unresolved: ProcessIdentity[];
}

/**
 * SIGKILL a process and every process below it. Returns true if any process
 * was killed. Never kills this process or pid 1. The root dies first, so a
 * loop cannot start new children; the listed children are then killed by
 * pid even after they are re-parented, each only while it still runs the
 * process listed. With `identity`, the root must still be that process
 * (same pid and start); without one, the process now holding the pid is
 * taken (a caller's own child, whose pid cannot be reused before it is
 * reaped). Signals nothing on Windows.
 */
export function killProcessTree(pid: unknown, opts: KillOptions & { identity?: ProcessIdentity; snapshot?: ProcessSnapshot } = {}): boolean {
    return killTree(pid, opts).killed;
}

/** Each process's children in `snapshot`, by parent pid. */
function childIndex(snapshot: ProcessSnapshot): Map<number, ProcessInfo[]> {
    const children = new Map<number, ProcessInfo[]>();
    for (const info of snapshot.values()) {
        const list = children.get(info.ppid);
        if (list) list.push(info);
        else children.set(info.ppid, [info]);
    }
    return children;
}

/**
 * killProcessTree, also telling whether the kill is complete: not when the table was partial or a target failed.
 * `index`: gives the index of `snapshot` (childIndex), so a caller that kills several trees from it builds it once.
 * `seen`: the pids a caller's earlier trees already walked; they are not walked or checked again.
 */
function killTree(
    pid: unknown,
    opts: KillOptions & {
        identity?: ProcessIdentity; snapshot?: ProcessSnapshot; signalled?: Set<string>;
        index?: (snapshot: ProcessSnapshot) => Map<number, ProcessInfo[]>; seen?: Set<number>;
    },
): KillResult {
    const host = opts.host ?? defaultProcessHost();
    if (!signallable(host, pid)) return { killed: false, complete: true, unresolved: [] };
    const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
    // The root, when it may still run unsignalled.
    const rootLeft = opts.identity ? [opts.identity] : [];
    if (!opts.snapshot && !(host.now() < deadline)) return { killed: false, complete: false, unresolved: rootLeft };
    const snapshot = opts.snapshot ?? host.snapshot(deadline);
    if (!snapshot) return { killed: false, complete: false, unresolved: rootLeft };
    const root = snapshot.get(pid);
    let complete = !snapshot.partial;
    if (!root || root.zombie) return { killed: false, complete, unresolved: complete ? [] : rootLeft };
    if (!Number.isFinite(root.start)) complete = false;
    if (opts.identity && (opts.identity.pid !== pid || !Number.isFinite(opts.identity.start) || !Number.isFinite(root.start))) {
        return { killed: false, complete: false, unresolved: rootLeft };
    }
    // The pid runs another process: the one recorded has ended.
    if (opts.identity && opts.identity.start !== root.start) return { killed: false, complete, unresolved: [] };
    const children = (opts.index ?? childIndex)(snapshot);
    const tree: ProcessInfo[] = [];
    const seen = opts.seen ?? new Set<number>();
    const walk = (current: ProcessInfo) => {
        if (seen.has(current.pid) || current.pid === host.selfPid || current.pid <= 1) return;
        seen.add(current.pid);
        tree.push(current);
        for (const child of children.get(current.pid) ?? []) walk(child);
    };
    walk(root);
    let killed = false;
    const unresolved: ProcessIdentity[] = [];
    for (const target of tree) {
        const result = signalProcess(host, target.pid, target.start, deadline, undefined, opts.signalled);
        if (result === "signalled") killed = true;
        else if (result === "failed") {
            complete = false;
            unresolved.push({ pid: target.pid, start: target.start });
        }
    }
    return { killed, complete, unresolved };
}

/** The session (Linux) or process group (elsewhere) a background shell runs in; see shellProcessScope. */
export interface ShellProcessScope {
    kind: "session" | "group";
    id: number;
    /** The leader when the scope was taken, so a later kill can tell that its id was not reused. Without it, nothing is killed. */
    leader?: ProcessIdentity;
}

/**
 * The session (Linux) or process group (elsewhere) of a running background shell, when that scope is the shell's
 * own: its leader is the shell or one of its ancestors, with at least one process (the CLI) between the leader and
 * this process. That keeps out this process's own session and group, the CLI's, anything above them, and a shell
 * whose CLI this process did not start. This process may be PID 1 (a container's only process). Undefined otherwise,
 * when either start time is unknown, as when it cannot be read by `deadline`, and on Windows.
 */
export function shellProcessScope(pid: unknown, startedAt?: unknown, opts: { host?: ProcessHost; snapshot?: ProcessSnapshot; deadline?: number } = {}): ShellProcessScope | undefined {
    const host = opts.host ?? defaultProcessHost();
    if (!signallable(host, pid)) return undefined;
    if (Number.isFinite(taskStartMs(startedAt))) host.warmStartClock?.(opts.deadline);
    const snapshot = opts.snapshot ?? host.snapshot(opts.deadline);
    const shell = snapshot?.get(pid);
    if (!snapshot || !shell || shell.zombie || !startedByTask(host, shell, startedAt, opts.deadline)) return undefined;
    const kind = shell.sid !== undefined ? "session" : "group";
    const id = shell.sid ?? shell.pgid;
    const own = snapshot.get(host.selfPid);
    if (!own || id <= 1 || id === host.selfPid || id === own.pgid || id === own.sid) return undefined;
    const chain: number[] = [];
    let current = pid;
    for (let depth = 0; depth < 64; depth++) {
        chain.push(current);
        if (current === host.selfPid || current <= 1) break;
        const info = snapshot.get(current);
        if (!info) return undefined;
        current = info.ppid;
    }
    const leaderAt = chain.indexOf(id);
    const selfAt = chain.indexOf(host.selfPid);
    if (leaderAt < 0 || selfAt < leaderAt + 2) return undefined;
    const leader = snapshot.get(id);
    if (!leader || leader.zombie || !Number.isFinite(leader.start)) return undefined;
    return { kind, id, leader: { pid: id, start: leader.start } };
}

/**
 * Bind a running background shell: its identity (pid and exact start), for a later kill of its tree, and its own
 * scope (shellProcessScope). Empty when the pid does not run a process its task started, when that cannot be told (as
 * when a start cannot be read by `deadline`), and on Windows.
 */
export function bindShellProcess(pid: unknown, startedAt: unknown, opts: { host?: ProcessHost; snapshot?: ProcessSnapshot; deadline?: number } = {}): { identity?: ProcessIdentity; scope?: ShellProcessScope } {
    const host = opts.host ?? defaultProcessHost();
    if (!signallable(host, pid)) return {};
    if (Number.isFinite(taskStartMs(startedAt))) host.warmStartClock?.(opts.deadline);
    const snapshot = opts.snapshot ?? host.snapshot(opts.deadline);
    const info = snapshot?.get(pid);
    if (!info || info.zombie || !Number.isFinite(info.start) || !startedByTask(host, info, startedAt, opts.deadline)) return {};
    return { identity: { pid, start: info.start }, scope: shellProcessScope(pid, startedAt, { host, snapshot, deadline: opts.deadline }) };
}

/**
 * SIGKILL what is left of each shell's scope (shellProcessScope): its process group, then every other process of the
 * scope one by one (on Linux, every process of its session, which reaches descendants that moved to a group of their
 * own). An id stays taken while any process of its group or session lives, so a remaining member belongs to the scope
 * that was taken. The one reuse to rule out is a scope that emptied and a new leader that took its id; then nothing is
 * killed, as for a scope without a recorded leader. One process-table read per pass serves every scope; each signal
 * reads its target again first. Returns, per scope, whether any process was signalled.
 */
export function killShellProcessScopes(scopes: ReadonlyArray<ShellProcessScope | undefined>, opts: KillOptions = {}): boolean[] {
    return killScopes(scopes, opts).signalled;
}

/**
 * killShellProcessScopes, also telling per scope whether the kill is complete. Every scope is incomplete when a
 * process-table read failed or was partial, or the deadline passed. A scope is incomplete when its leader could not be
 * read, its group signal failed, one of its members could not be signalled, or the last pass still found a new member.
 * A group signal proves nothing about any one member (it succeeds when any member got it), so each member is then
 * signalled by itself from a new table read; `signalled` holds the processes this kill already signalled one by one.
 */
function killScopes(
    scopes: ReadonlyArray<ShellProcessScope | undefined>, opts: KillOptions & { signalled?: Set<string>; leaderSeen?: ReadonlyArray<boolean> },
): { signalled: boolean[]; complete: boolean[] } {
    const host = opts.host ?? defaultProcessHost();
    const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
    const results = scopes.map(() => false);
    const complete = scopes.map(() => true);
    if (host.platform === "win32") return { signalled: results, complete };
    const incomplete = () => ({ signalled: results, complete: scopes.map(() => false) });
    const done = opts.signalled ?? new Set<string>();
    const valid = (scope: ShellProcessScope | undefined): scope is ShellProcessScope & { leader: ProcessIdentity } => !!scope
        && signallable(host, scope.id) && !!scope.leader && scope.leader.pid === scope.id && Number.isFinite(scope.leader.start);
    const keyOf = (kind: ShellProcessScope["kind"], id: number) => `${kind}:${id}`;
    const member = (scope: ShellProcessScope, info: ProcessInfo) => (scope.kind === "session" ? info.sid === scope.id : info.pgid === scope.id);
    // The leader now, read again (not from the table): the recorded one (same start) or gone, so the scope holds. A pid
    // under another start is another process: skip. When that cannot be told (an unreadable row or start, a pid that
    // exists but cannot be found, or a deadline that passed before the read), skip too and leave the scope incomplete.
    // Issue 453: with `leaderSeen`, a gone leader counts only if the caller saw it before its kill. One it did not see
    // may have been a new leader of a reused id, whose members are not the shell's: skip, and leave the scope incomplete.
    const holds = (scope: ShellProcessScope & { leader: ProcessIdentity }, i: number) => {
        const leader = host.now() < deadline ? host.read(scope.id, deadline) : null;
        if (leader === null || (leader && !Number.isFinite(leader.start)) || (!leader && host.exists(scope.id))) {
            complete[i] = false;
            return false;
        }
        if (leader) return leader.start === scope.leader.start;
        if (opts.leaderSeen?.[i] === false) {
            complete[i] = false;
            return false;
        }
        return true;
    };
    // A group is signalled only while it has a live member, so a scope whose processes all ended (or wait as zombies)
    // counts as not signalled. No table read starts once the deadline has passed.
    let table = host.now() < deadline ? host.snapshot(deadline) : undefined;
    if (!table) return incomplete();
    let whole = !table.partial;
    const liveGroups = new Set<number>();
    for (const info of table.values()) if (!info.zombie) liveGroups.add(info.pgid);
    let grouped = false;
    for (let i = 0; i < scopes.length; i++) {
        const scope = scopes[i];
        if (!valid(scope) || !liveGroups.has(scope.id) || !holds(scope, i)) continue;
        if (!(host.now() < deadline)) return incomplete();
        try {
            host.kill(-scope.id, "SIGKILL");
            results[i] = true;
            grouped = true;
        } catch (error: any) {
            if (error?.code !== "ESRCH") complete[i] = false;
        }
    }
    const swept = scopes.flatMap((scope, i) => (valid(scope) ? [{ scope, i }] : []));
    // A member may fork while it is listed, and its child joins the scope, so list again until a pass finds no new one.
    // After a group signal, list again first: a member that moved to another group of the session was not reached.
    for (let pass = 0; pass < 3 && swept.length > 0; pass++) {
        if (pass > 0 || grouped) table = host.now() < deadline ? host.snapshot(deadline) : undefined;
        if (!table) return incomplete();
        if (table.partial) whole = false;
        const current = table;
        const members = new Map<string, ProcessInfo[]>();
        for (const info of current.values()) {
            if (info.zombie || !signallable(host, info.pid)) continue;
            for (const key of info.sid === undefined ? [keyOf("group", info.pgid)] : [keyOf("group", info.pgid), keyOf("session", info.sid)]) {
                const list = members.get(key);
                if (list) list.push(info);
                else members.set(key, [info]);
            }
        }
        const found = scopes.map(() => false);
        for (const { scope, i } of swept) {
            const list = members.get(keyOf(scope.kind, scope.id));
            if (!list || !holds(scope, i)) continue;
            for (const info of list) {
                const result = signalProcess(host, info.pid, info.start, deadline, (now) => member(scope, now), done);
                if (result === "signalled") results[i] = found[i] = true;
                else if (result === "failed") complete[i] = false;
            }
        }
        if (!found.some(Boolean)) break;
        if (pass === 2) found.forEach((more, i) => { if (more) complete[i] = false; });
    }
    if (!whole || !(host.now() < deadline)) return incomplete();
    return { signalled: results, complete };
}

/** killShellProcessScopes for one scope. */
export function killShellProcessScope(scope: ShellProcessScope | undefined, opts: KillOptions = {}): boolean {
    return killShellProcessScopes([scope], opts)[0];
}

/** A running background shell read from the CLI's task list without stopping it, bound at the same time (bindShellProcess). */
export interface ListedShell {
    pid: number;
    startedAt?: unknown;
    identity?: ProcessIdentity;
    scope?: ShellProcessScope;
    /** How many later listings tried to bind the scope of a shell bound without one (ManagedSession, #385). */
    scopeTries?: number;
    /**
     * Processes below the shell that an earlier kill could not read or signal (ListedShellKill.pending). A later kill
     * tries each by its identity, also once the shell itself is gone and they were re-parented.
     */
    pending?: ProcessIdentity[];
}

/** What killListedShellsEach did for one shell: whether a process was left to kill, and whether every check it needed ran. */
export interface ListedShellKill {
    killed: boolean;
    /**
     * True only when every process the kill had to check was signalled or proven gone. False when a process-table
     * read failed or was partial, a process could not be read or signalled, members kept appearing, or the deadline
     * cut the kill short: the shell may still run.
     */
    confirmed: boolean;
    /**
     * Present when processes below the shell (or ones the shell's earlier kills kept) could not be read or signalled:
     * keep them on the shell (ListedShell.pending) for the next kill. A process whose start is unknown is kept too,
     * and never signalled, so its shell stays unconfirmed.
     */
    pending?: ProcessIdentity[];
    /** ListedShellsKillOptions.retryLater: the process table could not be read in full, so nothing was signalled. */
    deferred?: true;
}

export interface ListedShellsKillOptions extends KillOptions {
    /**
     * Another kill follows (#385): for every shell, or for those the function returns true for. When the process table
     * cannot be read in full, signal nothing for those shells and leave them unconfirmed for that kill; the others are
     * killed as far as the table can be read. A process the table left out may be a shell's child: once the shell is
     * killed, the child is re-parented, and no later table ties it to the shell.
     */
    retryLater?: boolean | ((shell: ListedShell) => boolean);
}

/** The shell task a ListedShell was listed for: its pid and start, as the CLI reported them (#385). */
export function listedShellTask(shell: ListedShell): string {
    return `${shell.pid}|${String(shell.startedAt)}`;
}

/**
 * SIGKILL shells listed before their runtime stopped: each shell and the processes below it while its pid still runs
 * the bound process, then what is left of its scope. The scope must be read before the stop, while the CLI still sits
 * between this process and the shell (shellProcessScope). Returns how many shells had a process left to kill.
 */
export function killListedShells(shells: ReadonlyArray<ListedShell>, opts: KillOptions = {}): number {
    return killListedShellsEach(shells, opts).filter((result) => result.killed).length;
}

/**
 * killListedShells, per shell. A process is signalled one by one at most once per call. Each shell's tree is killed
 * from the shell and from each process an earlier kill kept (ListedShell.pending), by identity, so a descendant that
 * could not be signalled while the shell ran is still tried once the shell is gone (#385). Each process is walked once
 * per shell. Once the deadline has passed, a kept process is kept again without being walked. With `retryLater`, a
 * table that cannot be read in full defers each shell it covers that has a process or scope to kill to the next kill.
 * A scope whose leader is gone is swept only when this call saw that leader (a zombie counts), with its recorded start,
 * before it signalled anything. Otherwise its id may have passed to another session or group: the sweep is skipped,
 * though the shell's own tree is still killed, and when live members remain the shell stays unconfirmed (#453).
 */
export function killListedShellsEach(shells: ReadonlyArray<ListedShell>, opts: ListedShellsKillOptions = {}): ListedShellKill[] {
    const host = opts.host ?? defaultProcessHost();
    if (host.platform === "win32" || shells.length === 0) return shells.map(() => ({ killed: false, confirmed: true }));
    const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
    const signalled = new Set<string>();
    const readTable = () => (host.now() < deadline ? host.snapshot(deadline) : undefined);
    const roots = (shell: ListedShell) => [...(shell.identity ? [shell.identity] : []), ...(shell.pending ?? [])];
    const retryLater = opts.retryLater;
    const retried = (shell: ListedShell) => (typeof retryLater === "function" ? retryLater(shell) : retryLater === true);
    const targeted = (shell: ListedShell) => roots(shell).length > 0 || (retried(shell) && shell.scope !== undefined);
    const shared = shells.some(targeted) ? readTable() : undefined;
    const defers = shells.map((shell) => targeted(shell) && retried(shell));
    if (defers.some(Boolean) && (!shared || shared.partial)) {
        // The shells killed now are assumed not to reach a deferred one: the CLI normally starts each shell in its own
        // session (or leaves it in the CLI's, for which no scope is bound: shellProcessScope), and no listed shell runs
        // below another. Nothing here checks that; a tree walk follows parent links only. A kept process is signalled
        // only by its own pid and start.
        const now = killListedShellsNow(shells.filter((_, i) => !defers[i]), shared);
        let next = 0;
        return shells.map((shell, i): ListedShellKill => (defers[i]
            ? { killed: false, confirmed: false, deferred: true, ...(shell.pending?.length ? { pending: [...shell.pending] } : {}) }
            : now[next++]));
    }
    return killListedShellsNow(shells, shared);

    function killListedShellsNow(shells: ReadonlyArray<ListedShell>, shared: ProcessSnapshot | undefined): ListedShellKill[] {
        if (shells.length === 0) return [];
        const indexes = new WeakMap<ProcessSnapshot, Map<number, ProcessInfo[]>>();
        const indexOf = (snapshot: ProcessSnapshot) => {
            let index = indexes.get(snapshot);
            if (!index) indexes.set(snapshot, index = childIndex(snapshot));
            return index;
        };
        // Issue 453: whether each scope's leader still ran, with its recorded start, before this kill signals anything:
        // from the first table, or read by itself (before the deadline) when that table is missing or left its row out.
        // A zombie counts. The shell's own kill often ends the leader; killScopes sweeps a gone leader's scope only if
        // it was seen here.
        const leaderSeen = shells.map((shell) => {
            const leader = shell.scope?.leader;
            if (!leader) return false;
            const row = shared?.get(leader.pid)
                ?? (shared && !shared.partial ? undefined : host.now() < deadline ? host.read(leader.pid, deadline) : null);
            return row?.start === leader.start;
        });
        const trees = shells.map((shell): KillResult => {
            const targets = roots(shell);
            if (targets.length === 0) return { killed: false, complete: true, unresolved: [] };
            const snapshot = shared ?? readTable();
            if (!snapshot) return { killed: false, complete: false, unresolved: targets };
            const seen = new Set<number>();
            const own = shell.identity ? 1 : 0;
            // The shell's own tree is walked also after the deadline, from a table read in time, so the processes it
            // could not signal are kept by identity. A kept process is not walked again once the deadline has passed.
            const results = targets.map((identity, i): KillResult =>
                i >= own && !(host.now() < deadline)
                    ? { killed: false, complete: false, unresolved: [identity] }
                    : killTree(identity.pid, { identity, deadline, host, snapshot, signalled, index: indexOf, seen }));
            return {
                killed: results.some((result) => result.killed),
                complete: results.every((result) => result.complete),
                unresolved: results.flatMap((result) => result.unresolved),
            };
        });
        const scopes = shells.some((shell) => shell.scope)
            ? killScopes(shells.map((shell) => shell.scope), { deadline, host, signalled, leaderSeen })
            : { signalled: shells.map(() => false), complete: shells.map(() => true) };
        const inTime = host.now() < deadline;
        return shells.map((shell, i) => {
            // The shell keeps its own identity; keep each other process once.
            const kept = new Map<string, ProcessIdentity>();
            for (const identity of trees[i].unresolved) kept.set(identityKey(identity), identity);
            if (shell.identity) kept.delete(identityKey(shell.identity));
            const pending = [...kept.values()];
            return {
                killed: trees[i].killed || scopes.signalled[i],
                confirmed: inTime && trees[i].complete && (!shell.scope || scopes.complete[i]),
                ...(pending.length > 0 ? { pending } : {}),
            };
        });
    }
}

const identityKey = (identity: ProcessIdentity) => `${identity.pid}:${identity.start}`;
