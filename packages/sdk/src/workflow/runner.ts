import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { killProcessGroup, killProcessTree } from "../process-tree.js";
import { assertJsonValue, WorkflowJsonError } from "./json.js";
import { WorkflowToolChangedError } from "./tool-policy.js";
import { retryWorkflowPackageCheck, WorkflowPackageToolError, WorkflowTemporaryToolError } from "./package-pins.js";

/** The script state the runner runs: its id, its source (a Node ES module) and its timeout. */
export interface WorkflowScriptState {
    id: string;
    source: string;
    timeoutSeconds: number;
}

/** A tool call a script makes. */
export interface ScriptToolCall {
    name: string;
    arguments: Record<string, unknown>;
}

export class WorkflowExecutionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkflowExecutionError";
    }
}

/** Most tool calls one node execution may make. */
export const SCRIPT_NODE_MAX_TOOL_CALLS = 500;
const RPC_MAX_BODY_BYTES = 1024 * 1024;
const TOOL_RESULT_MAX_BYTES = 1024 * 1024;
const STREAM_TAIL_BYTES = 16 * 1024;

/** Environment variables a script inherits from the worker. Everything else is dropped. */
const INHERITED_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"];

/**
 * Node 24's permission model does not limit the network. Node 26's does, which would also cut a script off from
 * its own loopback endpoint. Where the flag exists, grant the network so a script can reach the network on both
 * (Node 26 then prints an experimental-flag warning on the script's stderr).
 */
const NETWORK_GRANT = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];

/**
 * "invalid": the script reported a result that is not plain JSON
 * (through setResult, the endpoint or its final stdout line). "not_started":
 * the caller's entry boundary refused to start the script.
 */
export type ScriptResultSource = "reported" | "stdout" | "exit" | "timeout" | "cancelled" | "invalid" | "not_started";

const CANCEL_POLL_MS = 250;

export interface ScriptToolCallRecord {
    name: string;
    ok: boolean;
    durationMs: number;
    error?: string;
}

export interface RunScriptNodeRequest {
    sessionId: string;
    node: WorkflowScriptState;
    /** Routes one tool call to the workflow session's tool set. */
    callTool: (call: ScriptToolCall) => Promise<unknown>;
    /** True once the workflow stopped waiting for this node (cancel, complete or delete). */
    isCancelled?: () => boolean;
    /** Stop brokered work when the script is interrupted. */
    cancelTools?: () => Promise<void>;
    /** The JSON the script reads as `context` when there is no entry boundary; absent: {}. */
    context?: Record<string, unknown>;
    /**
     * Workflow entry boundary. When set, the runner calls it with `start`,
     * which starts the script process with the given context (its stdin).
     * The caller calls `start` at most once, synchronously, while it holds
     * the locks that order this entry against a deletion or cancellation, and
     * resolves whether it did. Without it, the script starts at once.
     */
    enter?: (start: (context: Record<string, unknown>) => void) => Promise<boolean>;
}

export interface RunScriptNodeResult {
    outcome: string;
    output: unknown;
    resultSource: ScriptResultSource;
    exitCode: number | null;
    durationMs: number;
    stdoutTail: string;
    stderrTail: string;
    /** The script wrote more stderr than is kept, so stderrTail lost its front (it may begin inside a line). Absent: kept whole. */
    stderrCut?: boolean;
    toolCalls: ScriptToolCallRecord[];
    /** Why the reported result is not plain JSON (resultSource "invalid"). */
    problem?: string;
    /** A typed host refusal, never inferred from script-authored stderr. */
    toolFailure?: { message: string; details: WorkflowPackageToolError["details"] | WorkflowTemporaryToolError["details"] };
}

/**
 * The script's prelude. Results and tool arguments must be plain JSON: setResult
 * and callTool refuse NaN, Infinity, undefined, functions, symbols, accessors,
 * holes, extra array properties and non-plain objects, and no toJSON hook runs.
 * They encode a value in one pass over
 * its own data properties, reading each property once, so the text sent is
 * exactly the value that was checked: no getter, Proxy trap or toJSON hook
 * can change it between the check and the encoding. The intrinsics are
 * captured before the script runs. A result that cannot be encoded is still
 * reported (as invalid), so the node fails with invalid_output, and the
 * script then sees the error.
 */
const SCRIPT_PRELUDE = `import { readFileSync as __psReadFileSync, writeSync as __psWriteFailure } from "node:fs";
import { createRequire as __psCreateRequire } from "node:module";
const require = __psCreateRequire(import.meta.url);
const context = JSON.parse(__psReadFileSync(0, "utf8") || "{}");
const __psStringify = JSON.stringify;
const __psOwnKeys = Reflect.ownKeys;
const __psOwnProperty = Reflect.getOwnPropertyDescriptor;
const __psPrototypeOf = Reflect.getPrototypeOf;
const __psApply = Reflect.apply;
const __psHasOwn = Object.hasOwn;
const __psIsArray = Array.isArray;
const __psIsFinite = Number.isFinite;
const __psCharCodeAt = String.prototype.charCodeAt;
const __psString = String;
const __psObjectPrototype = Object.prototype;
const __psArrayPrototype = Array.prototype;
const __psFetch = globalThis.fetch;
const __psEndpoint = process.env.PILOTSWARM_WORKFLOW_ENDPOINT;
const __psToken = process.env.PILOTSWARM_WORKFLOW_TOKEN;
const __psFailures = new WeakMap();
const __psFailureGet = WeakMap.prototype.get;
const __psFailureSet = WeakMap.prototype.set;
process.on("uncaughtExceptionMonitor", error => {
    const id = __psApply(__psFailureGet, __psFailures, [error]);
    if (id) __psWriteFailure(3, id + "\\n");
});
function __psIsIndex(key, length) {
    if (typeof key !== "string" || key.length === 0 || key.length > 10) return false;
    if (key.length > 1 && __psApply(__psCharCodeAt, key, [0]) === 48) return false;
    let value = 0;
    for (let position = 0; position < key.length; position += 1) {
        const code = __psApply(__psCharCodeAt, key, [position]);
        if (code < 48 || code > 57) return false;
        value = value * 10 + (code - 48);
    }
    return value < length;
}
function __psDataValue(property, path) {
    if (!property) throw new TypeError(path + ": the property changed while it was read");
    if (__psHasOwn(property, "get") || __psHasOwn(property, "set") || !__psHasOwn(property, "value")) {
        throw new TypeError(path + ": accessors are not JSON");
    }
    return property.value;
}
function __psEncode(value, path, depth) {
    if (depth > 64) throw new TypeError(path + ": nesting exceeds 64 levels");
    if (value === null) return "null";
    const type = typeof value;
    if (type === "boolean") return value ? "true" : "false";
    if (type === "string") return __psStringify(value);
    if (type === "number") {
        if (!__psIsFinite(value)) throw new TypeError(path + ": numbers must be finite (got " + __psString(value) + ")");
        return __psStringify(value);
    }
    if (type !== "object") throw new TypeError(path + ": " + (value === undefined ? "undefined" : type) + " is not a JSON value");
    const keys = __psOwnKeys(value);
    if (__psIsArray(value)) {
        if (__psPrototypeOf(value) !== __psArrayPrototype) throw new TypeError(path + ": only plain arrays are JSON");
        const length = __psDataValue(__psOwnProperty(value, "length"), path + ".length");
        if (typeof length !== "number" || !(length >= 0)) throw new TypeError(path + ": array length is not plain data");
        let elements = 0;
        for (let position = 0; position < keys.length; position += 1) {
            const key = keys[position];
            if (key === "length") continue;
            if (!__psIsIndex(key, length)) {
                throw new TypeError(path + ": an array may hold only its elements (found " + __psString(key) + ")");
            }
            elements += 1;
        }
        if (elements !== length) throw new TypeError(path + ": sparse arrays are not JSON");
        let text = "[";
        for (let index = 0; index < length; index += 1) {
            const itemPath = path + "[" + index + "]";
            const item = __psDataValue(__psOwnProperty(value, __psString(index)), itemPath);
            text += (index === 0 ? "" : ",") + __psEncode(item, itemPath, depth + 1);
        }
        return text + "]";
    }
    const prototype = __psPrototypeOf(value);
    if (prototype !== __psObjectPrototype && prototype !== null) {
        // The class name is read as a data property only, so no getter of the script runs here.
        const constructor = __psOwnProperty(prototype, "constructor");
        const named = constructor && typeof constructor.value === "function" ? __psOwnProperty(constructor.value, "name") : undefined;
        const name = named && __psHasOwn(named, "value") && typeof named.value === "string" && named.value ? named.value : "object";
        throw new TypeError(path + ": only plain objects are JSON (got " + name + ")");
    }
    let text = "{";
    let first = true;
    for (let position = 0; position < keys.length; position += 1) {
        const key = keys[position];
        if (typeof key === "symbol") throw new TypeError(path + ": symbol keys are not JSON");
        const keyPath = path + "." + key;
        const property = __psOwnProperty(value, key);
        const item = __psDataValue(property, keyPath);
        if (!property.enumerable) throw new TypeError(keyPath + ": non-enumerable properties are not JSON");
        text += (first ? "" : ",") + __psStringify(key) + ":" + __psEncode(item, keyPath, depth + 1);
        first = false;
    }
    return text + "}";
}
async function __psPost(route, body) {
    const response = await __psFetch(__psEndpoint + route, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + __psToken },
        body,
    });
    const payload = await response.json();
    if (!payload.ok) {
        const error = new Error(payload.error);
        if (typeof payload.code === "string") error.code = payload.code;
        if (payload.toolChange) error.toolChange = payload.toolChange;
        if (typeof payload.failureId === "string") __psApply(__psFailureSet, __psFailures, [error, payload.failureId]);
        throw error;
    }
    return payload.result;
}
async function callTool(name, args = {}) {
    if (typeof name !== "string") throw new TypeError("callTool needs a tool name string");
    if (args === null || typeof args !== "object" || __psIsArray(args)) throw new TypeError("arguments must be a JSON object");
    return __psPost("/tool", '{"name":' + __psStringify(name) + ',"arguments":' + __psEncode(args, "arguments", 0) + "}");
}
function __psProblem(error) {
    // A script's trap or getter may throw anything, even an empty message;
    // the refusal it causes must still be reported as one.
    let text = "";
    try { text = error instanceof Error ? __psString(error.message) : __psString(error); }
    catch { text = ""; }
    return text || "the value cannot be encoded as plain JSON";
}
async function setResult(outcome, output = null) {
    let body;
    try {
        if (typeof outcome !== "string" || outcome.length === 0) throw new TypeError("setResult needs a non-empty outcome string");
        body = '{"outcome":' + __psStringify(outcome) + ',"output":' + __psEncode(output, "output", 0) + "}";
    } catch (error) {
        const problem = __psProblem(error);
        const reported = typeof outcome === "string" ? outcome : "";
        return __psPost("/result", '{"outcome":' + __psStringify(reported) + ',"invalid":' + __psStringify(problem) + "}");
    }
    await __psPost("/result", body);
}
`;

/** The SDK's `engines.node` range; a script runs only on a worker Node inside it. */
export const WORKFLOW_NODE_ENGINES = "^24.22.1 || >=26.12.1";

function parseNodeVersion(version: string): [number, number, number] | null {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Whether `version` (a `process.versions.node` string such as "24.22.1") is in
 * {@link WORKFLOW_NODE_ENGINES}. Stage 2.5 (PR 235 1c5b1530): the permission
 * flags a script runs with behave as documented only in that range.
 */
export function workflowNodeVersionSupported(version: string): boolean {
    const parsed = parseNodeVersion(version);
    if (!parsed) return false;
    const [major, minor, patch] = parsed;
    if (major === 24) return minor > 22 || (minor === 22 && patch >= 1);
    if (major === 26) return minor > 12 || (minor === 12 && patch >= 1);
    return major > 26;
}

/**
 * Why this worker's Node runtime cannot run script state `nodeId`, or `null` when it can.
 *
 * Refuses outside {@link WORKFLOW_NODE_ENGINES}, and refuses Node 26+ when `--allow-net` is absent
 * from Node's allowed flags (otherwise `--permission` blocks the script's loopback broker with
 * an opaque `ERR_ACCESS_DENIED`).
 */
export function workflowScriptRuntimeRefusal(
    nodeId: string,
    version: string,
    allowedFlags: Pick<ReadonlySet<string>, "has"> | null | undefined,
): string | null {
    const parsed = parseNodeVersion(version);
    if (!parsed || !workflowNodeVersionSupported(version)) {
        return `Script state '${nodeId}' did not run: this worker runs Node ${version}, `
            + `and a Workflow script runs only on Node ${WORKFLOW_NODE_ENGINES} (the SDK's engines range), `
            + "whose permission model guards its files. Run the worker on a Node in that range.";
    }
    const [major] = parsed;
    if (major >= 26 && !allowedFlags?.has("--allow-net")) {
        return `Script state '${nodeId}' did not run: this worker runs Node ${version}, `
            + "and Node 26+ requires --allow-net under --permission to reach the script broker, "
            + "but --allow-net is absent from this Node build. Run the worker on a supported Node with --allow-net or on Node 24.";
    }
    return null;
}

class StreamTail {
    private chunks: Buffer[] = [];
    private size = 0;
    private total = 0;
    constructor(private readonly limit = STREAM_TAIL_BYTES) {}
    push(chunk: Buffer): void {
        this.total += chunk.length;
        if (chunk.length > this.limit) chunk = Buffer.from(chunk.subarray(chunk.length - this.limit));
        this.chunks.push(chunk);
        this.size += chunk.length;
        while (this.size > this.limit && this.chunks.length > 1) {
            this.size -= this.chunks.shift()!.length;
        }
    }
    text(): string {
        const all = Buffer.concat(this.chunks);
        return all.subarray(Math.max(0, all.length - this.limit)).toString("utf8");
    }
    /** Whether more was written than text() keeps, so its text lost its front. */
    get cut(): boolean {
        return this.total > this.limit;
    }
}

function toJsonSafe(value: unknown): unknown {
    if (value === undefined) return null;
    return JSON.parse(JSON.stringify(value));
}

function oversizedToolResult(name: string, serialized: string): string | null {
    const bytes = Buffer.byteLength(serialized, "utf8");
    return bytes > TOOL_RESULT_MAX_BYTES
        ? `Workflow tool '${name}' result is ${bytes} bytes; limit is ${TOOL_RESULT_MAX_BYTES} bytes. Use paging or request a smaller result.`
        : null;
}

function lastJsonResultLine(stdout: string): { outcome: string; output: unknown } | null {
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const last = lines.at(-1);
    if (!last || !last.startsWith("{")) return null;
    try {
        const parsed = JSON.parse(last);
        if (parsed && typeof parsed.outcome === "string" && parsed.outcome.trim()) {
            return { outcome: parsed.outcome, output: Object.hasOwn(parsed, "output") ? parsed.output : null };
        }
    } catch { /* not a result line */ }
    return null;
}

function tokensMatch(header: string | undefined, token: string): boolean {
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(String(header ?? ""));
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function readBody(request: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > RPC_MAX_BODY_BYTES) {
                reject(new Error(`request body exceeds ${RPC_MAX_BODY_BYTES} bytes`));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on("end", () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
            catch { reject(new Error("request body is not JSON")); }
        });
        request.on("error", reject);
    });
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Why a parsed request value is not plain JSON (e.g. 1e400 parsed to Infinity), or null. */
function plainJsonProblem(value: unknown, path: string): string | null {
    try {
        assertJsonValue(value, path);
        return null;
    } catch (error) {
        if (error instanceof WorkflowJsonError) return error.message;
        throw error;
    }
}

/**
 * Run one script node as a child process on this worker: a Node ES module on
 * the worker's own Node, with the permission model (file reads and writes in
 * its own temp folder only, no child processes).
 *
 * The script does not inherit the worker's environment (and therefore none
 * of its credentials). It reaches PilotSwarm only through a loopback HTTP
 * endpoint that accepts the per-run bearer token and serves two routes:
 * `POST /tool` runs a tool from the workflow session's tool set, and
 * `POST /result` reports the node's outcome. The endpoint re-checks parsed
 * bodies as plain JSON (1e400 parses to Infinity), and a final stdout result
 * line is checked the same way; a result that fails is resultSource "invalid".
 *
 * The outcome is the last reported result; otherwise the last stdout line
 * when it is a JSON object with a string `outcome`; otherwise `success` on
 * exit code 0 (output: trimmed stdout) or `failure` on any other exit, and
 * `timeout` when the node ran past its timeout.
 */
export async function runScriptNode(request: RunScriptNodeRequest): Promise<RunScriptNodeResult> {
    const { node } = request;
    const executable = process.execPath;
    const refusal = workflowScriptRuntimeRefusal(node.id, process.versions.node, process.allowedNodeEnvironmentFlags);
    if (refusal !== null) {
        throw new WorkflowExecutionError(refusal);
    }
    const startedAt = Date.now();
    const token = randomBytes(32).toString("hex");
    const toolCalls: ScriptToolCallRecord[] = [];
    let admittedToolCalls = 0;
    let acceptingToolCalls = true;
    let reported: { outcome: string; output: unknown; invalid?: string } | null = null;
    let toolFailure: RunScriptNodeResult["toolFailure"];
    const packageFailures = new Map<string, NonNullable<RunScriptNodeResult["toolFailure"]>>();

    const server = http.createServer(async (req, res) => {
        const reply = (status: number, body: unknown) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (req.method !== "POST" || !tokensMatch(req.headers.authorization, token)) {
            reply(403, { ok: false, error: "forbidden" });
            return;
        }
        let body: any;
        try { body = await readBody(req); }
        catch (error) { reply(400, { ok: false, error: errorText(error) }); return; }

        if (req.url === "/result") {
            // A refused result is still the script's latest result: the node
            // fails with invalid_output instead of running on without one.
            // The marker's presence refuses the result, whatever its text.
            const outcome = typeof body?.outcome === "string" ? body.outcome : "";
            const marked = body !== null && typeof body === "object" && Object.hasOwn(body, "invalid");
            const problem: string | null = marked
                ? (typeof body.invalid === "string" && body.invalid.trim() ? body.invalid : "the script reported a result it could not encode")
                : !outcome.trim() ? "outcome must be a non-empty string"
                : plainJsonProblem(Object.hasOwn(body, "output") ? body.output : null, "output");
            if (problem !== null) {
                reported = { outcome, output: null, invalid: problem };
                reply(400, { ok: false, error: problem });
                return;
            }
            reported = { outcome, output: Object.hasOwn(body, "output") ? body.output : null };
            reply(200, { ok: true, result: null });
            return;
        }
        if (req.url === "/tool") {
            if (!acceptingToolCalls) { reply(409, { ok: false, error: "Workflow state is stopping" }); return; }
            const name = typeof body?.name === "string" ? body.name.trim() : "";
            if (!name) { reply(400, { ok: false, error: "name is required" }); return; }
            if (admittedToolCalls >= SCRIPT_NODE_MAX_TOOL_CALLS) {
                reply(429, { ok: false, error: `a node may make at most ${SCRIPT_NODE_MAX_TOOL_CALLS} tool calls` });
                return;
            }
            const rawArguments = body?.arguments === undefined ? {} : body.arguments;
            const argumentsProblem = rawArguments === null || typeof rawArguments !== "object" || Array.isArray(rawArguments)
                ? "arguments must be a JSON object" : plainJsonProblem(rawArguments, "arguments");
            if (argumentsProblem) {
                reply(400, { ok: false, error: argumentsProblem });
                return;
            }
            const args = rawArguments as Record<string, unknown>;
            const callStarted = Date.now();
            admittedToolCalls++;
            try {
                const result = await retryWorkflowPackageCheck(name, () => request.callTool({ name, arguments: args }),
                    { deadline: startedAt + node.timeoutSeconds * 1000, isStopped: () => !acceptingToolCalls });
                const normalized = toJsonSafe(result);
                const oversized = oversizedToolResult(name, JSON.stringify(normalized));
                if (oversized) throw new Error(oversized);
                toolCalls.push({ name, ok: true, durationMs: Date.now() - callStarted });
                reply(200, { ok: true, result: normalized });
            } catch (error) {
                const message = errorText(error);
                const reportedError = oversizedToolResult(name, JSON.stringify(message)) ?? message;
                const typed = error instanceof WorkflowPackageToolError || error instanceof WorkflowTemporaryToolError;
                const failureId = typed ? randomBytes(16).toString("hex") : undefined;
                if (failureId && typed) {
                    packageFailures.set(failureId, { message: reportedError, details: error.details });
                }
                const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
                toolCalls.push({ name, ok: false, durationMs: Date.now() - callStarted, error: reportedError });
                const change = error instanceof WorkflowToolChangedError ? error.changes[0] : null;
                reply(200, { ok: false, error: reportedError, ...(code ? { code } : {}), ...(failureId ? { failureId } : {}),
                    ...(change ? { toolChange: { tool: change.tool, kind: change.kind } } : {}) });
            }
            return;
        }
        reply(404, { ok: false, error: "unknown route" });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    let cleanupDir: string | undefined;

    try {
        cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-"));
        // Resolve symlinks (such as /var -> /private/var on macOS) so Node's --permission startup realpath check stays inside workDir.
        const workDir = fs.realpathSync(cleanupDir);
        cleanupDir = workDir;
        const scriptPath = path.join(workDir, "script.mjs");
        fs.writeFileSync(scriptPath, `${SCRIPT_PRELUDE}\n${node.source}\n`, { mode: 0o600 });

        const env: Record<string, string> = {};
        for (const key of INHERITED_ENV) {
            if (process.env[key] !== undefined) env[key] = process.env[key]!;
        }
        Object.assign(env, {
            HOME: workDir,
            USERPROFILE: workDir,
            TMPDIR: workDir,
            TEMP: workDir,
            TMP: workDir,
            NO_COLOR: "1",
            PILOTSWARM_WORKFLOW_ENDPOINT: `http://127.0.0.1:${port}`,
            PILOTSWARM_WORKFLOW_TOKEN: token,
            PILOTSWARM_WORKFLOW_SESSION_ID: request.sessionId,
            PILOTSWARM_WORKFLOW_NODE_ID: node.id,
        });

        const stdout = new StreamTail();
        const stderr = new StreamTail();
        const failurePipe = new StreamTail(4096);
        let timedOut = false;
        let cancelled = false;
        let toolCancellation: Promise<void> | undefined;
        const launch: { exited: Promise<number | null> | null; stop: (() => void) | null } = { exited: null, stop: null };

        // Starts the script process. Synchronous: an entry boundary calls it
        // while it holds the locks that order the start.
        const start = (context: Record<string, unknown>): void => {
            if (launch.exited) throw new WorkflowExecutionError(`Script state '${node.id}' was started twice.`);
            launch.exited = new Promise<number | null>((resolve, reject) => {
                const args = ["--permission", `--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`, ...NETWORK_GRANT, scriptPath];
                // Stage 2.4 (PR 235 6e2a1fec): on POSIX the script leads its own process group, so stopping it, or its end,
                // also ends what it started that left its process tree (a daemon reparented to init).
                const groupLeader = process.platform !== "win32";
                const child = spawn(executable, args, {
                    cwd: workDir,
                    env,
                    stdio: ["pipe", "pipe", "pipe", "pipe"],
                    windowsHide: true,
                    detached: groupLeader,
                });
                if (!child.stdin || !child.stdout || !child.stderr || !child.stdio[3]) {
                    child.kill("SIGKILL");
                    throw new WorkflowExecutionError(`Script state '${node.id}' did not open its standard streams.`);
                }
                const stop = () => {
                    acceptingToolCalls = false;
                    const tree = killProcessTree(child.pid);
                    const group = groupLeader && killProcessGroup(child.pid);
                    if (!tree && !group) child.kill("SIGKILL");
                    if (request.cancelTools && !toolCancellation) {
                        toolCancellation = request.cancelTools();
                        // Awaited below; observe rejection now to avoid an unhandled rejection.
                        void toolCancellation.catch(() => undefined);
                    }
                };
                launch.stop = stop;
                const timer = setTimeout(() => {
                    timedOut = true;
                    stop();
                }, node.timeoutSeconds * 1000);
                const cancelWatch = request.isCancelled
                    ? setInterval(() => {
                        if (!cancelled && request.isCancelled!()) {
                            cancelled = true;
                            stop();
                        }
                    }, CANCEL_POLL_MS)
                    : null;
                const settle = () => {
                    clearTimeout(timer);
                    if (cancelWatch) clearInterval(cancelWatch);
                };
                child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
                child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
                child.stdio[3].on("data", (chunk: Buffer) => failurePipe.push(chunk));
                child.on("error", (error: NodeJS.ErrnoException) => {
                    settle();
                    reject(error.code === "ENOENT"
                        ? new WorkflowExecutionError(`Script state '${node.id}' did not start: this worker's Node ('${executable}') is not there.`)
                        : error);
                });
                // When the script's own process ends, what it left running in its group ends with it: a background
                // process holding its output open would otherwise keep the step from finishing until its timeout.
                child.on("exit", () => {
                    if (groupLeader) killProcessGroup(child.pid);
                });
                child.on("close", (code) => {
                    settle();
                    resolve(code);
                });
                child.stdin.on("error", () => { /* the script may exit without reading its context */ });
                child.stdin.end(JSON.stringify(context));
            });
        };

        if (request.enter) {
            let entered: boolean;
            try {
                entered = await request.enter(start);
            } catch (error) {
                // The entry failed after the script started (its commit did not
                // complete): stop the script before reporting the failure.
                if (launch.exited) {
                    launch.stop?.();
                    await Promise.allSettled([launch.exited]);
                }
                throw error;
            }
            if (entered !== Boolean(launch.exited)) {
                if (launch.exited) {
                    launch.stop?.();
                    await Promise.allSettled([launch.exited]);
                }
                throw new WorkflowExecutionError(`Script state '${node.id}': the entry boundary ${entered ? "did not start the script" : "started the script but refused it"}.`);
            }
            if (!entered) {
                return {
                    outcome: "", output: null, resultSource: "not_started", exitCode: null, durationMs: Date.now() - startedAt,
                    stdoutTail: "", stderrTail: "", toolCalls,
                };
            }
        } else {
            start(request.context ?? {});
        }
        if (!launch.exited) throw new WorkflowExecutionError(`Script state '${node.id}' did not start.`);
        const exitCode = await launch.exited;
        // The bounded plain pipe carries only identities issued by this broker, never handles or script-authored details.
        for (const line of failurePipe.text().split("\n")) {
            if (/^[0-9a-f]{32}$/.test(line)) {
                const failure = packageFailures.get(line);
                if (failure) toolFailure = failure;
            }
        }
        acceptingToolCalls = false;
        if (toolCancellation) {
            try { await toolCancellation; }
            catch (error) {
                throw new WorkflowExecutionError(
                    `Script state '${node.id}' ${cancelled ? "was cancelled" : timedOut ? "timed out" : "stopped"}; tool cleanup failed: ${errorText(error)}`,
                );
            }
        }

        const stdoutTail = stdout.text();
        const stderrTail = stderr.text();
        const common = {
            exitCode,
            durationMs: Date.now() - startedAt,
            stdoutTail,
            stderrTail,
            ...(stderr.cut ? { stderrCut: true } : {}),
            toolCalls,
        };
        if (cancelled) {
            return { ...common, outcome: "cancelled", output: null, resultSource: "cancelled" };
        }
        if (timedOut) {
            return { ...common, outcome: "timeout", output: { timeoutSeconds: node.timeoutSeconds }, resultSource: "timeout" };
        }
        const finalReport = reported as { outcome: string; output: unknown; invalid?: string } | null;
        // The last setResult, else a final stdout result line, else the exit code; every value checked.
        if (finalReport?.invalid !== undefined) {
            return { ...common, outcome: finalReport.outcome, output: null, resultSource: "invalid", problem: finalReport.invalid };
        }
        if (finalReport) return { ...common, outcome: finalReport.outcome, output: finalReport.output, resultSource: "reported" };
        const line = lastJsonResultLine(stdoutTail);
        if (line) {
            const problem = plainJsonProblem(line.output, "output");
            if (problem) return { ...common, outcome: line.outcome, output: null, resultSource: "invalid", problem };
            return { ...common, outcome: line.outcome, output: line.output, resultSource: "stdout" };
        }
        if (exitCode === 0) {
            const text = stdoutTail.trim();
            return { ...common, outcome: "success", output: text ? text : null, resultSource: "exit" };
        }
        return {
            ...common,
            outcome: "failure",
            output: { exitCode, stderr: stderrTail.trim().slice(-4_096) },
            resultSource: "exit",
            ...(toolFailure ? { toolFailure } : {}),
        };
    } finally {
        server.close();
        server.closeAllConnections?.();
        if (cleanupDir) fs.rmSync(cleanupDir, { recursive: true, force: true });
    }
}
