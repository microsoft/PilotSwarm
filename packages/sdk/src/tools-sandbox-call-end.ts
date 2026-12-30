/**
 * How a call in a sandbox ended: its words and its form for the model and for the portal. The core, the store and the notes use
 * them, so both always read the same end. This file imports only types: the session catalog loads it.
 */
import type { ToolResultObject } from "@github/copilot-sdk";
import type { ManagedToolCallJobState, ManagedToolCallRecord, ManagedToolCallStatus } from "./tools-sandbox-journal.js";
import type { ToolsSandboxExecutionClass, ToolsSandboxManagedResult } from "./tools-sandbox.js";
import type { CapturedEvent } from "./types.js";

/**
 * The reason of an abort that orders the end of the commands: a Stop, the time limit of the turn, the report of a Workflow step.
 * Every other abort ends only the wait for them. The one who aborts says which it is. This is only for the calls of a turn: a call
 * without a turn (the portal, a Workflow script) has nobody who comes back for it, so every abort of it is an order.
 */
export class EndCommands extends DOMException {
    readonly endsCommands = true;
    constructor(message: string) {
        super(message, "AbortError");
    }
}
/** By its field, because the reason can come from another copy of this module. */
export const ordersEnd = (signal: AbortSignal | undefined): boolean => signal?.aborted === true && (signal.reason as Partial<EndCommands> | undefined)?.endsCommands === true;

/** PilotSwarm does not know the disk of a provider. The "sandbox notes" are the text of formatManagedSandboxProfileInstructions. */
export const OTHER_FILES_AFTER_RESTART =
    "The sandbox notes in your instructions say if other files stay too. If they say nothing about it, the other files are gone.";

/** In the ID of each call that copies the files of a skill, after the ID of the call that loaded the skill. */
export const SKILL_FILES_CALL = ":skill-files:";

/** Added above the `timeoutSeconds` of a command of the portal, for the way of its answer. */
export const CONTROL_COMMAND_DEADLINE_MARGIN_MS = 15_000;
/** After that the portal asks once more, for this long (`_askUntilAnswered`). Then nobody waits for the command. */
const CONTROL_LAST_ASK_MS = 10_000;

/**
 * `open`: the open commands of the portal that has the channel. A take-over would end them. So each one counts until its own time
 * limit, also when that portal is gone. Returns what the other portal says, or undefined when it may take the channel.
 */
export function otherPortalWaits(open: readonly { readonly argumentsCanonical: string | null; readonly ageMs: number }[]): string | undefined {
    const restMs = Math.max(0, ...open.map(({ argumentsCanonical, ageMs }) => {
        const { timeoutSeconds = 60 } = JSON.parse(argumentsCanonical ?? "{}") as { timeoutSeconds?: number };
        return timeoutSeconds * 1000 + CONTROL_COMMAND_DEADLINE_MARGIN_MS + CONTROL_LAST_ASK_MS - ageMs;
    }));
    return restMs === 0 ? undefined
        : `Another portal process runs a command for this session. Try again when it has ended, at the latest in ${Math.ceil(restMs / 1000)} seconds.`;
}

export const CALL_DID_NOT_START = "This call did not start, so nothing of it ran. If it is still needed, run it again.";
/** For a write without a result whose processes have ended. It names no cause: the pod can be gone, or only its program started again. */
export const CALL_WAS_CUT = "This command was cut before it gave a result. It may have run completely, in part or not at all. Check what it did before you run it again.";
/** For a write without a result while something of it may still run. */
export const CALL_MAY_STILL_RUN = "This command gave no result, and it may still run and change files. You get no message when it ends. Check what it did before you use its files or run it again.";
/** For a read. Whether it ran is not known: the program in the sandbox that got it has started again since. */
export const CALL_GAVE_NO_RESULT = "This call gave no result. If it is still needed, run it again.";

export interface ReconciledCallEntry {
    readonly callId: string;
    readonly turnId?: string | null;
    readonly sourceCallId?: string | null;
    readonly toolName: string;
    readonly executionClass: ToolsSandboxExecutionClass;
    readonly status: ManagedToolCallStatus;
    readonly outcome?: ToolsSandboxManagedResult;
    readonly error?: string;
    /** Proven: nothing of the call ran, and nothing of it will. */
    readonly didNotStart?: boolean;
    /** A write without a result: nobody knows how much of it ran. */
    readonly wasCut?: boolean;
}

/** What a call without a result says. Whoever closes its row stores these words, and they stay, also when its tree ends later. */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Words
export function wordsWithoutResult(call: { readonly executionClass: ToolsSandboxExecutionClass; readonly cancelRequested?: boolean }, tree: ManagedToolCallJobState): string {
    if (call.executionClass === "write") return tree === "exited" ? CALL_WAS_CUT : CALL_MAY_STILL_RUN;
    return call.cancelRequested ? "Cancelled before it gave a result." : CALL_GAVE_NO_RESULT;
}

/** What a call says whose arguments and result are removed: how it ended. A call that never had a result says the same words as before. */
export function wordsWithoutContent({ status, executionClass, outcome }: Pick<ManagedToolCallRecord, "status" | "executionClass" | "outcome">): string {
    const end = (outcome as { readonly end?: string } | null)?.end;
    if (end === "neverStarted") return CALL_DID_NOT_START;
    if (end === "noResult") return wordsWithoutResult({ executionClass, cancelRequested: status === "cancelled" }, "exited");
    return `This command ${status === "completed" ? "was completed" : status === "cancelled" ? "was cancelled" : "failed"} before. Its result is no longer kept.`;
}

export function entryOf(row: ManagedToolCallRecord): ReconciledCallEntry {
    const { callId, turnId, sourceCallId, toolName, executionClass, status, contentRemoved } = row;
    const { error, end } = { ...(status === "completed" ? {} : row.outcome ?? {}), ...(contentRemoved ? { error: wordsWithoutContent(row) } : {}) } as { readonly error?: string; readonly end?: "neverStarted" | "noResult" };
    return { callId, turnId, sourceCallId, toolName, executionClass, status,
        ...(status === "completed" ? { outcome: row.outcome as ToolsSandboxManagedResult } : {}),
        ...(error !== undefined ? { error } : {}), ...(end === "neverStarted" ? { didNotStart: true } : {}), ...(end === "noResult" && executionClass === "write" ? { wasCut: true } : {}) };
}

const CLI_TOOL_RESULT_TYPES: ReadonlySet<unknown> = new Set(["success", "failure", "rejected", "denied", "timeout"]);
/** The Copilot CLI's own tool result object, by the rule of the Copilot SDK. */
export function isCliToolResult(value: unknown): value is ToolResultObject {
    const result = value as Partial<ToolResultObject> | null | undefined;
    return typeof result?.textResultForLlm === "string" && CLI_TOOL_RESULT_TYPES.has(result.resultType);
}

/**
 * What the model and the portal get for a sandbox outcome, in the direct answer and after a recovery. The text of the
 * tool comes once, then one `[sandbox]` line with what the text does not say: a failure, the exit code, the output
 * handle, a job that still runs, a restart. That line is always the last one, so a line of the tool cannot pass for it.
 * A result of another shape stays JSON, without loss.
 */
export function formatManagedToolResultForModel(managed: ToolsSandboxManagedResult): ToolResultObject {
    const { result, exitCode, outputHandle, callId, jobTreeState, sandboxNote } = managed;
    const jobExited = jobTreeState === "exited";
    const tool = typeof result === "string" ? { textResultForLlm: result, resultType: "success" } : result;
    if (!isCliToolResult(tool)) {
        const job = jobExited ? {} : { callId, jobTreeState };
        return {
            resultType: "success",
            textResultForLlm: JSON.stringify({ result, exitCode, outputHandle, ...job, sandboxNote: sandboxNote || undefined }),
        };
    }
    const { textResultForLlm: text, resultType, error, sessionLog, binaryResultsForLlm } = tool;
    const lastLine = text.trimEnd().split("\n").at(-1)!;
    // The line that the Copilot CLI puts after the output of a finished command.
    const trailer = /^<shellId: .* completed with exit code (-?\d+)>$/.exec(lastLine);
    const showsFailure = resultType === "success" || Boolean(error && text.includes(error));
    const showsExitCode = exitCode === undefined || trailer?.[1] === String(exitCode);
    const facts = [
        ...(showsFailure ? [] : [error ? `failed: ${error.replace(/\s+/g, " ")}` : "failed"]),
        ...(showsExitCode ? [] : [`exitCode: ${exitCode}`]),
        ...(outputHandle !== undefined ? [`outputHandle: ${outputHandle}`] : []),
        ...(jobExited ? [] : [`callId: ${callId}`, `jobTreeState: ${jobTreeState}`]),
        ...(sandboxNote ? [sandboxNote] : []),
    ];
    if (facts.length === 0 && lastLine.startsWith("[sandbox]")) facts.push("end of the tool's text");
    const line = facts.length > 0 ? `[sandbox] ${facts.join("; ")}` : "";
    return {
        resultType,
        textResultForLlm: [text, line].filter(Boolean).join(text.endsWith("\n") ? "" : "\n"),
        ...(error !== undefined ? { error } : {}),
        ...(sessionLog !== undefined ? { sessionLog } : {}),
        ...(binaryResultsForLlm !== undefined ? { binaryResultsForLlm } : {}),
    };
}

/** A sandbox call that ended while no turn waited for it: the model and the portal get what its direct answer would say. */
export function recoveredToolResult(entry: Pick<ReconciledCallEntry, "outcome" | "error">) {
    if (entry.outcome) return formatManagedToolResultForModel(entry.outcome);
    return { resultType: "failure" as const, textResultForLlm: entry.error ?? "no output", error: entry.error, binaryResultsForLlm: undefined };
}

/**
 * What the portal gets about its end. `status` is the journal's: how the call ended. `success` is the tool's: whether it did its
 * work. Null for a call that copies the files of a skill: the portal never saw its start.
 */
export function recoveredToolEvent(entry: Omit<ReconciledCallEntry, "executionClass">): CapturedEvent | null {
    if (entry.sourceCallId?.includes(SKILL_FILES_CALL)) return null;
    const { resultType, textResultForLlm, error } = recoveredToolResult(entry);
    return {
        eventType: "tool.execution_complete",
        data: {
            toolName: entry.toolName,
            toolCallId: entry.sourceCallId || entry.callId,
            callId: entry.callId,
            recovered: true,
            status: entry.status,
            success: entry.status === "completed" && resultType === "success",
            result: { content: textResultForLlm },
            ...(error !== undefined ? { error } : {}),
            exitCode: entry.outcome?.exitCode,
            outputHandle: entry.outcome?.outputHandle,
            jobTreeState: entry.outcome?.jobTreeState,
        },
    };
}

/** The end of a call for the portal, with the words of its closed row. The calls of a Workflow script have no turn, and the portal never saw their start. */
export function endEventOfCall(row: ManagedToolCallRecord): CapturedEvent | null {
    const event = row.role === "agent" && row.turnId !== null ? recoveredToolEvent(entryOf(row)) : null;
    // The chat finds the card of the command by this ID and the ID of the call.
    return event && { ...event, data: { ...event.data as object, durableSessionId: row.sessionId } };
}
