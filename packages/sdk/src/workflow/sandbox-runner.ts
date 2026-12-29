/**
 * One attempt of a script in the sandbox of its Workflow session. The process runs there. Its requests come here, and
 * ScriptAnswers answers them, as for a script on the worker. The messages: docs/sandboxes/provider-reference.md,
 * "Workflow scripts". A script belongs to one worker and one attempt. Nothing is resumed: a lost attempt ends, and the engine
 * asks again (SandboxScriptWait). The next execution proves that the old script is gone, then starts the next attempt.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla
import { isTransientCmsError } from "../cms-retry.js";
import { isToolsSandboxError, isToolsSandboxProviderError, type ToolsSandboxManagedResult, type ToolsSandboxScriptMessage, type ToolsSandboxScriptReply } from "../tools-sandbox.js";
import type { ToolsSandboxScriptChannel } from "../tools-sandbox-journal.js";
import { isCallOfWorkflowScript, workflowScriptCallId } from "../tools-sandbox-routing.js";
import { sandboxScriptSource, WorkflowExecutionError } from "./runner.js";
import { errorText, type RunScriptNodeResult, type ScriptAnswers, type ScriptEnd, type WorkflowScriptState } from "./script-answers.js";

/** Most attempts of one step. The database counts them. */
export const SANDBOX_SCRIPT_MAX_ATTEMPTS = 3;
/**
 * Most bytes of the code with the inputs and variables; one message carries both. More than any Workflow can have: 256 KiB
 * each of YAML, inputs, input of the step and item of a branch, and 1 MiB of variables.
 */
const START_MAX_BYTES = (2 * 1024 + 128) * 1024;
/** The memory for JavaScript that the sandbox gives a script. */
const SCRIPT_HEAP_MB = 256;
/** How long the sandbox may take to prove that a call is gone, after the first try. The time of the step limits this too. */
const PROOF_WAIT_MS = 90_000;
/**
 * The same after a timeout or a cancellation: the step has its result, and the end of the run cleans up what is left. Also the
 * least time for the proof after a script that ended by itself close to the end of its time, and for a retry that comes late.
 */
const STOPPED_PROOF_WAIT_MS = 10_000;
/** The same for a call that an old worker wrote at the last moment. The place of the new script ends after 60 seconds without a message. */
const LATE_CALLS_WAIT_MS = 30_000;
const EXCHANGE_WAIT_MS = 10_000;
const STOP_POLL_MS = 250;

/** The step has no result yet: the sandbox is full, or this attempt was lost. The engine asks again. */
export class SandboxScriptWait extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = "SandboxScriptWait";
    }
}

/** The sandbox of a Workflow session, for one execution of a script step. */
export interface WorkflowScriptSandbox {
    /**
     * The call that runs a script. It is answered when no process of the script is left. With `heldLeaseEpoch`, it fails with
     * STALE_EPOCH if another worker took the channel since then. Without it, this worker takes the channel, but only while the
     * attempt that this execution saw is the newest one. Otherwise it fails with STALE_EPOCH too.
     */
    run(call: { callId: string; onSend: (channel: ToolsSandboxScriptChannel) => void; signal: AbortSignal; heldLeaseEpoch?: number }): Promise<ToolsSandboxManagedResult>;
    /** The calls that `mine` names and that can still have a process. */
    live(mine: (callId: string) => boolean): Promise<readonly string[]>;
    /**
     * Ends these calls. `left`: those whose end is not proven. With `ownLeaseEpoch`, it fails with STALE_EPOCH unless this
     * worker has the channel with that epoch. Without it, this worker takes the channel as in `run`, which ends the scripts of another one.
     */
    end(callIds: readonly string[], ownLeaseEpoch?: number): Promise<{ left: readonly string[]; leaseEpoch?: number }>;
}

export interface SandboxScriptRequest {
    step: { readonly workflowRunId: string; readonly nodeExecutionId: string };
    node: WorkflowScriptState;
    env: Readonly<Record<string, string>>;
    /** The end of the time of the step (epoch ms). It counts from its start: waiting for a place takes time from it too. */
    deadline: number;
    /** Aborted when the caller gives up, some time after the deadline. Nobody hears the result then: only what is open here ends. */
    limit: AbortSignal;
    /** The attempts before this one, as the database has them. */
    attemptsBefore: number;
    /** What the script reads as `context`. */
    context: Record<string, unknown>;
    answers: ScriptAnswers;
    sandbox: WorkflowScriptSandbox;
    /** Whether the step still waits for its result, and `attemptsBefore` is still its newest attempt. */
    isCurrent: () => Promise<boolean>;
    /** Lets the database admit this attempt. False: the step is decided, or another worker has a newer attempt. */
    allow: () => Promise<boolean>;
    /** The script has its channel: its tool calls use only this one. */
    onChannel: (leaseEpoch: number) => void;
    isCancelled: () => boolean;
    stopTools: () => Promise<void>;
    /** A tool call of this script, in words for a person. */
    describeCall: (callId: string) => string | undefined;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** The answer of `work`, or null when it does not come in time. */
async function within<T>(work: Promise<T>, until: number): Promise<T | null> {
    work.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    // One more millisecond: a timer can end just before the clock shows its time, and then the time does not look over.
    const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, until - Date.now()) + 1); });
    try { return await Promise.race([work, late]); }
    finally { clearTimeout(timer); }
}

/**
 * Ends these calls, and tries again until their end is proven or the time is over. An open call of a tool server waits for the
 * calls of other scripts, so the time for the proof begins after the first try.
 */
async function untilGone(sandbox: WorkflowScriptSandbox, callIds: readonly string[], deadline: number, ownLeaseEpoch?: number)
    : Promise<{ left: readonly string[]; leaseEpoch?: number }> {
    let state = { left: callIds, leaseEpoch: ownLeaseEpoch };
    let until = deadline;
    for (let tries = 0; state.left.length > 0; tries += 1) {
        const ended = await within(sandbox.end(state.left, state.leaseEpoch), until);
        if (!ended) break;
        state = { left: ended.left, leaseEpoch: state.leaseEpoch ?? ended.leaseEpoch };
        if (tries === 0) until = Math.min(until, Date.now() + PROOF_WAIT_MS);
        if (state.left.length > 0 && Date.now() >= until) break;
        if (state.left.length > 0) await sleep(Math.min(1_000, until - Date.now()));
    }
    return state;
}

export async function runScriptInSandbox(request: SandboxScriptRequest): Promise<RunScriptNodeResult> {
    const { step, node, answers, sandbox, attemptsBefore } = request;
    const what = `Script state '${node.id}'`;
    const nothing: ScriptEnd = { exitCode: null, stdoutTail: "", stderrTail: "", stderrCut: false, failurePipe: "" };
    const stopped = (): ScriptEnd["stopped"] => (request.isCancelled() ? "cancelled" : Date.now() >= request.deadline ? "timeout" : undefined);

    const start = { code: sandboxScriptSource(node.source), stdin: JSON.stringify(request.context) };
    const bytes = Buffer.byteLength(start.code) + Buffer.byteLength(start.stdin);
    if (bytes > START_MAX_BYTES) {
        throw new WorkflowExecutionError(`${what} did not start: its code, inputs and variables have ${bytes} bytes. In a sandbox, a script can have at most ${START_MAX_BYTES}.`);
    }
    /** This attempt is lost. */
    const lost = (error: unknown): Error => {
        const code = isToolsSandboxProviderError(error) || isToolsSandboxError(error) ? error.code : null;
        if (code === "ALLOCATION_LOST") return new WorkflowExecutionError(`${what}: its sandbox was lost. ${errorText(error)}`);
        const again = code === "SANDBOX_BUSY" || code === "STALE_EPOCH" || code === "START_CHANGED" || code === "CALL_CONFLICT" || code === "PROVIDER_UNAVAILABLE"
            || (error as { retryable?: unknown } | null)?.retryable === true;
        return again ? new SandboxScriptWait(errorText(error)) : error instanceof Error ? error : new Error(String(error));
    };

    // What older attempts left. This takes the channel once, and keeps it: if another worker has it later, or a newer attempt
    // is there already, the step goes back.
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla Open, KillScripts, OldGone, Stale
    const ofStep = (callId: string) => isCallOfWorkflowScript(callId, step);
    // A cancelled run cleans up at its end. The end of the time counts at once only for a step that never started a script: what
    // an earlier attempt left ends before the step has a result.
    const over = (): ScriptEnd["stopped"] => (attemptsBefore === 0 || request.isCancelled() ? stopped() : undefined);
    if (over()) return answers.result({ ...nothing, stopped: over()! });
    /** The answer of the database. It can be away for a moment. Null: it did not answer in time. */
    const ofDatabase = async <T>(read: () => Promise<T>, until: number): Promise<T | null> => {
        for (;;) {
            try {
                return await within(read(), until);
            } catch (error) {
                if (!isTransientCmsError(error)) throw error;
                if (Date.now() >= until) return null;
                await sleep(Math.min(1_000, until - Date.now()));
            }
        }
    };
    const proofFrom = Date.now();
    const waited = () => `${Math.round((Date.now() - proofFrom) / 1_000)} seconds`;
    const proofEnd = attemptsBefore === 0 ? request.deadline : Math.max(request.deadline, proofFrom + STOPPED_PROOF_WAIT_MS);
    const until = Math.min(proofEnd, proofFrom + PROOF_WAIT_MS);
    const older = await ofDatabase(() => sandbox.live(ofStep), until);
    // Also without an older script: taking the channel ends the script of a newer attempt.
    const isCurrent = older && await ofDatabase(request.isCurrent, until);
    if (over()) return answers.result({ ...nothing, stopped: over()! });
    if (!older || isCurrent === null) {
        throw new WorkflowExecutionError(`${what} did not start: the database did not say in ${waited()} whether an earlier attempt still runs.`);
    }
    if (!isCurrent) throw new SandboxScriptWait(`${what} is decided, or has a newer attempt.`);
    const before = await untilGone(sandbox, older, proofEnd).catch(error => { throw lost(error); });
    if (over()) return answers.result({ ...nothing, stopped: over()! });
    if (before.left.length > 0) {
        throw new WorkflowExecutionError(`${what} did not start again: an earlier attempt can still run in the sandbox, and the sandbox did not prove its end in ${waited()}.`);
    }
    if (stopped()) return answers.result({ ...nothing, stopped: stopped()! });
    if (attemptsBefore >= SANDBOX_SCRIPT_MAX_ATTEMPTS) {
        throw new WorkflowExecutionError(`${what} was started ${attemptsBefore} times. Each time, its worker or its connection to the sandbox was lost.`);
    }

    const callId = workflowScriptCallId(step, attemptsBefore + 1, Date.now());
    /** Ends the waiting messages, and at last the call that runs the script. */
    const talk = new AbortController();
    const call = new AbortController();
    const live: { channel?: ToolsSandboxScriptChannel; end?: ScriptEnd & { ended: string }; error?: unknown } = {};
    const running = sandbox.run({
        callId, signal: call.signal, ...(before.leaseEpoch !== undefined ? { heldLeaseEpoch: before.leaseEpoch } : {}),
        onSend: channel => {
            live.channel = channel;
            request.onChannel(channel.leaseEpoch);
        },
    }).then(({ result }) => { live.end = result as ScriptEnd & { ended: string }; }, error => { live.error = error ?? new Error("The call of the script failed."); });
    /**
     * Ends this script and what its tool calls left. Returns what is not proven gone. If another worker has the channel now,
     * that worker ended the script, and the step goes back.
     */
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla CancelOwn, CleanOwn, Stale
    const endOwn = async (deadline: number): Promise<readonly string[]> => {
        if (!live.channel) {
            // Not sent yet. It can still get its place while it stops.
            call.abort();
            if (!await within(running.then(() => true), deadline)) return [callId];
            if (!live.channel) return [];
        }
        const own = await ofDatabase(() => sandbox.live(ofStep), Math.min(deadline, Date.now() + PROOF_WAIT_MS));
        if (!own) throw new WorkflowExecutionError(`${what} ended, but the database did not say whether it left a command running. The step fails, because such a command can still change files.`);
        return (await untilGone(sandbox, own, deadline, live.channel!.leaseEpoch)).left;
    };
    /** The script has its result without the proof. Returns what is known to be left: it ends before the next step, or with the run. */
    const endStopped = async (): Promise<readonly string[]> => {
        try {
            return await endOwn(Date.now() + STOPPED_PROOF_WAIT_MS);
        } catch (error) {
            if (isToolsSandboxProviderError(error) && error.code === "STALE_EPOCH") throw lost(error);
            return [];
        }
    };
    const withLeft = (result: RunScriptNodeResult, left: readonly string[]): RunScriptNodeResult => (left.length === 0 ? result
        : { ...result, leftRunning: left.map(id => (id === callId ? "the script" : request.describeCall(id) ?? "a command")).join(", ") });

    const givenUp = new Promise<never>((_, reject) => {
        const giveUp = () => reject(new Error(`${what}: the sandbox or the database did not answer.`));
        if (request.limit.aborted) giveUp();
        else request.limit.addEventListener("abort", giveUp, { once: true });
    });
    givenUp.catch(() => undefined);

    let why: ScriptEnd["stopped"];
    /** The script can have started, and nothing ended its commands yet. */
    let mayHaveLeft = false;
    let stopNow!: () => void;
    const stopping = new Promise<void>(resolve => { stopNow = resolve; });
    const watch = setInterval(() => {
        why ??= stopped();
        if (why) stopNow();
    }, STOP_POLL_MS);
    try {
        // Its place in the sandbox. Only then the database admits the attempt, and only then the script starts.
        for (;;) {
            if (live.error) throw lost(live.error);
            if (live.end) throw lost(Object.assign(new Error(`${what}: the sandbox ended the script before its start.`), { retryable: true }));
            if (why) {
                await endStopped();
                return answers.result({ ...nothing, stopped: why });
            }
            if (live.channel && (await Promise.race([givenUp, exchange(live.channel, {}, talk.signal).catch(error => { throw lost(error); })])).state === "reserved") break;
            await sleep(100);
        }
        // Until this worker took the channel, a lost one could still write a call of the earlier attempt. From then on it cannot.
        // So what is open now is all that there will ever be, and it ends before the next attempt counts.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla LookedAgain
        if (attemptsBefore > 0) {
            const lookEnd = Math.min(proofEnd, Date.now() + LATE_CALLS_WAIT_MS);
            const late = await ofDatabase(async () => (await sandbox.live(ofStep)).filter(id => id !== callId), lookEnd);
            if (!late || (await untilGone(sandbox, late, lookEnd, live.channel!.leaseEpoch).catch(error => { throw lost(error); })).left.length > 0) {
                await endStopped();
                throw new SandboxScriptWait(`${what}: a call of its earlier attempt has not ended.`);
            }
        }
        why ??= stopped();
        if (why) {
            await endStopped();
            return answers.result({ ...nothing, stopped: why });
        }
        // An error can come after the commit. The next execution reads what the database has.
        if (!await Promise.race([givenUp, request.allow().catch(error => { throw new SandboxScriptWait(errorText(error)); })])) {
            await endStopped();
            return { ...answers.result(nothing), resultSource: "not_started" };
        }
        // The database can take longer than the step has.
        why ??= stopped();
        if (why) {
            await endStopped();
            return answers.result({ ...nothing, stopped: why });
        }
        mayHaveLeft = true;
        const done = converse(live.channel!, answers, {
            start: { code: base64(start.code), stdin: base64(start.stdin), env: request.env }, waitMs: EXCHANGE_WAIT_MS,
        }, talk.signal).then(() => running);
        // A long call that failed ends the talk: nobody may answer it any more.
        const failed = running.then(() => (live.error ? Promise.reject(live.error) : done));
        try {
            await Promise.race([Promise.all([done, failed]), stopping]);
        } catch (error) {
            if (!why) throw lost(error);
        }
        answers.stop();
        if (why) {
            mayHaveLeft = false;
            const [left] = await Promise.all([endStopped(), request.stopTools().catch(() => undefined)]);
            const ended = answers.result({ ...(live.end ?? nothing), stopped: why });
            return why === "timeout" ? withLeft(ended, left) : ended;
        }
        // From here on, the script ended by itself, before anything stopped it. This decides, also if the clock is past the
        // deadline now, or passes it during the clean-up: its work is done. So do not make a timeout of it.
        const { ended, ...end } = live.end!;
        if (ended === "not_started") throw new WorkflowExecutionError(`${what} did not start in its sandbox. ${end.stderrTail.trim()}`.trim());
        if (ended !== "exit") throw new SandboxScriptWait(`${what}: the sandbox ended the script (${ended}).`);
        // A command that the script left can still change files. Whoever reads the result makes a failure of a success without the
        // proof of its end. A failure keeps its own error and names the command. The next step begins only when it has ended.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxScript.tla Store
        mayHaveLeft = false;
        await request.stopTools().catch(() => undefined);
        let cleanUpError: string | undefined;
        const left = await endOwn(Math.max(request.deadline, Date.now() + STOPPED_PROOF_WAIT_MS)).catch(error => {
            const loss = lost(error);
            if (!(loss instanceof WorkflowExecutionError)) throw loss;
            cleanUpError = loss.message;
            return [];
        });
        const result = { ...withLeft(answers.result(end), left), ...(cleanUpError ? { cleanUpError } : {}) };
        if (result.resultSource === "exit" && result.exitCode !== 0 && end.stderrTail.includes("JavaScript heap out of memory")) {
            throw new WorkflowExecutionError(`${what} needed more memory than a script in a sandbox can have: ${SCRIPT_HEAP_MB} MB for JavaScript. `
                + "Work on less data at once, or run a program with a shell tool: that has the memory of the sandbox."
                + (result.leftRunning ? ` ${leftRunningText(result.leftRunning)}` : ""));
        }
        return result;
    } catch (error) {
        // An error that decides the step. With SandboxScriptWait, the next execution ends what is left.
        if (mayHaveLeft && !(error instanceof SandboxScriptWait)) await Promise.all([endStopped(), request.stopTools().catch(() => undefined)]);
        throw error;
    } finally {
        clearInterval(watch);
        answers.stop();
        talk.abort();
        call.abort();
    }
}

export const leftRunningText = (names: string): string =>
    `It left a command running, and the sandbox did not prove its end: ${names}. The next step begins when it has ended.`;

async function exchange(channel: ToolsSandboxScriptChannel, message: ToolsSandboxScriptMessage, signal: AbortSignal): Promise<ToolsSandboxScriptReply> {
    const reply = await channel.exchange(message, signal);
    if (!["unknown", "reserved", "running", "ended"].includes(reply?.state)) throw new Error("The sandbox gave no valid answer for a script.");
    return reply;
}

/**
 * Answers the requests of a script until it ended. One message is always on its way, so the sandbox can give out the next
 * request. An answer goes out with a new message at once; the sandbox then ends the one that waits.
 */
function converse(channel: ToolsSandboxScriptChannel, answers: ScriptAnswers, first: ToolsSandboxScriptMessage, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        let open = 0;
        let over = false;
        const send = (message: ToolsSandboxScriptMessage): void => {
            open += 1;
            exchange(channel, message, signal).then(reply => {
                open -= 1;
                if (over) return;
                if (reply.request) void answer(reply.request);
                if (reply.state === "ended") {
                    over = true;
                    resolve();
                } else if (reply.state !== "running") {
                    throw Object.assign(new Error(`The script is gone from its sandbox (${reply.state}).`), { retryable: true });
                } else if (open === 0) send({ waitMs: EXCHANGE_WAIT_MS });
            }).catch(error => {
                over = true;
                reject(error);
            });
        };
        const answer = async ({ id, route, body }: NonNullable<ToolsSandboxScriptReply["request"]>): Promise<void> => {
            let reply: { status: number; body: unknown };
            try {
                reply = await answers.answer(route, JSON.parse(Buffer.from(body, "base64").toString("utf8") || "{}"));
            } catch (error) {
                reply = { status: 400, body: { ok: false, error: error instanceof SyntaxError ? "request body is not JSON" : errorText(error) } };
            }
            if (!over) send({ answer: { id, status: reply.status, body: base64(JSON.stringify(reply.body)) }, waitMs: EXCHANGE_WAIT_MS });
        };
        send(first);
    });
}
