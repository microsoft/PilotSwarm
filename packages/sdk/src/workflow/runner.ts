import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { killProcessGroup, killProcessTree } from "../process-tree.js";
import { assertJsonValue, WorkflowJsonError } from "./json.js";
import { WorkflowToolChangedError } from "./tool-policy.js";
import { retryWorkflowPackageCheck, WorkflowPackageToolError, WorkflowTemporaryToolError } from "./package-pins.js";
import {
    boundedSpawn, buildScrubbedScriptEnv, confirmScriptFsBoundary, CREDENTIAL_REQUEST_UNSUPPORTED_MESSAGE, IDENTITY_USER_AUTH_UNAVAILABLE_MESSAGE,
    looksLikeCredentialTool, SCRIPT_CREDENTIAL_TOOL, SCRIPT_FS_BOUNDARY_UNAVAILABLE_MESSAGE, SCRIPT_NETWORK_ISOLATION_UNAVAILABLE_MESSAGE,
    scriptSandboxAvailable, ScriptSandboxUnavailableError, scriptToolError, scrubbedEnvProblem,
    scrubbedPermissionProblem, type ScriptFsBoundary,
} from "./script-sandbox.js";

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
/**
 * A scrubbed script's endpoint is an inherited pipe (fd 4), never a socket it could find in (or reach from) its
 * work folder; the seccomp filter refuses it any new AF_UNIX socket. The script writes one JSON frame per line,
 * {"id":n,"route":"/tool"|"/result","token":"...","body":{...}}, and reads {"id":n,"status":<int>,"body":<JSON or null>}.
 */
const SCRUBBED_ENDPOINT = "fd:4";
const SCRUBBED_ENDPOINT_FD = 4;
/** Largest frame a script may write on its endpoint pipe (a larger one is answered with an error frame). */
const BRIDGE_MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Most endpoint requests a script may have in flight at once. */
const BRIDGE_MAX_INFLIGHT = 64;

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
    /**
     * Run credential-scrubbed (an identity session tree): an allowlisted environment checked against a credential
     * denylist, file access only to the fresh work folder (Node's permission model plus a kernel Landlock boundary via
     * setpriv, confirmed per run by a preflight), a seccomp filter refusing AF_UNIX sockets, a private network namespace
     * (unshare --net) and the endpoint on an inherited pipe (fd 4). Any part that cannot be guaranteed refuses the run (ScriptSandboxUnavailableError)
     * before the entry boundary is called. Credential requests are answered IDENTITY_USER_AUTH_UNAVAILABLE.
     */
    credentialScrub?: boolean;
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
import { request as __psHttpRequest } from "node:http";
import { Socket as __psNetSocket } from "node:net";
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
const __psSocket = typeof __psEndpoint === "string" && __psEndpoint.startsWith("unix:") ? __psEndpoint.slice(5) : null;
const __psChannelMode = __psEndpoint === "${SCRUBBED_ENDPOINT}";
const __psParse = JSON.parse;
const __psPromise = Promise;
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
function __psUnixPost(route, body) {
    return new __psPromise((resolve, reject) => {
        const request = __psHttpRequest({
            socketPath: __psSocket,
            path: route,
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + __psToken },
        }, response => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", chunk => { text += chunk; });
            response.on("end", () => {
                try { resolve(__psParse(text)); } catch (error) { reject(error); }
            });
            response.on("error", reject);
        });
        request.on("error", reject);
        request.end(body);
    });
}
// The fd 4 endpoint (credential-scrubbed scripts): one JSON frame per line each way, matched by id. The pipe is unref'd
// while nothing is pending, so it never keeps the script alive on its own.
const __psPending = Object.create(null);
let __psPendingCount = 0;
let __psNextId = 1;
let __psChannel = null;
let __psChannelClosed = false;
let __psChannelText = "";
function __psChannelFail(error) {
    __psChannelClosed = true;
    for (const id in __psPending) {
        const waiting = __psPending[id];
        delete __psPending[id];
        waiting.reject(error);
    }
    __psPendingCount = 0;
}
function __psChannelOpen() {
    if (__psChannel !== null) return __psChannel;
    const channel = new __psNetSocket({ fd: ${SCRUBBED_ENDPOINT_FD}, readable: true, writable: true });
    channel.setEncoding("utf8");
    channel.on("data", chunk => {
        __psChannelText += chunk;
        let newline;
        while ((newline = __psChannelText.indexOf("\\n")) !== -1) {
            const line = __psChannelText.slice(0, newline);
            __psChannelText = __psChannelText.slice(newline + 1);
            let frame;
            try { frame = __psParse(line); } catch { continue; }
            if (frame === null || typeof frame !== "object" || typeof frame.id !== "number") continue;
            const waiting = __psPending[frame.id];
            if (!waiting) continue;
            delete __psPending[frame.id];
            __psPendingCount -= 1;
            if (__psPendingCount === 0) channel.unref();
            waiting.resolve(frame);
        }
    });
    channel.on("error", error => __psChannelFail(error));
    channel.on("close", () => __psChannelFail(new Error("the PilotSwarm endpoint closed")));
    channel.unref();
    __psChannel = channel;
    return channel;
}
function __psChannelPost(route, body) {
    return new __psPromise((resolve, reject) => {
        if (__psChannelClosed) { reject(new Error("the PilotSwarm endpoint closed")); return; }
        let channel;
        try { channel = __psChannelOpen(); } catch (error) { reject(error); return; }
        const id = __psNextId;
        __psNextId += 1;
        __psPending[id] = {
            resolve: frame => {
                const payload = frame.body;
                if (payload === null || typeof payload !== "object") {
                    reject(new Error("the PilotSwarm endpoint answered status " + __psString(frame.status) + " without a JSON body"));
                } else {
                    resolve(payload);
                }
            },
            reject,
        };
        __psPendingCount += 1;
        channel.ref();
        channel.write('{"id":' + id + ',"route":' + __psStringify(route) + ',"token":' + __psStringify(__psToken) + ',"body":' + body + "}\\n");
    });
}
async function __psPost(route, body) {
    let payload;
    if (__psChannelMode) {
        payload = await __psChannelPost(route, body);
    } else if (__psSocket !== null) {
        payload = await __psUnixPost(route, body);
    } else {
        const response = await __psFetch(__psEndpoint + route, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + __psToken },
            body,
        });
        payload = await response.json();
    }
    if (!payload.ok) {
        const error = new Error(payload.error);
        if (typeof payload.code === "string") error.code = payload.code;
        if (__psHasOwn(payload, "status")) error.status = payload.status;
        if (__psHasOwn(payload, "result")) error.result = payload.result;
        if (payload.toolChange) error.toolChange = payload.toolChange;
        if (typeof payload.failureId === "string") __psApply(__psFailureSet, __psFailures, [error, payload.failureId]);
        throw error;
    }
    return payload.result;
}
async function callTool(name, args = {}, options = undefined) {
    if (typeof name !== "string") throw new TypeError("callTool needs a tool name string");
    if (args === null || typeof args !== "object" || __psIsArray(args)) throw new TypeError("arguments must be a JSON object");
    let allowFailure = false;
    let throwOnFailure = false;
    if (options !== undefined) {
        if (options === null || typeof options !== "object" || __psIsArray(options)) throw new TypeError("callTool options must be an object");
        const value = options.allowFailure;
        if (value !== undefined && typeof value !== "boolean") throw new TypeError("callTool options.allowFailure must be true or false");
        allowFailure = value === true;
        const throwValue = options.throwOnFailure;
        if (throwValue !== undefined && typeof throwValue !== "boolean") throw new TypeError("callTool options.throwOnFailure must be true or false");
        throwOnFailure = throwValue === true && !allowFailure;
    }
    return __psPost("/tool", '{"name":' + __psStringify(name) + ',"arguments":' + __psEncode(args, "arguments", 0)
        + (allowFailure ? ',"allowFailure":true' : "")
        + (throwOnFailure ? ',"throwOnFailure":true' : "") + "}");
}
// A global property, not a declaration, so a script that declares its own requestCredential still parses.
globalThis.requestCredential = async function requestCredential(scope) {
    return callTool("${SCRIPT_CREDENTIAL_TOOL}", { scope: typeof scope === "string" ? scope : null });
};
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

/**
 * A tool result that reports its own failure: a JSON object (not an array) whose own `ok` is `false`.
 * A script's callTool throws it unless the call passes `{ allowFailure: true }`.
 */
export function failedToolResult(name: string, result: unknown): { message: string; code?: string; status: unknown } | null {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
    const record = result as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, "ok") || record.ok !== false) return null;
    const error = record.error;
    const errorRecord = error !== null && typeof error === "object" && !Array.isArray(error) ? error as Record<string, unknown> : null;
    const code = typeof errorRecord?.code === "string" && errorRecord.code ? errorRecord.code
        : typeof record.error_class === "string" && record.error_class ? record.error_class : undefined;
    const status = record.status === undefined ? null : record.status;
    const message = typeof errorRecord?.message === "string" && errorRecord.message ? errorRecord.message
        : typeof error === "string" && error ? error
            : code ? code
                : typeof status === "number" ? `${name} failed with status ${status}`
                    : `${name} failed: ${JSON.stringify(result)}`;
    return { message, ...(code ? { code } : {}), status };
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

function hasNonFiniteNumber(value: unknown): boolean {
    const stack: unknown[] = [value];
    while (stack.length) {
        const item = stack.pop();
        if (typeof item === "number") {
            if (!Number.isFinite(item)) return true;
        } else if (item !== null && typeof item === "object") {
            for (const inner of Array.isArray(item) ? item : Object.values(item)) stack.push(inner);
        }
    }
    return false;
}

/**
 * Bridge a scrubbed script's endpoint pipe (its fd 4) to this run's HTTP endpoint on a private Unix socket. Each
 * frame line {"id":n,"route":"/...","token":"...","body":{...}} becomes a POST to `route` with "Authorization: Bearer
 * <token>" (so the endpoint's bearer check and handler stay the single authority), answered {"id":n,"status":s,"body":b}.
 * A frame the prelude wrote ({"id":n,"route":...,"token":...,"body":<text>}) forwards its body text unchanged; any other
 * frame forwards its re-encoded body (refused when it parsed to a non-finite number). Malformed or oversized frames get an
 * error frame; nothing here throws into the worker. close() drops what is in flight.
 */
function bridgeEndpointPipe(channel: Duplex, socketPath: string): { close(): void } {
    let closed = false;
    let pieces: Buffer[] = [];
    let pieceBytes = 0;
    let oversized: { id: number | null } | null = null;
    const inflight = new Set<http.ClientRequest>();
    const send = (frame: { id: number | null; status: number; body: unknown }) => {
        if (closed || channel.destroyed || !channel.writable) return;
        let text: string;
        try { text = JSON.stringify(frame); }
        catch { text = JSON.stringify({ id: frame.id, status: 500, body: { ok: false, error: "the reply could not be encoded" } }); }
        try { channel.write(`${text}
`); } catch { /* the script is gone */ }
    };
    const refuse = (id: number | null, status: number, error: string) => send({ id, status, body: { ok: false, error } });
    const frameId = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const handle = (line: Buffer) => {
        const text = line.toString("utf8");
        if (text.trim() === "") return;
        let frame: any;
        try { frame = JSON.parse(text); } catch { refuse(null, 400, "malformed frame: not JSON"); return; }
        if (frame === null || typeof frame !== "object" || Array.isArray(frame)) { refuse(null, 400, "malformed frame: not a JSON object"); return; }
        const id = frameId(frame.id);
        if (id === null) { refuse(null, 400, "malformed frame: id must be a non-negative integer"); return; }
        const route = frame.route;
        if (typeof route !== "string" || !/^\/[A-Za-z0-9_-]{1,64}$/.test(route)) { refuse(id, 400, "malformed frame: route"); return; }
        const token = frame.token;
        if (typeof token !== "string" || token.length > 512 || !/^[\x21-\x7e]*$/.test(token)) { refuse(id, 400, "malformed frame: token"); return; }
        if (!Object.hasOwn(frame, "body")) { refuse(id, 400, "malformed frame: body"); return; }
        let payload: string;
        const prefix = `{"id":${id},"route":${JSON.stringify(route)},"token":${JSON.stringify(token)},"body":`;
        if (text.startsWith(prefix) && text.endsWith("}")) {
            payload = text.slice(prefix.length, -1);
        } else {
            if (hasNonFiniteNumber(frame.body)) { refuse(id, 400, "body: numbers must be finite"); return; }
            payload = JSON.stringify(frame.body) ?? "null";
        }
        if (inflight.size >= BRIDGE_MAX_INFLIGHT) { refuse(id, 429, `at most ${BRIDGE_MAX_INFLIGHT} endpoint requests may be in flight`); return; }
        let request: http.ClientRequest;
        try {
            request = http.request({
                socketPath, path: route, method: "POST",
                headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), authorization: `Bearer ${token}` },
            }, response => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size <= BRIDGE_MAX_FRAME_BYTES) chunks.push(chunk);
                });
                response.on("end", () => {
                    inflight.delete(request);
                    if (size > BRIDGE_MAX_FRAME_BYTES) { refuse(id, 502, "the endpoint's answer is too large"); return; }
                    let body: unknown = null;
                    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
                    send({ id, status: response.statusCode ?? 502, body });
                });
                response.on("error", () => { inflight.delete(request); refuse(id, 502, "the endpoint failed"); });
            });
        } catch (error) {
            refuse(id, 400, `malformed frame: ${errorText(error)}`);
            return;
        }
        inflight.add(request);
        request.on("error", error => { inflight.delete(request); refuse(id, 502, `the endpoint failed (${error.message})`); });
        request.end(payload);
    };
    channel.on("data", (chunk: Buffer) => {
        if (closed) return;
        if (typeof chunk === "string") chunk = Buffer.from(chunk);
        let start = 0;
        while (start <= chunk.length) {
            const newline = chunk.indexOf(0x0a, start);
            const end = newline === -1 ? chunk.length : newline;
            const piece = chunk.subarray(start, end);
            if (oversized === null) {
                if (pieceBytes + piece.length > BRIDGE_MAX_FRAME_BYTES) {
                    const head = Buffer.concat([...pieces, piece.subarray(0, 64)]).subarray(0, 64).toString("latin1");
                    const match = /^\{"id":(\d{1,15}),/.exec(head);
                    oversized = { id: match ? frameId(Number(match[1])) : null };
                    pieces = [];
                    pieceBytes = 0;
                } else if (piece.length) {
                    pieces.push(Buffer.from(piece));
                    pieceBytes += piece.length;
                }
            }
            if (newline === -1) break;
            if (oversized !== null) {
                refuse(oversized.id, 413, `an endpoint frame may be at most ${BRIDGE_MAX_FRAME_BYTES} bytes`);
                oversized = null;
            } else {
                const line = Buffer.concat(pieces);
                pieces = [];
                pieceBytes = 0;
                try { handle(line); } catch (error) { refuse(null, 500, `the frame could not be handled (${errorText(error)})`); }
            }
            start = newline + 1;
        }
    });
    channel.on("error", () => { /* the script closed its end; close() tears the bridge down */ });
    return {
        close() {
            if (closed) return;
            closed = true;
            for (const request of inflight) request.destroy();
            inflight.clear();
            pieces = [];
            channel.destroy();
        },
    };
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
    const scrub = request.credentialScrub === true;
    let unshare: string | null = null;
    if (scrub) {
        // No scrubbed run without a private network namespace (no route to the token endpoint); this run only.
        const sandbox = await scriptSandboxAvailable();
        if (!sandbox.ok) throw new ScriptSandboxUnavailableError(`${SCRIPT_NETWORK_ISOLATION_UNAVAILABLE_MESSAGE}. ${sandbox.reason}`);
        unshare = sandbox.unshare;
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
                // A credential request never reaches a tool. A scrubbed (identity) script needs user auth, which
                // does not exist yet; any other script cannot request credentials. Never the worker's identity.
                if (name === SCRIPT_CREDENTIAL_TOOL) {
                    throw scriptToolError(scrub ? IDENTITY_USER_AUTH_UNAVAILABLE_MESSAGE : CREDENTIAL_REQUEST_UNSUPPORTED_MESSAGE);
                }
                if (scrub && looksLikeCredentialTool(name)) throw scriptToolError(IDENTITY_USER_AUTH_UNAVAILABLE_MESSAGE);
                const result = await retryWorkflowPackageCheck(name, () => request.callTool({ name, arguments: args }),
                    { deadline: startedAt + node.timeoutSeconds * 1000, isStopped: () => !acceptingToolCalls });
                const normalized = toJsonSafe(result);
                const oversized = oversizedToolResult(name, JSON.stringify(normalized));
                if (oversized) throw new Error(oversized);
                const failure = body?.throwOnFailure === true ? failedToolResult(name, normalized) : null;
                if (failure) {
                    toolCalls.push({ name, ok: false, durationMs: Date.now() - callStarted, error: failure.message });
                    reply(200, { ok: false, error: failure.message, ...(failure.code ? { code: failure.code } : {}), status: failure.status, result: normalized });
                    return;
                }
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

    let workDir: string;
    let endpoint: string;
    /** Scrubbed runs: the endpoint's private Unix socket (in endpointDir, outside the work folder), bridged to the script's fd 4. */
    let endpointSocket: string | null = null;
    let endpointDir: string | null = null;
    if (scrub) {
        // The loopback port is out of reach from the script's network namespace, and the script may
        // not create Unix sockets (seccomp), so its endpoint is an inherited pipe (fd 4) that this process bridges to the
        // HTTP endpoint listening on a Unix socket in a private (0700) folder outside the work folder, named in no
        // Landlock rule. The bearer token is still checked by the endpoint.
        // Resolve symlinks (such as /var -> /private/var on macOS) so Node's --permission startup realpath check stays inside workDir.
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-")));
        try {
            endpointDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-endpoint-"));
            fs.chmodSync(endpointDir, 0o700);
            const socketPath = path.join(endpointDir, "endpoint.sock");
            if (Buffer.byteLength(socketPath) > 100) {
                throw new ScriptSandboxUnavailableError(`the script's endpoint socket path is too long (${Buffer.byteLength(socketPath)} bytes); use a shorter temp folder`);
            }
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(socketPath, () => resolve());
            });
            fs.chmodSync(socketPath, 0o600);
            endpointSocket = socketPath;
        } catch (error) {
            server.close();
            fs.rmSync(workDir, { recursive: true, force: true });
            if (endpointDir) fs.rmSync(endpointDir, { recursive: true, force: true });
            throw error;
        }
        endpoint = SCRUBBED_ENDPOINT;
    } else {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = (server.address() as AddressInfo).port;
        // Resolve symlinks (such as /var -> /private/var on macOS) so Node's --permission startup realpath check stays inside workDir.
        workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pilotswarm-script-")));
        endpoint = `http://127.0.0.1:${port}`;
    }

    let boundaryCleanup: (() => void) | null = null;
    try {
        let env: Record<string, string> = {};
        if (scrub) {
            env = buildScrubbedScriptEnv({ workDir, endpoint, token, sessionId: request.sessionId, nodeId: node.id });
            const problem = scrubbedEnvProblem(env);
            if (problem !== null) throw new ScriptSandboxUnavailableError(`the script's environment was refused: ${problem}`);
        }
        // Security item 3: the Node permission model is not an OS boundary. A scrubbed script also runs under Landlock and a
        // seccomp filter (setpriv inside the unshare'd namespace), confirmed for this work folder (with the script's own
        // environment) by a preflight before anything of the script is written or started; no confirmation refuses this run
        // (never an unsandboxed fallback).
        let boundary: ScriptFsBoundary | null = null;
        if (scrub) {
            const confirmed = await confirmScriptFsBoundary(unshare!, workDir, executable, { env });
            if (!confirmed.ok) throw new ScriptSandboxUnavailableError(`${SCRIPT_FS_BOUNDARY_UNAVAILABLE_MESSAGE}. ${confirmed.reason}`);
            boundary = confirmed.boundary;
            boundaryCleanup = confirmed.cleanup;
        }
        const scriptPath = path.join(workDir, "script.mjs");
        fs.writeFileSync(scriptPath, `${SCRIPT_PRELUDE}\n${node.source}\n`, { mode: 0o600 });

        if (!scrub) {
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
                PILOTSWARM_WORKFLOW_ENDPOINT: endpoint,
                PILOTSWARM_WORKFLOW_TOKEN: token,
                PILOTSWARM_WORKFLOW_SESSION_ID: request.sessionId,
                PILOTSWARM_WORKFLOW_NODE_ID: node.id,
            });
        }
        // Node's permission model is always on (no switch turns it off); a scrubbed run adds the kernel (Landlock) boundary on
        // top of it.
        const args = ["--permission", `--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`, ...NETWORK_GRANT, scriptPath];
        // A scrubbed script gets exactly these flags (checked), run by unshare in a new network namespace under the
        // confirmed Landlock boundary (setpriv), on the node that boundary names.
        let command = executable;
        let commandArgs = args;
        if (scrub) {
            const problem = scrubbedPermissionProblem(args, workDir, ["script.mjs"]);
            if (problem !== null) throw new ScriptSandboxUnavailableError(`the script's file permissions were refused: ${problem}`);
            if (!boundary) throw new ScriptSandboxUnavailableError(`${SCRIPT_FS_BOUNDARY_UNAVAILABLE_MESSAGE}. The boundary was not confirmed.`);
            ({ command, args: commandArgs } = boundedSpawn(unshare!, boundary, args));
        }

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
                // Stage 2.4 (PR 235 6e2a1fec): on POSIX the script leads its own process group, so stopping it, or its end,
                // also ends what it started that left its process tree (a daemon reparented to init).
                const groupLeader = process.platform !== "win32";
                const child = spawn(command, commandArgs, {
                    cwd: workDir,
                    env,
                    // fd 3: the failure pipe; fd 4 (scrubbed runs): the endpoint pipe.
                    stdio: scrub ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
                    windowsHide: true,
                    detached: groupLeader,
                });
                const endpointPipe = scrub ? child.stdio[SCRUBBED_ENDPOINT_FD] as Duplex | null | undefined : null;
                if (!child.stdin || !child.stdout || !child.stderr || !child.stdio[3] || (scrub && (!endpointPipe || !endpointSocket))) {
                    child.kill("SIGKILL");
                    throw new WorkflowExecutionError(`Script state '${node.id}' did not open its standard streams.`);
                }
                const bridge = scrub ? bridgeEndpointPipe(endpointPipe!, endpointSocket!) : null;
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
                    // The script is gone (every stdio, its endpoint pipe included, has closed): tear the bridge down.
                    bridge?.close();
                };
                child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
                child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
                child.stdio[3].on("data", (chunk: Buffer) => failurePipe.push(chunk));
                child.on("error", (error: NodeJS.ErrnoException) => {
                    settle();
                    reject(error.code === "ENOENT"
                        ? (scrub
                            ? new ScriptSandboxUnavailableError(`${SCRIPT_NETWORK_ISOLATION_UNAVAILABLE_MESSAGE}. unshare ('${command}') `
                                + "or the sandbox's setpriv or node is not there.")
                            : new WorkflowExecutionError(`Script state '${node.id}' did not start: this worker's Node ('${executable}') is not there.`))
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
        fs.rmSync(workDir, { recursive: true, force: true });
        if (endpointDir) fs.rmSync(endpointDir, { recursive: true, force: true });
        boundaryCleanup?.();
    }
}
