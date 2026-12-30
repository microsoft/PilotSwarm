/**
 * Local child-process tool holder for SupervisedProcessToolsSandboxProvider.
 *
 * Runs as a separate OS process per allocationId, communicating with the
 * test-fixture provider over newline-delimited JSON on stdin/stdout.
 * Checks whole process-group liveness via negative PGID signalling, refuses
 * unproven exits with RELEASE_UNCONFIRMED, enforces member/allocation/start
 * scoping, permanently closes released lifetimes, and kills all job groups on
 * stdin EOF.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const startId = randomUUID();
const allocationId = String(process.env.TSBX_ALLOCATION_ID ?? "");
const inlineMaxBytes = Number(process.env.TSBX_INLINE_MAX_BYTES ?? 1024);
const maxConcurrentPerChannel = Number(process.env.TSBX_MAX_CONCURRENT ?? 4);
const killTimeoutMs = Number(process.env.TSBX_KILL_TIMEOUT_MS ?? 3_000);
let blockTermination = process.env.TSBX_SIMULATE_UNCONFIRMED_EXIT === "1";
const workspaceDirs = JSON.parse(process.env.TSBX_WORKSPACE_DIRS ?? "{}");
const confirmedExitedStartIds = new Set(
    JSON.parse(process.env.TSBX_CONFIRMED_EXITED_START_IDS ?? "[]").map(String),
);

/** @type {Map<string, { leaseEpoch: number, active: number, entries: Map<string, any>, barred: Set<string>, outputs: Map<string, Buffer> }>} */
const channels = new Map();
/** @type {Set<string>} */
const closedLifetimes = new Set();
/** @type {Map<string, { channelKey: string, pgid: number, jobTag: string | null, started: boolean, exited: boolean, child: any }>} */
const jobGroups = new Map();
/** @type {Map<string, { pgid: number, started: boolean }>} */
const jobsByTag = new Map();
let appendCounter = 0;

function channelKey(member) {
    return `${member.sessionId}\0${member.lifetimeId}\0${member.role}`;
}

function lifetimeKey(member) {
    return `${member.sessionId}\0${member.lifetimeId}`;
}

function send(msg) {
    process.stdout.write(JSON.stringify(msg) + "\n");
}

function providerError(code, message, retryable) {
    return Object.assign(new Error(message), { code, retryable });
}

/**
 * Check liveness of the ENTIRE process group (-pgid), not just the group
 * leader. Remains true when the leader exits while a same-group descendant
 * continues running.
 */
function isGroupAlive(pgid) {
    if (!pgid || pgid <= 0) return false;
    try {
        process.kill(-pgid, 0);
        return true;
    } catch (err) {
        return err?.code === "EPERM";
    }
}

function killJobGroup(pgid) {
    if (!pgid || pgid <= 0) return;
    try {
        process.kill(-pgid, "SIGKILL");
    } catch {
        // Process group may already be gone.
    }
    try {
        process.kill(pgid, "SIGKILL");
    } catch {
        // Leader may already have exited.
    }
}

async function terminateAndConfirmGroupExit(job) {
    if (blockTermination) {
        throw providerError("RELEASE_UNCONFIRMED", `exit of process group ${job.pgid} could not be confirmed`, true);
    }
    killJobGroup(job.pgid);
    const deadline = Date.now() + killTimeoutMs;
    while (Date.now() < deadline) {
        if (!isGroupAlive(job.pgid)) {
            job.exited = true;
            return;
        }
        await new Promise((r) => setTimeout(r, 15));
    }
    if (isGroupAlive(job.pgid)) {
        throw providerError("RELEASE_UNCONFIRMED", `process group ${job.pgid} still alive after ${killTimeoutMs}ms`, true);
    }
    job.exited = true;
}

function killAllJobGroupsSync() {
    for (const job of jobGroups.values()) {
        killJobGroup(job.pgid);
    }
}

const KNOWN_TOOLS = new Set([
    "echo", "read_env", "append_counter", "exit_code", "large_output",
    "write_file", "read_file", "spawn_tree", "fail_after_start",
]);

function validateToolPreStart(call) {
    const { name, arguments: args } = call;
    if (!KNOWN_TOOLS.has(name)) {
        throw providerError("CATALOG_MISMATCH", `unknown tool ${name}`, false);
    }
    if (name === "spawn_tree") {
        const mode = String(args?.mode ?? "block");
        if (mode === "detached" || mode === "background") {
            throw providerError(
                "CATALOG_MISMATCH",
                `mode "${mode}" is unsupported because supportsBackground is false`,
                false,
            );
        }
    }
    if (name === "write_file" || name === "read_file") {
        const dir = workspaceDirs[String(args?.sourceRef ?? "")];
        if (!dir) {
            throw providerError("WORKSPACE_UNAVAILABLE", "workspace folder not mapped", true);
        }
        const rel = String(args?.relativePath ?? "");
        const resolved = path.resolve(dir, rel);
        if (!resolved.startsWith(path.resolve(dir) + path.sep) && resolved !== path.resolve(dir)) {
            throw providerError("WORKSPACE_UNAVAILABLE", "path escapes authorized folder", true);
        }
    }
}

function runSpawnTree(args, jobKey, chKey) {
    const mode = String(args?.mode ?? "block");
    const jobTag = typeof args?.jobTag === "string" && args.jobTag.length > 0 ? args.jobTag : null;

    if (mode === "leader_exit") {
        // Group leader spawns a same-group descendant and exits immediately once the child is up.
        // Optional durationMs lets tests exercise a real background descendant that exits by itself (JX-1).
        const descendantCode = typeof args?.durationMs === "number" && Number.isFinite(args.durationMs) && args.durationMs > 0
            ? `setTimeout(() => process.exit(0), ${Math.round(args.durationMs)})`
            : "setInterval(() => {}, 60000)";
        const script = `
            const { spawn } = require("node:child_process");
            const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], { stdio: "ignore" });
            child.unref();
            process.stdout.write("READY\\n");
            process.exit(0);
        `;
        const child = spawn(process.execPath, ["-e", script], {
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
        });
        send({ event: "job_started", pgid: child.pid });
        const job = { channelKey: chKey, pgid: child.pid, jobTag, started: false, exited: false, child };
        jobGroups.set(jobKey, job);
        if (jobTag) jobsByTag.set(jobTag, job);

        const promise = new Promise((resolve) => {
            let readySeen = false;
            child.stdout.on("data", (chunk) => {
                if (!readySeen && chunk.toString("utf8").includes("READY")) {
                    readySeen = true;
                    job.started = true;
                }
            });
            child.once("exit", (code) => {
                job.started = true;
                const alive = isGroupAlive(job.pgid);
                job.exited = !alive;
                resolve({
                    result: { mode: "leader_exit", leaderExited: true },
                    exitCode: code ?? 0,
                    jobTreeState: alive ? "running" : "exited",
                });
            });
        });
        return { promise, job };
    }

    // Blocking mode: leader + same-group descendant stay alive until cancelled.
    const script = `
        const { spawn } = require("node:child_process");
        spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
        process.stdout.write("READY\\n");
        setInterval(() => {}, 60000);
    `;
    const child = spawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
    });
    send({ event: "job_started", pgid: child.pid });
    const job = { channelKey: chKey, pgid: child.pid, jobTag, started: false, exited: false, child };
    jobGroups.set(jobKey, job);
    if (jobTag) jobsByTag.set(jobTag, job);

    child.stdout.on("data", (chunk) => {
        if (chunk.toString("utf8").includes("READY")) {
            job.started = true;
        }
    });

    const promise = new Promise((resolve) => {
        child.once("exit", (code, sig) => {
            const alive = isGroupAlive(job.pgid);
            job.exited = !alive;
            resolve({
                result: { mode: "block", signal: sig ?? null },
                exitCode: code ?? (sig ? 137 : 0),
                jobTreeState: alive ? "running" : "exited",
            });
        });
    });
    return { promise, job };
}

function runExitCode(args) {
    const code = Number.isInteger(args?.code) ? args.code : 0;
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["-e", `process.exit(${code})`], {
            detached: true,
            stdio: "ignore",
        });
        child.once("exit", (exitCode) => {
            resolve({
                result: { exitCode: exitCode ?? code },
                exitCode: exitCode ?? code,
                jobTreeState: "exited",
            });
        });
    });
}

async function executeTool(call, ch, chKey) {
    const { name, arguments: args } = call;
    if (name === "echo") {
        return { result: args, exitCode: 0, jobTreeState: "exited" };
    }
    if (name === "read_env") {
        const key = String(args?.key ?? "");
        return {
            result: { key, present: Object.hasOwn(process.env, key) },
            exitCode: 0,
            jobTreeState: "exited",
        };
    }
    if (name === "append_counter") {
        appendCounter += 1;
        return { result: { count: appendCounter, tag: args?.tag ?? null }, exitCode: 0, jobTreeState: "exited" };
    }
    if (name === "exit_code") {
        return runExitCode(args);
    }
    if (name === "large_output") {
        const bytes = Math.max(0, Number(args?.bytes ?? 0));
        const fill = String(args?.fill ?? "X").slice(0, 1) || "X";
        const full = Buffer.from(fill.repeat(bytes), "utf8");
        if (full.length <= inlineMaxBytes) {
            return { result: { preview: full.toString("utf8") }, exitCode: 0, jobTreeState: "exited" };
        }
        const handle = `out-${randomUUID()}`;
        ch.outputs.set(handle, full);
        return {
            result: { preview: full.subarray(0, inlineMaxBytes).toString("utf8"), totalBytes: full.length },
            exitCode: 0,
            outputHandle: handle,
            jobTreeState: "exited",
        };
    }
    if (name === "fail_after_start") {
        // Post-start tool failure: executes and completes with non-zero exitCode.
        return {
            result: { error: true, tag: args?.tag ?? null, message: "tool failed after start" },
            exitCode: 1,
            jobTreeState: "exited",
        };
    }
    if (name === "write_file" || name === "read_file") {
        const dir = workspaceDirs[String(args?.sourceRef ?? "")];
        const rel = String(args?.relativePath ?? "");
        const resolved = path.resolve(dir, rel);
        try {
            if (name === "write_file") {
                fs.mkdirSync(path.dirname(resolved), { recursive: true });
                fs.writeFileSync(resolved, String(args?.content ?? ""), "utf8");
                return { result: { written: true }, exitCode: 0, jobTreeState: "exited" };
            }
            return { result: { content: fs.readFileSync(resolved, "utf8") }, exitCode: 0, jobTreeState: "exited" };
        } catch (err) {
            // Post-start file I/O errors inside a mounted folder are tool-level failures,
            // never pre-start retryable WORKSPACE_UNAVAILABLE.
            return {
                result: { error: true, reason: err?.code === "ENOENT" ? "not_found" : "io_error" },
                exitCode: 1,
                jobTreeState: "exited",
            };
        }
    }
    if (name === "spawn_tree") {
        const jobKey = `${chKey}\0${call.callId}`;
        const { promise } = runSpawnTree(args, jobKey, chKey);
        return promise;
    }
    throw providerError("CATALOG_MISMATCH", `unknown tool ${name}`, false);
}

function getAuthorizedChannel(member, handleStartId) {
    if (handleStartId !== startId) {
        throw providerError("START_CHANGED", "holder restarted with a new startId", false);
    }
    if (closedLifetimes.has(lifetimeKey(member))) {
        throw providerError("STALE_EPOCH", "member lifetime was permanently closed", false);
    }
    const key = channelKey(member);
    const ch = channels.get(key);
    if (!ch) {
        throw providerError("STALE_EPOCH", "channel is not active", false);
    }
    if (member.leaseEpoch !== ch.leaseEpoch) {
        throw providerError("STALE_EPOCH", `leaseEpoch ${member.leaseEpoch} does not match active ${ch.leaseEpoch}`, false);
    }
    return { key, ch };
}

function assertRefScopedToChannel(ref, member, mode) {
    if (!ref || !ref.member) {
        throw providerError("STALE_EPOCH", "missing call ref member", false);
    }
    if (ref.allocationId !== allocationId) {
        throw providerError("STALE_EPOCH", "call ref allocationId mismatch", false);
    }
    if (ref.member.sessionId !== member.sessionId
        || ref.member.lifetimeId !== member.lifetimeId
        || ref.member.role !== member.role) {
        throw providerError("STALE_EPOCH", "call ref member/role does not match channel", false);
    }
    if (mode === "invoke") {
        if (ref.member.leaseEpoch !== member.leaseEpoch) {
            throw providerError("STALE_EPOCH", "call ref leaseEpoch does not match active handle", false);
        }
        if (ref.startId !== startId) {
            throw providerError("START_CHANGED", "call ref startId does not match holder startId", false);
        }
        return;
    }
    if (ref.member.leaseEpoch > member.leaseEpoch) {
        throw providerError("STALE_EPOCH", "call ref leaseEpoch exceeds active handle epoch", false);
    }
    if (mode === "cancel" && ref.startId !== startId) {
        throw providerError("START_CHANGED", "cancel ref startId does not match holder startId", false);
    }
}

async function handleRequest(req) {
    if (req.op === "observe") {
        const job = jobsByTag.get(String(req.jobTag ?? ""));
        if (!job) return { started: false, alive: false, pgid: null };
        return { started: Boolean(job.started), alive: isGroupAlive(job.pgid), pgid: job.pgid };
    }

    if (req.op === "setBlockTermination") {
        blockTermination = Boolean(req.blocked);
        return { ok: true };
    }

    if (req.op === "forceKillJobs") {
        killAllJobGroupsSync();
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
            let anyAlive = false;
            for (const job of jobGroups.values()) {
                if (isGroupAlive(job.pgid)) anyAlive = true;
            }
            if (!anyAlive) break;
            await new Promise((r) => setTimeout(r, 15));
        }
        jobGroups.clear();
        channels.clear();
        return { ok: true };
    }

    if (req.op === "acquire") {
        if (closedLifetimes.has(lifetimeKey(req.member))) {
            throw providerError("STALE_EPOCH", "member lifetime was permanently closed", false);
        }
        const key = channelKey(req.member);
        const existing = channels.get(key);
        if (existing) {
            if (req.member.leaseEpoch < existing.leaseEpoch) {
                throw providerError("STALE_EPOCH", "acquire leaseEpoch is stale", false);
            }
            existing.leaseEpoch = req.member.leaseEpoch;
        } else {
            channels.set(key, {
                leaseEpoch: req.member.leaseEpoch,
                active: 0,
                entries: new Map(),
                barred: new Set(),
                outputs: new Map(),
            });
        }
        return { startId };
    }

    if (req.op === "invoke") {
        const { key, ch } = getAuthorizedChannel(req.member, req.startId);
        const call = req.call;
        assertRefScopedToChannel(call.ref, req.member, "invoke");

        if (ch.barred.has(call.callId)) {
            throw providerError("CALL_CONFLICT", `callId ${call.callId} was barred after notStarted lookup`, false);
        }
        const existing = ch.entries.get(call.callId);
        if (existing) {
            if (existing.inputHash !== call.ref.inputHash) {
                throw providerError("CALL_CONFLICT", `callId ${call.callId} already recorded with different inputHash`, false);
            }
            return existing.promise;
        }
        if (ch.active >= maxConcurrentPerChannel) {
            throw providerError("SANDBOX_BUSY", "per-channel concurrency cap reached", true);
        }
        // Validate pre-start conditions BEFORE recording the call in ch.entries.
        validateToolPreStart(call);

        ch.active += 1;
        const entry = {
            inputHash: call.ref.inputHash,
            ref: call.ref,
            done: false,
            unknown: false,
            outcome: null,
            promise: null,
        };
        ch.entries.set(call.callId, entry);
        entry.promise = (async () => {
            try {
                const execOut = await executeTool(call, ch, key);
                const managedResult = {
                    callId: call.callId,
                    result: execOut.result,
                    ...(execOut.exitCode !== undefined ? { exitCode: execOut.exitCode } : {}),
                    ...(execOut.outputHandle !== undefined ? { outputHandle: execOut.outputHandle } : {}),
                    ref: call.ref,
                    jobTreeState: execOut.jobTreeState,
                };
                entry.outcome = managedResult;
                entry.done = true;
                return managedResult;
            } catch (err) {
                // NM1: Once a call has started, NEVER delete it from ch.entries (which would
                // falsely report notStarted on lookup). Retain as unknown!
                entry.unknown = true;
                entry.done = true;
                throw err;
            } finally {
                ch.active = Math.max(0, ch.active - 1);
            }
        })();
        return entry.promise;
    }

    if (req.op === "lookup") {
        const { key, ch } = getAuthorizedChannel(req.member, req.startId);
        const ref = req.ref;
        assertRefScopedToChannel(ref, req.member, "lookup");

        if (ref.startId !== startId) {
            return {
                status: "unknown",
                jobTreeState: confirmedExitedStartIds.has(ref.startId) ? "exited" : "unknown",
            };
        }
        const entry = ch.entries.get(ref.callId);
        if (!entry) {
            ch.barred.add(ref.callId);
            return { status: "notStarted" };
        }
        if (!entry.done) {
            return { status: "running" };
        }
        if (entry.unknown || !entry.outcome) {
            const job = jobGroups.get(`${key}\0${ref.callId}`);
            const alive = job ? isGroupAlive(job.pgid) : false;
            return { status: "unknown", jobTreeState: alive ? "unknown" : "exited" };
        }
        const job = jobGroups.get(`${key}\0${ref.callId}`);
        if (job && entry.outcome) {
            const alive = isGroupAlive(job.pgid);
            job.exited = !alive;
            entry.outcome = { ...entry.outcome, jobTreeState: alive ? "running" : "exited" };
        }
        return { status: "completed", outcome: entry.outcome };
    }

    if (req.op === "cancel") {
        const { key, ch } = getAuthorizedChannel(req.member, req.startId);
        const ref = req.ref;
        assertRefScopedToChannel(ref, req.member, "cancel");

        const jobKey = `${key}\0${ref.callId}`;
        const job = jobGroups.get(jobKey);
        if (job) {
            await terminateAndConfirmGroupExit(job);
            const entry = ch.entries.get(ref.callId);
            if (entry?.outcome) {
                entry.outcome = { ...entry.outcome, jobTreeState: "exited" };
            }
        }
        return { ok: true };
    }

    if (req.op === "readOutput") {
        const { ch } = getAuthorizedChannel(req.member, req.startId);
        const buf = ch.outputs.get(req.handle);
        if (!buf) {
            throw providerError("OUTPUT_EXPIRED", `output handle ${req.handle} expired or belongs to another channel`, false);
        }
        const start = Math.max(0, Number(req.offset ?? 0));
        const limit = Math.max(0, Number(req.limit ?? 0));
        const slice = buf.subarray(start, start + limit);
        return { base64: slice.toString("base64") };
    }

    if (req.op === "releaseSession") {
        closedLifetimes.add(lifetimeKey(req.member));
        const prefix = `${req.member.sessionId}\0${req.member.lifetimeId}\0`;
        const jobsToKill = [];
        for (const [jobKey, job] of jobGroups.entries()) {
            if (job.channelKey.startsWith(prefix)) {
                jobsToKill.push([jobKey, job]);
            }
        }
        for (const [jobKey, job] of jobsToKill) {
            await terminateAndConfirmGroupExit(job);
            jobGroups.delete(jobKey);
        }
        for (const key of [...channels.keys()]) {
            if (key.startsWith(prefix)) channels.delete(key);
        }
        return { ok: true };
    }

    if (req.op === "shutdown") {
        const allJobs = [...jobGroups.entries()];
        for (const [jobKey, job] of allJobs) {
            await terminateAndConfirmGroupExit(job);
            jobGroups.delete(jobKey);
        }
        channels.clear();
        return { ok: true };
    }

    throw providerError("PROVIDER_UNAVAILABLE", `unknown op: ${req.op}`, true);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
    if (!line.trim()) return;
    let req;
    try {
        req = JSON.parse(line);
    } catch {
        return;
    }
    handleRequest(req).then(
        (value) => send({ id: req.id, ok: true, value }),
        (err) => send({
            id: req.id,
            ok: false,
            error: {
                code: err?.code ?? "PROVIDER_UNAVAILABLE",
                message: err?.message ?? String(err),
                retryable: typeof err?.retryable === "boolean" ? err.retryable : true,
            },
        }),
    );
});

// m14: if stdin closes (e.g. test runner crashes), kill all active job groups and exit cleanly.
rl.on("close", () => {
    killAllJobGroupsSync();
    process.exit(0);
});

process.on("SIGTERM", () => {
    killAllJobGroupsSync();
    process.exit(0);
});

send({ ready: true, startId });
