import type { CopilotSession } from "@github/copilot-sdk";
import { admittedWorkflowToolGrant, compareWorkflowTool, resolveWorkflowTool, validateWorkflowToolArguments, workflowToolGrant,
    type WorkflowToolGrant } from "./tool-policy.js";
import { WORKFLOW_TOOL_CONCURRENCY_MESSAGE } from "./script-analysis.js";
import { ToolsSandboxError, type ToolsSandboxCatalog, type ToolsSandboxExecutionClass, type ToolsSandboxWorkspace } from "../tools-sandbox.js";
import { deriveInjectiveWorkflowCallId, isCliToolResult } from "../tools-sandbox-routing.js";
import type { ToolsSandboxDispatcher, ToolsSandboxTurnDefinitions } from "../tools-sandbox-journal.js";
import { redactThenClip } from "./redact.js";

export interface WorkflowManagedSandboxOptions {
    sessionId: string;
    dispatcher: ToolsSandboxDispatcher;
    catalog: ToolsSandboxCatalog;
    workspace?: ToolsSandboxWorkspace | null;
    /** Workflow call identity components: inputs to the deterministic callId tuple. */
    workflowRunId: string;
    nodeExecutionId: string;
    attempt: number;
    /** "read" or "write" for a tool of the sandbox, "worker" for a tool of the platform that runs on the Worker. */
    classifyExecution: (toolName: string) => ToolsSandboxExecutionClass | "worker" | "refuse";
    /**
     * Refuses (throws) a call that the session's identity may not make now. The dispatcher skips the tool's handler, which
     * checks this for every other call.
     */
    checkIdentity?: (toolName: string) => Promise<void>;
    /** The tool definitions that `classifyExecution` reads. */
    definitions?: ToolsSandboxTurnDefinitions;
    /** The channel of the script, when the script runs in the sandbox too: no call of it takes another one. */
    ownLeaseEpoch?: () => number | undefined;
    /** Ends a call of an ended script in its own turn, if its tool shares a process with the calls of other scripts. */
    endInTurn?: (callId: string, toolName: string) => Promise<void>;
}

export interface WorkflowToolExecutor {
    call(name: string, args: Record<string, unknown>, observer?: WorkflowToolCallObserver): Promise<unknown>;
    /** A call that this handle sent to a sandbox, in words for a person: its tool and its command. */
    describeSandboxCall?(callId: string): string | undefined;
    close(): Promise<void>;
}

/**
 * Workflow Simplified stage 2.4 (FU-25): told when a call's turn on the (possibly shared) tool session begins, so its
 * real run window (start to settle) can be recorded; a call that never gets its turn never calls it.
 */
export interface WorkflowToolCallObserver {
    started?: (atMs: number) => void;
    annotation?: (tool: string, hash: string) => Promise<void>;
}

export interface WorkflowToolExecutorOptions {
    session: Pick<CopilotSession, "rpc" | "abort">;
    grants: WorkflowToolGrant[];
    excludedTools?: string[];
    /** Recheck authority before every invocation, not only session creation. */
    authorize: (name: string) => Promise<void>;
    /**
     * Stop only this handle's background work, disconnect, then release its folders. Called once, after this handle's
     * own call has ended; `settled` is false when that call did not end after its abort within the cleanup deadline.
     */
    dispose: (outcome: { settled: boolean }) => Promise<void>;
    invocationPrefix: string;
    /** Bind host provenance to this RPC call only; release it when the call settles or its executor closes. */
    bindInvocation?: (toolCallId: string, toolName: string) => () => void;
    maxCalls?: number;
    cleanupTimeoutMs?: number;
    /**
     * Run one call when its turn comes on a session other handles share (workflow RT-2, E1b): the call's checks,
     * authority and native execution all happen in its turn. Unset: the call runs at once.
     */
    serially?: <T>(run: () => Promise<T>) => Promise<T>;
    /** The script ended (E1b): a call that has not started never starts. */
    signal?: AbortSignal;
    /**
     * What else stops a call that has not started (E1b-R2): it throws to refuse. Called when the call's turn comes,
     * after its authorization and again just before the native execution.
     */
    check?: () => void;
    /** For a script in a sandbox: refuses unless the step still waits for the result of this attempt. Asked just before a tool of the Worker runs. */
    atDoor?: () => Promise<void>;
    /**
     * When set (managed sandbox Workflow session), tool calls execute through
     * ToolsSandboxManaged with durable call journaling and checkout writer
     * reservations instead of local worker RPC. Omitted for `{ kind: "null" }`.
     */
    managedSandbox?: WorkflowManagedSandboxOptions;
}

async function cleanupWithin<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([work, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Workflow tool cleanup timed out.")), timeoutMs);
        })]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Most bytes read for one long result. The text, the parts and the object of a result can hold the same value of 1 MiB. */
const SANDBOX_RESULT_MAX_BYTES = 16 * 1024 * 1024;
const SANDBOX_RESULT_PAGE_BYTES = 256 * 1024;

/**
 * The value of a sandbox call for the script, in the form that a tool on the Worker gives. A provider keeps a result over
 * its limit as JSON and sends `{ truncated, totalBytes, preview }` in its place, without a handle if it kept nothing. Another handle holds what the tool itself
 * cut, for example the full log of a shell: then the text of the tool counts, as on the Worker.
 */
export async function sandboxToolResult(
    { result, outputHandle }: { readonly result: unknown; readonly outputHandle?: string },
    read: (handle: string, offset: number, limit: number) => Promise<Uint8Array>,
): Promise<unknown> {
    let value = result;
    const kept = result as { truncated?: unknown; totalBytes?: unknown; preview?: unknown } | null;
    if (kept?.truncated === true && typeof kept.totalBytes === "number" && typeof kept.preview === "string") {
        const total = kept.totalBytes;
        if (outputHandle === undefined || total > SANDBOX_RESULT_MAX_BYTES) {
            throw new Error(`The tool result is ${total} bytes. A script can read at most ${SANDBOX_RESULT_MAX_BYTES}. Use paging or request a smaller result.`);
        }
        const pages: Uint8Array[] = [];
        for (let offset = 0; offset < total;) {
            const page = await read(outputHandle, offset, Math.min(SANDBOX_RESULT_PAGE_BYTES, total - offset));
            if (page.byteLength === 0) throw new Error(`The tool result ends after ${offset} of ${total} bytes.`);
            pages.push(page);
            offset += page.byteLength;
        }
        value = JSON.parse(Buffer.concat(pages).toString("utf8"));
    }
    return isCliToolResult(value) ? workflowToolResult(value as ToolResult) : value;
}

type ToolResult = Awaited<ReturnType<CopilotSession["rpc"]["tools"]["execute"]>>;

export function workflowToolResult(result: ToolResult): unknown {
    if (typeof result === "string") return result;
    if (result.resultType !== "success") {
        throw new Error(result.error || result.textResultForLlm || `Tool returned ${result.resultType}.`);
    }
    const completedShell = result.contents?.some(content => (content as { type?: string })?.type === "shell_exit");
    if (completedShell && result.textResultForLlm !== undefined) return result.textResultForLlm;
    if (result.structuredContent !== undefined) return result.structuredContent;
    if (result.contents?.length || result.binaryResultsForLlm?.length) {
        return {
            text: result.textResultForLlm,
            ...(result.contents ? { contents: result.contents } : {}),
            ...(result.binaryResultsForLlm ? { binaryResults: result.binaryResultsForLlm } : {}),
        };
    }
    return result.textResultForLlm;
}

/**
 * No prompt is sent: the native CLI pipeline executes an already-selected tool.
 *
 * On a shared session (`serially`, workflow RT-2 and E1b), a call waits for its turn; when its turn comes it is
 * refused if this handle was closed, its script ended or `check` refuses, then authority is checked, then the same
 * refusals are checked again after the authorization and just before it runs (E1b-R2). A close rejects a
 * call still waiting at once (its turn then runs nothing); a call whose turn has begun settles with its own outcome. A
 * close aborts the session only while this handle's own call runs,
 * waits for the whole turn of a call that began to end (on a shared session, the turn gives the tasks the call started
 * to this handle after the call; E1c-R2), and only then disposes the handle.
 */
export async function createWorkflowToolExecutor(options: WorkflowToolExecutorOptions): Promise<WorkflowToolExecutor> {
    await options.session.rpc.tools.initializeAndValidate();
    const initial = await options.session.rpc.tools.getCurrentMetadata();
    if (!initial.tools) throw new Error("The Copilot runtime did not initialize a workflow tool catalog.");
    let closed = false;
    let calls = 0;
    let active = false;
    /** This handle's call runs its checks or its native execution. */
    let running = false;
    /**
     * The turn of this handle's call once it has begun, until the turn has ended (E1c-R2): on a shared session the turn
     * goes on after the call, to give the tasks the call started to this handle, and a close waits for that.
     */
    let turnInProgress: { done: Promise<void> | null } | null = null;
    let closePromise: Promise<void> | undefined;
    let releaseInvocation: (() => void) | undefined;
    const sandboxCalls = new Map<string, string>();
    /** Rejects this handle's call while it still waits for its turn (G1b): a close turns such a call away at once. */
    let rejectPending: (() => void) | null = null;
    const ended = () => options.signal?.aborted === true;
    const refuse = () => {
        if (closed) throw new Error("Workflow tool executor was cancelled.");
        if (ended()) throw new Error("The script ended; its workflow tool call did not run.");
        options.check?.();
    };
    return {
        async call(name, args, observer) {
            if (closed) throw new Error("Workflow tool executor is closed.");
            if (ended()) throw new Error("The script ended; its workflow tool call did not run.");
            if (active) throw new Error(WORKFLOW_TOOL_CONCURRENCY_MESSAGE);
            if (calls >= (options.maxCalls ?? 100)) throw new Error("Workflow tool call limit exceeded.");
            calls++;
            active = true;
            const invocationId = `${options.invocationPrefix}/${calls}`;
            const token: { done: Promise<void> | null } = { done: null };
            // A call that has not begun its turn is rejected by a close at once ("closed"); once its turn has begun it
            // settles with its own outcome: its result, the refusal of a later check ("was cancelled") or the abort's error.
            let started = false;
            let rejectThis!: (error: Error) => void;
            const closedFirst = new Promise<never>((_, reject) => { rejectThis = reject; });
            closedFirst.catch(() => undefined);
            rejectPending = () => { if (!started) rejectThis(new Error("Workflow tool executor is closed.")); };
            const execute = async () => {
                started = true;
                // Its turn: a closed handle or an ended script never starts the call (VR-1).
                refuse();
                // FU-25: its real run window begins now (after any wait for its turn on a shared session).
                try { observer?.started?.(Date.now()); } catch { /* an observer never fails the call */ }
                turnInProgress = token;
                running = true;
                try {
                    await options.authorize(name);
                    refuse();
                    const current = await options.session.rpc.tools.getCurrentMetadata();
                    if (!current.tools) throw new Error("The Copilot tool catalog is unavailable.");
                    const tool = resolveWorkflowTool(name, options.grants, current.tools, options.excludedTools);
                    if (observer?.annotation) {
                        const grant = admittedWorkflowToolGrant(name, options.grants, options.excludedTools);
                        const now = workflowToolGrant(tool);
                        if (compareWorkflowTool(grant, now)?.kind === "description") {
                            await observer.annotation(grant.name, `${now.schemaHash}:${now.descriptionHash ?? ""}`);
                        }
                    }
                    validateWorkflowToolArguments(tool.name, args);
                    refuse();
                    const unbind = options.bindInvocation?.(invocationId, tool.name);
                    releaseInvocation = unbind;
                    try {
                        const ms = options.managedSandbox;
                        const executionClass = ms?.classifyExecution(tool.name) ?? "worker";
                        if (executionClass === "refuse") {
                            throw new ToolsSandboxError({
                                code: "FORBIDDEN",
                                retryable: false,
                                message: `Workflow tool "${tool.name}" is not admitted for managed ToolsSandbox execution.`,
                            });
                        }
                        if (ms && executionClass !== "worker") {
                            await ms.checkIdentity?.(tool.name);
                            refuse();
                            // TLA+: docs/formal/workflow/tool-invocation/WorkflowToolInvocation.tla Bind, Callback, DeliverResult
                            const derived = deriveInjectiveWorkflowCallId({
                                workflowRunId: ms.workflowRunId,
                                nodeExecutionId: ms.nodeExecutionId,
                                attempt: ms.attempt,
                                callOrdinal: calls,
                            });
                            sandboxCalls.set(derived.callId, redactThenClip(typeof args.command === "string" ? `${tool.name} ${JSON.stringify(args.command)}` : tool.name, 300));
                            const invoked = ms.dispatcher.invoke({
                                sessionId: ms.sessionId,
                                role: "agent",
                                callId: derived.callId,
                                turnId: null,
                                sourceCallId: derived.sourceCallId,
                                name: tool.name,
                                arguments: args,
                                executionClass,
                                ...(ms.definitions ? { definitions: ms.definitions } : {}),
                                catalog: ms.catalog,
                                workspace: ms.workspace,
                                resultForm: "script",
                                checksumOnlyArguments: true,
                                ...(ms.nodeExecutionId ? { workflowStep: { nodeExecutionId: ms.nodeExecutionId, attempt: ms.attempt } } : {}),
                                ...(ms.ownLeaseEpoch?.() !== undefined ? { ownLeaseEpoch: ms.ownLeaseEpoch() } : {}),
                                signal: options.signal,
                            });
                            const managedResult = await invoked.catch(async (error: unknown) => {
                                // Before the next call has its turn: to end this one can end the server that both use.
                                if (ended()) await ms.endInTurn?.(derived.callId, tool.name);
                                throw error;
                            });
                            return await sandboxToolResult(managedResult, (handle, offset, limit) => ms.dispatcher.readOutput({
                                sessionId: ms.sessionId, role: "agent", handle, offset, limit, catalog: ms.catalog,
                                ...(ms.ownLeaseEpoch?.() !== undefined ? { ownLeaseEpoch: ms.ownLeaseEpoch() } : {}),
                                ...(ms.workspace ? { workspace: ms.workspace } : {}), ...(options.signal ? { signal: options.signal } : {}),
                            }));
                        }
                        // This tool runs here, so no channel stops an old attempt. What was admitted here can still have its effect.
                        await options.atDoor?.();
                        refuse();
                        return workflowToolResult(await options.session.rpc.tools.execute({
                            name: tool.name,
                            arguments: args as Parameters<CopilotSession["rpc"]["tools"]["execute"]>[0]["arguments"],
                            toolCallId: invocationId,
                        }));
                    } finally {
                        unbind?.();
                        if (releaseInvocation === unbind) releaseInvocation = undefined;
                    }
                } finally {
                    running = false;
                }
            };
            const turn = options.serially ? options.serially(execute) : execute();
            const done = turn.then(() => undefined, () => undefined);
            token.done = done;
            void done.then(() => { if (turnInProgress === token) turnInProgress = null; });
            try { return await Promise.race([turn, closedFirst]); }
            finally { active = false; rejectPending = null; }
        },
        describeSandboxCall: callId => sandboxCalls.get(callId),
        close() {
            closePromise ??= (async () => {
                closed = true;
                rejectPending?.();
                releaseInvocation?.();
                releaseInvocation = undefined;
                const executing = running;
                const turnEnd = turnInProgress?.done ?? null;
                const errors: unknown[] = [];
                const deadline = options.cleanupTimeoutMs ?? 10_000;
                let settled = true;
                // Only this handle's own running call is aborted; a call still waiting for its turn never starts.
                if (executing) {
                    try { await cleanupWithin(options.session.abort(), deadline); }
                    catch (error) { errors.push(error); }
                }
                // The whole turn of a call that began, its listing of the tasks it started included (E1c-R2), ends first.
                if (turnEnd) {
                    try { await cleanupWithin(turnEnd, deadline); }
                    catch (error) { errors.push(error); settled = false; }
                }
                // Abort failure must not skip stopping this handle's native background work.
                try { await cleanupWithin(options.dispose({ settled }), deadline); }
                catch (error) { errors.push(error); }
                if (errors.length) {
                    throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join("; "));
                }
            })();
            return closePromise;
        },
    };
}
