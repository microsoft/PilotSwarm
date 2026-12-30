import { randomBytes } from "node:crypto";
import { assertJsonValue, WorkflowJsonError } from "./json.js";
import { retryWorkflowPackageCheck, WorkflowPackageToolError, WorkflowTemporaryToolError } from "./package-pins.js";
import { WorkflowToolChangedError } from "./tool-policy.js";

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

/** Most tool calls one node execution may make. */
export const SCRIPT_NODE_MAX_TOOL_CALLS = 500;
const TOOL_RESULT_MAX_BYTES = 1024 * 1024;
/**
 * "invalid": the script reported a result that is not plain JSON
 * (through setResult, the endpoint or its final stdout line). "not_started":
 * the caller's entry boundary refused to start the script.
 */
export type ScriptResultSource = "reported" | "stdout" | "exit" | "timeout" | "cancelled" | "invalid" | "not_started";

export interface ScriptToolCallRecord {
    name: string;
    ok: boolean;
    durationMs: number;
    error?: string;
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
    /** What a script in a sandbox left running, without a proof of its end. */
    leftRunning?: string;
    /** Why nobody knows whether it left something. */
    cleanUpError?: string;
    /** Why the reported result is not plain JSON (resultSource "invalid"). */
    problem?: string;
    /** A typed host refusal, never inferred from script-authored stderr. */
    toolFailure?: { message: string; details: WorkflowPackageToolError["details"] | WorkflowTemporaryToolError["details"] };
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

export function errorText(error: unknown): string {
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

/** How the process of a script ended. */
export interface ScriptEnd {
    exitCode: number | null;
    stdoutTail: string;
    stderrTail: string;
    stderrCut: boolean;
    /** What the script wrote to file descriptor 3. */
    failurePipe: string;
    /** Why the caller ended the script; absent: it ended by itself. */
    stopped?: "cancelled" | "timeout";
}

/** The answers to the requests of one script, and its result. The process can run on this worker or in a sandbox. */
export class ScriptAnswers {
    readonly startedAt = Date.now();
    readonly toolCalls: ScriptToolCallRecord[] = [];
    private admitted = 0;
    private accepting = true;
    private reported: { outcome: string; output: unknown; invalid?: string } | null = null;
    private readonly packageFailures = new Map<string, NonNullable<RunScriptNodeResult["toolFailure"]>>();

    constructor(private readonly node: WorkflowScriptState, private readonly callTool: (call: ScriptToolCall) => Promise<unknown>) {}

    /** The script stops: no new tool call. */
    stop(): void {
        this.accepting = false;
    }

    /** Answers one `POST` of the script. `body` is parsed JSON. */
    async answer(route: string, body: any): Promise<{ status: number; body: Record<string, unknown> }> {
        if (route === "/result") {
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
                this.reported = { outcome, output: null, invalid: problem };
                return { status: 400, body: { ok: false, error: problem } };
            }
            this.reported = { outcome, output: Object.hasOwn(body, "output") ? body.output : null };
            return { status: 200, body: { ok: true, result: null } };
        }
        if (route === "/tool") {
            if (!this.accepting) return { status: 409, body: { ok: false, error: "Workflow state is stopping" } };
            const name = typeof body?.name === "string" ? body.name.trim() : "";
            if (!name) return { status: 400, body: { ok: false, error: "name is required" } };
            if (this.admitted >= SCRIPT_NODE_MAX_TOOL_CALLS) {
                return { status: 429, body: { ok: false, error: `a node may make at most ${SCRIPT_NODE_MAX_TOOL_CALLS} tool calls` } };
            }
            const rawArguments = body?.arguments === undefined ? {} : body.arguments;
            const argumentsProblem = rawArguments === null || typeof rawArguments !== "object" || Array.isArray(rawArguments)
                ? "arguments must be a JSON object" : plainJsonProblem(rawArguments, "arguments");
            if (argumentsProblem) {
                return { status: 400, body: { ok: false, error: argumentsProblem } };
            }
            const args = rawArguments as Record<string, unknown>;
            const callStarted = Date.now();
            this.admitted++;
            try {
                const result = await retryWorkflowPackageCheck(name, () => this.callTool({ name, arguments: args }),
                    { deadline: this.startedAt + this.node.timeoutSeconds * 1000, isStopped: () => !this.accepting });
                const normalized = toJsonSafe(result);
                const oversized = oversizedToolResult(name, JSON.stringify(normalized));
                if (oversized) throw new Error(oversized);
                const failure = body?.throwOnFailure === true ? failedToolResult(name, normalized) : null;
                if (failure) {
                    this.toolCalls.push({ name, ok: false, durationMs: Date.now() - callStarted, error: failure.message });
                    return { status: 200, body: { ok: false, error: failure.message, ...(failure.code ? { code: failure.code } : {}), status: failure.status, result: normalized } };
                }
                this.toolCalls.push({ name, ok: true, durationMs: Date.now() - callStarted });
                return { status: 200, body: { ok: true, result: normalized } };
            } catch (error) {
                const message = errorText(error);
                const reportedError = oversizedToolResult(name, JSON.stringify(message)) ?? message;
                const typed = error instanceof WorkflowPackageToolError || error instanceof WorkflowTemporaryToolError;
                const failureId = typed ? randomBytes(16).toString("hex") : undefined;
                if (failureId && typed) {
                    this.packageFailures.set(failureId, { message: reportedError, details: error.details });
                }
                const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
                this.toolCalls.push({ name, ok: false, durationMs: Date.now() - callStarted, error: reportedError });
                const change = error instanceof WorkflowToolChangedError ? error.changes[0] : null;
                return { status: 200, body: { ok: false, error: reportedError, ...(code ? { code } : {}), ...(failureId ? { failureId } : {}),
                    ...(change ? { toolChange: { tool: change.tool, kind: change.kind } } : {}) } };
            }
        }
        return { status: 404, body: { ok: false, error: "unknown route" } };
    }

    /** The result of the state, after the process ended. */
    result(end: ScriptEnd): RunScriptNodeResult {
        const common = {
            exitCode: end.exitCode,
            durationMs: Date.now() - this.startedAt,
            stdoutTail: end.stdoutTail,
            stderrTail: end.stderrTail,
            ...(end.stderrCut ? { stderrCut: true } : {}),
            toolCalls: this.toolCalls,
        };
        if (end.stopped === "cancelled") {
            return { ...common, outcome: "cancelled", output: null, resultSource: "cancelled" };
        }
        if (end.stopped === "timeout") {
            return { ...common, outcome: "timeout", output: { timeoutSeconds: this.node.timeoutSeconds }, resultSource: "timeout" };
        }
        const finalReport = this.reported;
        // The last setResult, else a final stdout result line, else the exit code; every value checked.
        if (finalReport?.invalid !== undefined) {
            return { ...common, outcome: finalReport.outcome, output: null, resultSource: "invalid", problem: finalReport.invalid };
        }
        if (finalReport) return { ...common, outcome: finalReport.outcome, output: finalReport.output, resultSource: "reported" };
        const line = lastJsonResultLine(end.stdoutTail);
        if (line) {
            const problem = plainJsonProblem(line.output, "output");
            if (problem) return { ...common, outcome: line.outcome, output: null, resultSource: "invalid", problem };
            return { ...common, outcome: line.outcome, output: line.output, resultSource: "stdout" };
        }
        if (end.exitCode === 0) {
            const text = end.stdoutTail.trim();
            return { ...common, outcome: "success", output: text ? text : null, resultSource: "exit" };
        }
        // The bounded plain pipe carries only identities that `answer` issued, never handles or details of the script.
        let toolFailure: RunScriptNodeResult["toolFailure"];
        for (const line of end.failurePipe.split("\n")) {
            if (/^[0-9a-f]{32}$/.test(line)) toolFailure = this.packageFailures.get(line) ?? toolFailure;
        }
        return {
            ...common,
            outcome: "failure",
            output: { exitCode: end.exitCode, stderr: end.stderrTail.trim().slice(-4_096) },
            resultSource: "exit",
            ...(toolFailure ? { toolFailure } : {}),
        };
    }
}
