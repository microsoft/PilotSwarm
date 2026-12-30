/**
 * What the model gets when a turn starts again, for example after a restart of the worker: the calls that the earlier
 * attempt already ran in the sandbox. The conversation of that attempt is lost, and only the journal knows them.
 */
import type { ManagedToolCallRecord, ManagedToolCallsOfTurn } from "./tools-sandbox-journal.js";
import { OTHER_FILES_AFTER_RESTART, SKILL_FILES_CALL, formatManagedToolResultForModel, wordsWithoutContent } from "./tools-sandbox-call-end.js";
import { isChecksumOnlyArguments } from "./tools-sandbox-journal.js";
import { shellIdOf, type ToolsSandboxManagedResult } from "./tools-sandbox.js";

export const EARLIER_CALLS_LISTED = 20;
const TEXT_LIMIT = 400;
/** Of the whole block. The words around the list need less than 1,000. */
const LIST_LIMIT = 12_000 - 1_000;

/** Line ends that JSON leaves as they are. */
const oneLine = (json: string): string =>
    json.replace(/[\u0085\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

function startOf(text: string): string {
    // A pair of surrogates that is cut in half would make the request to the model invalid.
    return text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** As JSON text: one line, so nothing in a result can look like the end of the block. */
const quoted = (text: string): string => startOf(oneLine(JSON.stringify(text.slice(0, TEXT_LIMIT))));

const argumentsOf = (call: ManagedToolCallRecord): string | null =>
    (call.argumentsCanonical === null || isChecksumOnlyArguments(call) ? null : startOf(oneLine(call.argumentsCanonical)));

/** For a write without a result that still holds its folders. The start of a turn does not wait for one of another turn. */
export const describeMayStillRun = (call: ManagedToolCallRecord): string =>
    `An earlier command may still run and change files: ${[call.toolName, argumentsOf(call)].filter(Boolean).join(" ")}. You get no message when it ends. Check what it did before you use its files or run it again.`;

/** Its exit code, its output handle and the state of its command are named apart from the text, which can be cut. */
const resultOf = (call: ManagedToolCallRecord) => (call.status === "completed" && call.outcome
    ? formatManagedToolResultForModel({ ...call.outcome as object, exitCode: undefined, outputHandle: undefined, jobTreeState: "exited" } as ToolsSandboxManagedResult)
    : null);

/** A call of the agent that worked. The copy of a skill's files is a step of another tool, and nobody asked for it. */
export const callSucceeded = (call: ManagedToolCallRecord): boolean =>
    resultOf(call)?.resultType === "success" && !call.exitCode && !call.sourceCallId.includes(SKILL_FILES_CALL);

function describeCall(call: ManagedToolCallRecord): string {
    const outcome = call.outcome as (Partial<ToolsSandboxManagedResult> & { error?: unknown }) | null;
    const result = resultOf(call);
    const text = result?.textResultForLlm ?? (call.contentRemoved ? wordsWithoutContent(call) : typeof outcome?.error === "string" ? outcome.error : "");
    // The call answered while its command went on in the background, so the text is what it had written until then.
    const answeredEarly = result !== null && outcome?.jobTreeState !== undefined && outcome.jobTreeState !== "exited";
    const endedSince = answeredEarly && call.jobTreeState === "exited";
    const shellId = answeredEarly ? shellIdOf(call) : undefined;
    const facts = [
        call.toolName,
        call.status !== "pending" ? call.status : call.cancelRequested ? "its end was ordered, and it may still run" : "still running",
        ...(result && result.resultType !== "success" ? ["tool failed"] : []),
        ...(call.exitCode !== null ? [`exit code ${call.exitCode}`] : []),
        ...(call.status === "completed" && call.jobTreeState === "running" ? [`its command was last seen running in the background at ${call.updatedAt}`] : []),
        ...(call.status === "completed" && call.jobTreeState === "unknown" ? ["its command may still run in the background"] : []),
        ...(endedSince ? ["its command went on in the background and has ended since"] : []),
        ...(shellId !== undefined ? [`shellId: ${quoted(shellId)}`] : []),
        ...(call.outputHandle ? [`outputHandle: ${call.outputHandle}`] : []),
        ...(result?.binaryResultsForLlm?.length ? ["with an image that is not shown here"] : []),
    ];
    return `- ${facts.join(", ")}\n  arguments: ${argumentsOf(call) ?? "not shown, the journal keeps only their checksum"}\n  result: ${text ? quoted(text) : "no output"}`
        + (endedSince ? `\n  This is only the beginning of its output. ${shellId === undefined ? "" : "read_bash with its shellId may still have the rest. "}`
            + "Otherwise only the files that the command wrote have it. Do not run the command again for its output." : "");
}

/** The block before the prompt, or null when the earlier attempt ran no call in the sandbox. */
export function describeEarlierCalls({ calls, total, restarted }: ManagedToolCallsOfTurn): string | null {
    if (total === 0) return null;
    const lines: string[] = [];
    let size = 0;
    for (const call of calls.slice(-EARLIER_CALLS_LISTED).reverse()) {
        const line = describeCall(call);
        size += line.length + 1;
        if (size > LIST_LIMIT) break;
        lines.unshift(line);
    }
    const hidden = total - lines.length;
    return [
        // The next turn can be the same task again, or another message that came meanwhile, so the words must be true for both. They were
        // tried with real models: a softer "do not run them again" repeats a deployment, a harder one skips the next build.
        "[RECOVERED_MANAGED_TOOL_OUTCOMES] Work in this session was interrupted. These tool calls already ran in the sandbox for it, also those of its"
            + " sub-agents. The message below can be the one that asked for them: then they are done, so do not run them again, and use their results."
            + " Only if it asks for something that came after these calls, it may need the same command again.",
        "Long texts are cut. A call that failed or was cancelled, or that has an exit code above 128, may have been stopped"
            + " by the interruption: check what it left behind before you run it again.",
        // An earlier attempt can have read it, but its conversation is lost.
        ...(restarted ? ["The sandbox was restarted: the processes from before are gone. Its mounted folders are kept. " + OTHER_FILES_AFTER_RESTART] : []),
        ...(hidden > 0 ? [`${hidden} older call${hidden === 1 ? " is" : "s are"} not listed.`] : []),
        ...lines,
        "[/RECOVERED_MANAGED_TOOL_OUTCOMES]",
    ].join("\n");
}
