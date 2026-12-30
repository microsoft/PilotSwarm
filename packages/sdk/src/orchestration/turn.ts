import type { MessageSender } from "../message-sender.js";
import { PROVIDER_BUDGET_WAKE_PROMPT } from "../provider-budgets.js";
import { CARRIED_STEERS_WAKE_PROMPT } from "../turn-control-contract.js";
import { appendSystemContextBlock, splitSystemContextBlock } from "../prompt-system-context.js";
import type { PromptAttachmentRef } from "../types.js";
import type { OrchestrationInput, TurnResult } from "../types.js";
import { SESSION_STATE_MISSING_PREFIX, sanitizePromptAttachmentRefs } from "../types.js";
import { createSessionProxy } from "../session-proxy.js";
import { LIVE_SESSION_PROXY_CONTRACT } from "./proxy-contract.js";
import { sameWorkspace, validateWorkspaceText } from "../workspace-check.js";
import { planHoldRelease } from "../wait-affinity.js";
import {
    buildShutdownWaitReason,
    finalizePendingShutdown,
    getChildResultFromStatus,
    getStillRunningAgentIds,
    handleSubAgentAction,
    isSubAgentTerminalStatus,
    maybeResolveAgentWaitCompletion,
    lookUpDeferredChildStatuses,
    refreshTrackedSubAgents,
    settleDeferredChildStatusLookups,
} from "./agents.js";
import {
    applyAgentWorkspaceExtrasChange,
    applyCronAtAction,
    applyCronAction,
    continueInput,
    continueInputWithPrompt,
    drainLeadingQueuedScheduleActions,
    dropConvertedMessages,
    ensureTaskContext,
    flushPendingChildDigestIntoPrompt,
    maybeSummarize,
    publishStatus,
    releaseAffinity,
    versionedContinueAsNew,
    wrapWithResumeContext,
    writeCommandResponse,
    writeLatestResponse,
    queueRuntimeWake,
} from "./lifecycle.js";
import { describeCronAt } from "../cron-at.js";
import { shouldWakeParentForChildUpdate } from "../child-notifications.js";
import {
    BUDGET_TIMER_WAKE_PROMPT,
    INTERNAL_SYSTEM_TURN_PROMPT,
    MAX_RETRIES,
    MAX_RETRY_DELAY_SECONDS,
    EARLIER_TURNS_KEPT,
    SHUTDOWN_POLL_INTERVAL_MS,
    SHUTDOWN_TIMEOUT_MS,
    WORKSPACE_CHANGED_CONTINUE_PROMPT,
    WORKSPACE_RETRY_WAKE_PROMPT,
    timerGate,
    workspaceChangedNote,
    extraFoldersChangedNote,
    workspaceRetryDelayMs,
    ownedRetryOverrides,
    type DurableSessionRuntime,
} from "./state.js";
import {
    AUTH_FAILURE_USER_HINT,
    COPILOT_CONNECTION_CLOSED_MAX_RETRIES,
    COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS,
    appendSystemContext,
    buildConnectionClosedRetryDetail,
    buildLossyHandoffRehydrationMessage,
    buildLossyHandoffSummary,
    extractPromptSystemContext,
    isAuthFailureError,
    isCopilotConnectionClosedError,
    mergePrompt,
    updateContextUsageFromEvents,
    validClientMessageIds,
} from "./utils.js";
import { intakeBeforeAttempt, intakeResultEvent, intakeReusesThrownTurnKey, noteIntakeAttempt, noteIntakeResult, noteIntakeThrew } from "./intake-wiring.js";
import { dropWorkflowTurnFailure, oweWorkflowTurnFailure, settleWorkflowTurnFailure } from "./workflow-turn-failure.js";
import { hasSessionMessageAdmission, sessionMessageCheckNeeded } from "../session-message-admission.js";
import {
    armSignalWait,
    cancelSignalWait,
    rearmSignalWaitAfterTurn,
    resolveSignalWaitTimeout,
} from "./signals.js";
import { systemSender } from "../message-sender.js";

// ─── runTurn error / retry handling ─────────────────────────

interface RetryContext {
    sourcePrompt: string;
    systemOnlyTurn: boolean;
    requiredTool?: string;
    turnSystemPrompt?: string;
    cycleOrigin?: "cron" | "cron_at";
    /** 1.0.81: the prompt's envelope, kept for its retry: client message ids, sender, images. */
    clientMessageIds?: string[];
    sender?: MessageSender;
    attachments?: PromptAttachmentRef[];
    /** Phase tag stamped on emitted lossy_handoff / dehydrate events. */
    phase: "runTurn.throw" | "turn.result.error";
    /** Issue 513 (1.0.88): the prompt's bootstrap flag. Every attempt of a prompt keeps it. */
    bootstrap: boolean;
    /**
     * Issue 513 (1.0.88): the record of this opening prompt exists. A record step confirmed it, and the turn
     * activity's result said so (TurnResult.promptRecorded). A thrown attempt gives no result: it leaves the bit
     * as it was. Never set because an attempt returned, and never set for a prompt that is no opening prompt.
     */
    promptRecorded: boolean;
    turnName: string | null;
}

function currentModelLabel(runtime: DurableSessionRuntime): string {
    const model = runtime.state.config.model || "(default)";
    const effort = runtime.state.config.reasoningEffort;
    return effort ? `${model}:${effort}` : model;
}

/**
 * Scan a finished turn's captured events for a failed `set_session_model` tool
 * call. The inline control tool returns its outcome as a plain string (see
 * session-proxy `setSessionModel`), so `tool.execution_complete.data.result`
 * is usually a string; some transports wrap it as `{ content }`. We match the
 * `set_session_model failed` marker across both shapes. Exported for unit tests.
 */
export function detectFailedModelSwitch(events: Array<{ eventType?: string; data?: any }> | undefined): string | null {
    if (!Array.isArray(events)) return null;
    for (const event of events) {
        if (event?.eventType !== "tool.execution_complete") continue;
        const data = event.data || {};
        // The text of another tool can have the same words, for example a file that the agent reads.
        if ((data.toolName ?? data.name) !== "set_session_model") continue;
        const result = data.result ?? data.output;
        const content = typeof result === "string"
            ? result
            : String(result?.content ?? result?.detailedContent ?? data.content ?? "");
        if (/set_session_model (?:failed|is unavailable|rejected)/i.test(content)) return content.trim();
    }
    return null;
}

function captureFailedModelSwitchNotice(runtime: DurableSessionRuntime, result: TurnResult): string | null {
    const failure = detectFailedModelSwitch((result as any)?.events);
    if (!failure) return null;
    const modelLabel = currentModelLabel(runtime);
    runtime.state.runtimeModelNotice = `Previous model switch failed; current runtime model is ${modelLabel}. If asked what model you are using, answer this value.`;
    runtime.ctx.traceInfo(`[orch] queued failed model-switch correction: ${failure.slice(0, 160)}`);
    return `Continue on ${modelLabel}; the requested model switch failed.`;
}

function* handleConnectionClosedRetry(
    runtime: DurableSessionRuntime,
    errorMessage: string,
    rc: RetryContext,
): Generator<any, void, any> {
    const { state } = runtime;
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
    if (state.retryCount <= COPILOT_CONNECTION_CLOSED_MAX_RETRIES) {
        yield* noteIntakeAttempt(runtime, { kind: "retrying" });
        const retryDetail = buildConnectionClosedRetryDetail(state.retryCount);
        publishStatus(runtime, "error", {
            error: `${errorMessage} (${retryDetail})`,
            recoverableTransportLoss: true,
        });
        runtime.ctx.traceInfo(
            `[orch] live Copilot connection lost; retrying in ${COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS}s`,
        );

        // Lifecycle protocol: nothing to dehydrate — the last commit is the
        // durable truth. Release affinity so the retry can land anywhere;
        // the retry's preamble hydrates clean from the committed snapshot
        // (the broken warm session is detected via the turn sentinel).
        if (state.blobEnabled) {
            yield* releaseAffinity(runtime, "error", {
                detail: retryDetail,
                error: errorMessage,
                phase: rc.phase,
                retryAttempt: state.retryCount,
                maxRetries: COPILOT_CONNECTION_CLOSED_MAX_RETRIES,
                retryDelaySeconds: COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS,
            });
        }

        yield runtime.ctx.scheduleTimer(COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS * 1000);
        yield* versionedContinueAsNew(runtime, continueInput(runtime, ownedRetryOverrides(retryContinueOverrides(state, rc), false, rc.promptRecorded, rc.turnName)));
        return;
    }

    const handoffMessage = buildLossyHandoffSummary(errorMessage);
    // The lossy handoff is the turn's retry; without blob persistence the turn gives up (design 5.5, rows 5 to 7).
    yield* noteIntakeAttempt(runtime, state.blobEnabled ? { kind: "retrying" } : { kind: "failed", cause: "exhausted" });
    runtime.ctx.traceInfo(`[orch] ${handoffMessage}`);
    publishStatus(runtime, "error", {
        error: handoffMessage,
        retriesExhausted: true,
        lossyHandoff: true,
    });
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.lossy_handoff",
        data: {
            message: handoffMessage,
            error: errorMessage,
            phase: rc.phase,
            retries: COPILOT_CONNECTION_CLOSED_MAX_RETRIES,
            retryDelaySeconds: COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS,
            nextStep: "release_affinity_and_resume_on_any_worker",
        },
    }]);

    if (state.blobEnabled) {
        yield* releaseAffinity(runtime, "lossy_handoff", {
            detail: handoffMessage,
            error: errorMessage,
            phase: rc.phase,
            retries: COPILOT_CONNECTION_CLOSED_MAX_RETRIES,
            retryDelaySeconds: COPILOT_CONNECTION_CLOSED_RETRY_DELAY_SECONDS,
            nextStep: "release_affinity_and_resume_on_any_worker",
        });
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack, RunDead
        yield* versionedContinueAsNew(runtime, continueInput(runtime, {
            // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
            ...ownedRetryOverrides(retryContinueOverrides(state, rc), true, rc.promptRecorded, rc.turnName),
            retryCount: 0,
            rehydrationMessage: buildLossyHandoffRehydrationMessage(errorMessage),
        }));
        return;
    }

    const giveUpMessage = `${handoffMessage} Durable handoff is unavailable because blob persistence is disabled.`;
    publishStatus(runtime, "error", {
        error: giveUpMessage,
        retriesExhausted: true,
        lossyHandoff: false,
    });
    const closed: any = yield runtime.manager.updateCmsState(runtime.input.sessionId, "error", giveUpMessage, null, givesTurnUp(runtime));
    yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
    state.carriedSteers = [];
    state.thrownTurnKey = null;
    yield* tellParentOfFailure(runtime, giveUpMessage);
    state.retryCount = 0;
    // PR 270: a Workflow agent session's turn that failed for good reports it, before the session idles.
    yield* oweWorkflowTurnFailure(runtime, rc.clientMessageIds, giveUpMessage);
    yield* scheduleGoesOn(runtime, giveUpMessage);
}

/**
 * The write that ends a turn for good. An activity can run twice, and the first one can wake up late, so 1.0.90 says which turn it was:
 * the commands of a newer one go on. A turn without a name ran no command, or its session has no snapshot store.
 */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla LateEnd
function givesTurnUp({ state, turnName }: DurableSessionRuntime): { closeControls: true; endedTurn?: { name: string; number: string } } {
    return { closeControls: true, ...(turnName ? { endedTurn: { name: turnName, number: `${state.transcriptEpoch}.${state.iteration}` } } : {}) };
}

/** Issue 614: the last step of every turn that failed for good. A schedule goes on, as after a turn that worked. The error stays visible until a turn works. */
// TLA+: docs/formal/session-orchestration/TimerHandoff.tla FailPrompt
function* scheduleGoesOn(runtime: DurableSessionRuntime, cause: string): Generator<any, void, any> {
    if (!runtime.state.cronSchedule && !runtime.state.cronAtSchedule) return;
    yield* schedulePostTurnContinuation(runtime);
    publishStatus(runtime, "error", { error: cause, retriesExhausted: true });
}

/** One report when a sub-agent begins to fail. Its schedule goes on (issue 614), so the next failures are no news. */
function* tellParentOfFailure(runtime: DurableSessionRuntime, message: string): Generator<any, void, any> {
    const { input, options, state } = runtime;
    if (!options.parentSessionId || state.failureTold) return;
    try {
        yield runtime.manager.sendToSession(
            options.parentSessionId,
            `[CHILD_UPDATE from=${input.sessionId} type=failed iter=${state.iteration} verdict=failed state=failed]\n${message.slice(0, 2000)}`,
        );
        state.reportedFirstCompletionToParent = true;
        state.failureTold = true;
    } catch (err: any) {
        runtime.ctx.traceInfo(`[orch] sendToSession(parent) failure report failed: ${err.message} (non-fatal)`);
    }
}

/** 1.0.81: the retried prompt keeps its client message ids, sender and images. */
function promptEnvelope(rc: RetryContext): Partial<OrchestrationInput> {
    return {
        ...(rc.clientMessageIds?.length ? { clientMessageIds: rc.clientMessageIds } : {}),
        ...(rc.sender ? { sender: rc.sender } : {}),
        ...(rc.attachments?.length ? { attachments: rc.attachments } : {}),
    };
}

/**
 * Whether the conversation has the prompt of this attempt, and with it the held prompts, their images and the workspace notes.
 * Otherwise all of it stays for the next attempt. The turn activity says so (`notRun`, `conversationLost`, 1.0.90). For a session with a
 * workspace, a result without `workspaceAttached` came before the workspace check (review F1).
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
function modelGotPrompt(state: DurableSessionRuntime["state"], result: TurnResult): boolean {
    const gateRefused = result.type === "wait" && timerGate(result as any) !== undefined;
    return !gateRefused && !(result.type === "error" && (result.notRun || result.conversationLost)) && (!state.config.workspace || result.workspaceAttached === true);
}

// 1.0.83 (ordinary retry ownership; review Q-W2-7): every retry passes these
// overrides through state.ts ownedRetryOverrides, so the retry is owed apart
// from the pending prompt, which keeps the follow-ups and their own fields.
//
// Issue 513 (1.0.88): a retry also keeps its prompt's bootstrap flag, on both
// phases. Before, only the retry of a thrown system-only turn kept it, so a
// later attempt of a session's opening prompt reached the worker as an
// ordinary message.
// TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
function retryContinueOverrides(state: DurableSessionRuntime["state"], rc: RetryContext): Partial<OrchestrationInput> {
    if (rc.phase === "turn.result.error") {
        return {
            prompt: rc.sourcePrompt,
            ...(rc.bootstrap ? { bootstrapPrompt: true } : {}),
            ...(rc.requiredTool ? { requiredTool: rc.requiredTool } : {}),
            ...(rc.cycleOrigin ? { cycleOrigin: rc.cycleOrigin } : {}),
            ...promptEnvelope(rc),
            retryCount: state.retryCount,
            needsHydration: state.needsHydration,
        };
    }
    // 1.0.71: `sourcePrompt` already carries the turn's note as a trailing
    // <system_context> block, so the retried execution gets it from the
    // prompt alone. Forwarding `turnSystemPrompt` as well would land it in
    // `pendingSystemPrompt` and append it a SECOND time. A system-only turn
    // forwards its prompt too (INTERNAL_SYSTEM_TURN_PROMPT + block) and keeps
    // its bootstrap flag, which is what ≤1.0.70 re-derived from the bare
    // systemPrompt.
    return {
        prompt: rc.sourcePrompt,
        ...(rc.systemOnlyTurn || rc.bootstrap ? { bootstrapPrompt: true } : {}),
        ...(rc.requiredTool ? { requiredTool: rc.requiredTool } : {}),
        ...(rc.cycleOrigin ? { cycleOrigin: rc.cycleOrigin } : {}),
        ...promptEnvelope(rc),
        retryCount: state.retryCount,
        needsHydration: state.needsHydration,
        // 1.0.81: only the retry of a thrown turn carries its key.
        ...(rc.phase === "runTurn.throw" && state.thrownTurnKey ? { thrownTurnKey: state.thrownTurnKey } : {}),
    };
}

/** @internal Project a non-retryable credential failure without terminating the orchestration. */
export function* projectAuthFailure(
    runtime: DurableSessionRuntime,
    errorMessage: string,
    clientMessageIds?: string[],
): Generator<any, void, any> {
    yield* noteIntakeAttempt(runtime, { kind: "failed", cause: "credential" });
    const blockedDetail = `${errorMessage} — ${AUTH_FAILURE_USER_HINT}`;
    runtime.state.blockedError = { message: blockedDetail, authFailure: true };
    publishStatus(runtime, "error", {
        error: blockedDetail,
        retriesExhausted: true,
        authFailure: true,
    });
    yield* writeLatestResponse(runtime, {
        iteration: runtime.state.iteration,
        type: "error",
        content: blockedDetail,
    });
    const closed: any = yield runtime.manager.updateCmsState(runtime.input.sessionId, "error", blockedDetail, null, givesTurnUp(runtime));
    yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
    runtime.state.carriedSteers = [];
    runtime.state.retryCount = 0;
    // PR 270: a Workflow agent session's turn that failed for good reports it, before the session idles.
    yield* oweWorkflowTurnFailure(runtime, clientMessageIds, blockedDetail);
    yield* scheduleGoesOn(runtime, blockedDetail);
}

function* projectNonRetryableTurnFailure(
    runtime: DurableSessionRuntime,
    errorMessage: string,
    clientMessageIds?: string[],
): Generator<any, void, any> {
    yield* noteIntakeAttempt(runtime, { kind: "failed", cause: "non_retryable" });
    runtime.state.blockedError = { message: errorMessage };
    publishStatus(runtime, "error", {
        error: errorMessage,
        retriesExhausted: true,
        nonRetryable: true,
    });
    yield* writeLatestResponse(runtime, {
        iteration: runtime.state.iteration,
        type: "error",
        content: errorMessage,
    });
    const closed: any = yield runtime.manager.updateCmsState(runtime.input.sessionId, "error", errorMessage, null, givesTurnUp(runtime));
    yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
    runtime.state.carriedSteers = [];
    yield* tellParentOfFailure(runtime, errorMessage);
    runtime.state.retryCount = 0;
    // PR 270: a Workflow agent session's turn that failed for good reports it, before the session idles.
    yield* oweWorkflowTurnFailure(runtime, clientMessageIds, errorMessage);
    yield* scheduleGoesOn(runtime, errorMessage);
}

/**
 * Another attempt of the same turn. The first message of a system agent has no last one: an admin can correct its key or model meanwhile.
 * `stopped`: somebody stopped this first message. That is no failure, so nobody hears of one, and the message rests for the longest pause.
 */
function* handleGenericRetry(
    runtime: DurableSessionRuntime,
    errorMessage: string,
    rc: RetryContext,
    stopped = false,
): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const goesOn = state.firstMessageOwed;
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCleanupDriver.tla TurnFails, TurnStopped
    // TLA+: docs/formal/session-orchestration/OwnedRetry.tla RetryExhausted
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla FailedAttempt, TurnOver, OrchCms
    if (goesOn ? state.retryCount === MAX_RETRIES : state.retryCount >= MAX_RETRIES) {
        const exhaustedMessage = `Failed after ${MAX_RETRIES} attempts: ${errorMessage}`;
        if (!goesOn) yield* noteIntakeAttempt(runtime, { kind: "failed", cause: "exhausted" });
        runtime.ctx.traceInfo(`[orch] max retries exhausted, ${goesOn ? "but a system agent's first message goes on" : "waiting for user input"}`);
        state.blockedError = { message: exhaustedMessage };
        publishStatus(runtime, "error", {
            error: exhaustedMessage,
            retriesExhausted: true,
        });
        yield* writeLatestResponse(runtime, {
            iteration: state.iteration,
            type: "error",
            content: exhaustedMessage,
        });
        // Persist the failure on the session row and record one durable
        // session.error event; state.blockedError keeps customStatus at "error"
        // across park until the next accepted prompt or succeeding turn clears it.
        const closed: any = yield runtime.manager.updateCmsState(
            runtime.input.sessionId,
            "error",
            exhaustedMessage,
            null,
            goesOn ? { closeControls: false } : givesTurnUp(runtime),
        );
        yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.error",
            data: {
                message: exhaustedMessage,
                retriesExhausted: !goesOn,
                attempts: MAX_RETRIES,
                phase: rc.phase,
                ...(rc.clientMessageIds?.length ? { clientMessageIds: rc.clientMessageIds } : {}),
            },
        }]);
        yield* tellParentOfFailure(runtime, exhaustedMessage);
        if (!goesOn) {
            state.carriedSteers = [];
            state.thrownTurnKey = null;
            state.retryCount = 0;
            // PR 270: a Workflow agent session's turn that failed for good reports it, before the session idles. A retry owes none.
            yield* oweWorkflowTurnFailure(runtime, rc.clientMessageIds, exhaustedMessage);
            yield* scheduleGoesOn(runtime, exhaustedMessage);
            return;
        }
    }

    const retryDelay = stopped ? MAX_RETRY_DELAY_SECONDS : Math.min(15 * Math.pow(2, state.retryCount - 1), MAX_RETRY_DELAY_SECONDS);
    yield* noteIntakeAttempt(runtime, { kind: "retrying" });
    const nextAtMs = goesOn ? (yield ctx.utcNow()) + retryDelay * 1000 : 0;
    const message = `${errorMessage} (${goesOn ? `${stopped ? "the first message has not worked yet, and comes again" : `attempt ${state.retryCount} failed, the next one starts`} at ${new Date(nextAtMs).toISOString()}` : `retry ${state.retryCount}/${MAX_RETRIES} in ${retryDelay}s`})`;
    publishStatus(runtime, "error", { error: message });
    if (goesOn) yield runtime.manager.updateCmsState(runtime.input.sessionId, "error", message);
    runtime.ctx.traceInfo(`[orch] retrying in ${retryDelay}s${rc.phase === "turn.result.error" ? " after turn error" : ""}`);

    if (state.blobEnabled) {
        yield* releaseAffinity(runtime, "error", {
            detail: errorMessage,
            error: errorMessage,
            phase: rc.phase,
            retryAttempt: state.retryCount,
            maxRetries: MAX_RETRIES,
            retryDelaySeconds: retryDelay,
        });
    }
    // Like a gate, this wait lets commands through, and a message starts the next attempt at once.
    if (goesOn) state.activeTimer = { deadlineMs: nextAtMs, originalDurationMs: retryDelay * 1000, reason: message, type: "wait", gate: "first_message" };
    else yield ctx.scheduleTimer(retryDelay * 1000);
    yield* versionedContinueAsNew(runtime, continueInput(runtime, ownedRetryOverrides(retryContinueOverrides(state, rc), false, rc.promptRecorded, rc.turnName)));
}

// ─── processPrompt: hydrate → runTurn → handleTurnResult ────

export function* processPrompt(
    runtime: DurableSessionRuntime,
    promptText: string,
    isBootstrap: boolean,
    requiredTool?: string,
    clientMessageIds?: string[],
    cycleOrigin?: "cron" | "cron_at",
    sender?: MessageSender,
    attachments?: PromptAttachmentRef[],
    // Issue 513 (1.0.88): set by decide's dispatch of the owed retry, when a record step of an earlier attempt
    // confirmed this opening prompt's record (OwnedRetry.promptRecorded).
    promptRecorded = false,
): Generator<any, void, any> {
    const { ctx, state } = runtime;
    // PR 270: a failed turn's report still owed is made before the next turn (no yield when none is owed).
    yield* settleWorkflowTurnFailure(runtime);
    // 1.0.82 (issue 192): count every turn attempt, whatever its outcome, so
    // settleQueuedWorkAfterDecide never re-arms a timer behind an attempt the
    // turn path already handled (a gate refusal, an error, a thrown failure).
    runtime.turnsStarted = (runtime.turnsStarted ?? 0) + 1;
    // 1.0.83 (design 5.5): latch, form and bind, and whether this attempt carries the invocation; for decide's dispatch of
    // the owed retry, also that retry's count and thrown-turn key (ordinary retry ownership, review Q-W2-7).
    // 1.0.90: the next attempt of a turn has its name: its owed retry, or the next try after a gate refused it. Only a retry or a gate
    // keeps the name, so a turn that worked, was stopped or failed for good leaves it to nobody.
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla Message
    runtime.turnName = runtime.ownedRetryAttempt?.turnName ?? state.heldTurnName ?? null;
    state.heldTurnName = undefined;
    // A state that is made by hand can miss the list.
    state.earlierTurnNames ??= [];
    const intakePayload = yield* intakeBeforeAttempt(runtime);
    // A provider-budget refusal stashes the whole pending turn contract, not
    // just its text. Any wake or interrupt that finally reaches the model must
    // enforce the same requiredTool as the refused attempt.
    requiredTool ??= state.budgetStash?.find((entry) => entry.requiredTool)?.requiredTool;
    // Session turn control: a turn whose only work is carried steers starts
    // with CARRIED_STEERS_WAKE_PROMPT, possibly followed by [SYSTEM: ...]
    // notes (a timer interrupt, a child digest) and, on a retry, the turn's
    // own <system_context> block. Keep the marker as the whole prompt and move
    // every note into the turn's system context, so the worker can replace
    // the marker with the carried text and the model never sees it.
    const splitPrompt = splitSystemContextBlock(promptText);
    const carriedOnlyTurn = state.carriedSteers.length > 0
        && splitPrompt.prompt.startsWith(CARRIED_STEERS_WAKE_PROMPT);
    let prompt = promptText;
    let promptIsBootstrap = isBootstrap;

    // Lifecycle protocol (P5): no needsHydration probe. The old protocol
    // asked a worker "do you have my files?" before every turn — an extra
    // session activity whose answer could desync from reality, and whose
    // "no" triggered a legacy hydrate that the runTurn preamble would then
    // repeat (double download per cold wake). The preamble self-validates
    // against the versioned store; state.needsHydration survives only as
    // one-shot normalization of legacy (≤1.0.56) continue-as-new inputs.

    // 1.0.91 (Security round 6): a session or Workflow message is decided as one item, its text and every note derived
    // from it together. Independent notes (the pending note, the resume note, the runtime model notice) are kept apart,
    // so a refusal at the final release keeps only them. Nothing of such an item is traced.
    const queuedItem = !carriedOnlyTurn && sessionMessageCheckNeeded({ prompt: promptText, sender, clientMessageIds }, runtime.input.sessionId);
    let carriedResumeNote: string | undefined;
    if (state.needsHydration && state.blobEnabled && prompt) {
        if (carriedOnlyTurn || queuedItem) {
            // The marker must stay the whole prompt: deliver the resume note
            // (which consumes the pending rehydration message) as system context.
            carriedResumeNote = extractPromptSystemContext(wrapWithResumeContext(runtime, "")).systemPrompt;
        } else {
            prompt = wrapWithResumeContext(runtime, prompt);
        }
    }

    // 1.0.83 (ordinary retry ownership; review Q-W2-7): the owed retry that
    // sends its thrown attempt's key may adopt that attempt's saved turn, so
    // it carries only what that attempt carried, whose own notes its prompt
    // holds. A note queued after that attempt (a pending system note, the
    // runtime model notice of a set_model while the retry waited) stays for
    // the next turn that runs, and is never lost to an adopted result.
    const ownedRetryMayAdopt = intakeReusesThrownTurnKey(state);
    let turnSystemPrompt = ownedRetryMayAdopt ? undefined : state.pendingSystemPrompt;
    if (!ownedRetryMayAdopt) state.pendingSystemPrompt = undefined;
    let independentSystemPrompt = turnSystemPrompt;
    const extractedPrompt = extractPromptSystemContext(carriedOnlyTurn
        ? splitPrompt.prompt.slice(CARRIED_STEERS_WAKE_PROMPT.length)
        : prompt);
    prompt = extractedPrompt.prompt ?? "";
    turnSystemPrompt = mergePrompt(turnSystemPrompt, extractedPrompt.systemPrompt);
    if (carriedOnlyTurn) turnSystemPrompt = mergePrompt(mergePrompt(turnSystemPrompt, splitPrompt.note), carriedResumeNote);
    if (queuedItem && carriedResumeNote) {
        turnSystemPrompt = mergePrompt(turnSystemPrompt, carriedResumeNote);
        independentSystemPrompt = mergePrompt(independentSystemPrompt, carriedResumeNote);
    }
    if (prompt && state.runtimeModelNotice && !ownedRetryMayAdopt) {
        turnSystemPrompt = mergePrompt(turnSystemPrompt, state.runtimeModelNotice);
        independentSystemPrompt = mergePrompt(independentSystemPrompt, state.runtimeModelNotice);
        state.runtimeModelNotice = undefined;
    }
    let systemOnlyTurn = !carriedOnlyTurn && !prompt && !!turnSystemPrompt;
    if (systemOnlyTurn) {
        prompt = INTERNAL_SYSTEM_TURN_PROMPT;
        promptIsBootstrap = true;
    }
    if (carriedOnlyTurn) {
        // Machinery, never anybody's words: a retry continues as new without
        // the queue's bootstrap flag, so set it here for every attempt.
        prompt = CARRIED_STEERS_WAKE_PROMPT;
        promptIsBootstrap = true;
    }
    // 1.0.71: the note is delivered INSIDE the user turn, not the system
    // message. `turnSystemPrompt` is still set — session-proxy records it as
    // the `system.message` event, exactly as before — but the flag tells
    // session-manager not to render it into `last_instructions`. A note that
    // changes every wake-up in the system message rewrote the request prefix
    // and cost the whole provider cache behind it (chk: 12% hit vs 93–99%).
    // See prompt-system-context.ts.
    state.config.turnSystemPrompt = turnSystemPrompt;
    state.config.systemContextInPrompt = true;
    prompt = appendSystemContextBlock(prompt, turnSystemPrompt);

    ctx.traceInfo(queuedItem
        ? `[turn ${state.iteration}] session=${runtime.input.sessionId} prompt=<queued message>`
        : `[turn ${state.iteration}] session=${runtime.input.sessionId} prompt="${prompt.slice(0, 80)}"`);

    if (state.needsHydration && state.blobEnabled) {
        let hydrateAttempts = 0;
        while (true) {
            try {
                if (!state.preserveAffinityOnHydrate) {
                    state.affinityKey = yield ctx.newGuid();
                }
                runtime.session = createSessionProxy(ctx, runtime.input.sessionId, state.affinityKey, state.config, LIVE_SESSION_PROXY_CONTRACT);
                yield runtime.session.hydrate();
                state.needsHydration = false;
                state.preserveAffinityOnHydrate = false;
                break;
            } catch (hydrateErr: any) {
                const hMsg = hydrateErr.message || String(hydrateErr);
                if (
                    hMsg.includes("blob does not exist")
                    || hMsg.includes("BlobNotFound")
                    || hMsg.includes("Session archive not found")
                    || hMsg.includes("404")
                ) {
                    ctx.traceInfo(`[orch] hydrate skipped — blob not found, starting fresh session`);
                    state.needsHydration = false;
                    state.preserveAffinityOnHydrate = false;
                    break;
                }
                hydrateAttempts++;
                ctx.traceInfo(`[orch] hydrate FAILED (attempt ${hydrateAttempts}/${MAX_RETRIES}): ${hMsg}`);
                if (hydrateAttempts >= MAX_RETRIES) {
                    const giveUpMessage = `Hydrate failed after ${MAX_RETRIES} attempts: ${hMsg}`;
                    publishStatus(runtime, "error", {
                        error: giveUpMessage,
                        retriesExhausted: true,
                    });
                    const closed: any = yield runtime.manager.updateCmsState(runtime.input.sessionId, "error", giveUpMessage, null, givesTurnUp(runtime));
                    yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
                    state.carriedSteers = [];
                    state.thrownTurnKey = null;
                    state.retryCount = 0;
                    break;
                }
                const hydrateDelay = 10 * Math.pow(2, hydrateAttempts - 1);
                publishStatus(runtime, "error", {
                    error: `Hydrate failed: ${hMsg} (retry ${hydrateAttempts}/${MAX_RETRIES} in ${hydrateDelay}s)`,
                });
                yield ctx.scheduleTimer(hydrateDelay * 1000);
            }
        }
        if (state.needsHydration) return yield* noteIntakeAttempt(runtime, { kind: "hydration" });
    }

    if (state.config.agentIdentity !== "facts-manager") {
        try {
            yield runtime.manager.loadKnowledgeIndex();
        } catch (knErr: any) {
            ctx.traceInfo(`[orch] loadKnowledgeIndex failed (non-fatal): ${knErr.message || knErr}`);
        }
    }

    // 1.0.91 (Security rounds 5 and 6, finding 2): the final release, after the last wait of this turn's preparation and
    // immediately before its dispatch. Every protected input this attempt would give the model (the turn's own prompt,
    // and each prompt the budget or workspace gate held) is decided together, at one release boundary, in one fresh
    // call; each keeps its own provenance and its own allow or deny (releaseSessionMessages). A refused held prompt
    // leaves the stash. A refused own prompt is dropped with every note derived from it; the turn still runs for what is
    // separately attributed (the independent notes, the held prompts, the invocation it carries), never with any of it.
    // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Dispatch, ReleaseStash, ReleasePending, KeepWake
    // An older execution's held queued message may hold follow-ups merged into it: released only between two sessions of
    // the ambient default identity, otherwise quarantined (limit 4).
    // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla ReleaseStash (OlderComposite, DefaultPair)
    const heldToCheck = (state.budgetStash ?? []).filter((entry) => sessionMessageCheckNeeded(entry, runtime.input.sessionId));
    const ownToCheck = queuedItem && !systemOnlyTurn;
    if (heldToCheck.length > 0 || ownToCheck) {
        const items: Array<{ prompt?: string; sender?: unknown; clientMessageIds?: string[]; olderCarry?: boolean }> =
            [...(ownToCheck ? [{ prompt: promptText, sender, clientMessageIds }] : []), ...heldToCheck];
        let decisions: any[] = [];
        try {
            const answer: any = yield runtime.manager.releaseSessionMessages({
                recipientSessionId: runtime.input.sessionId,
                items: items.map((item) => ({
                    clientMessageIds: validClientMessageIds(item.clientMessageIds),
                    sender: item.sender && typeof item.sender === "object" ? item.sender : null,
                    prompt: typeof item.prompt === "string" ? item.prompt : null,
                    provenOlder: !hasSessionMessageAdmission(item.clientMessageIds),
                    ...(item.olderCarry === true ? { olderCarry: true } : {}),
                })),
            });
            decisions = Array.isArray(answer?.decisions) ? answer.decisions : [];
        } catch {
            decisions = [];
        }
        const allowed = (index: number) => decisions[index]?.allow === true;
        if (heldToCheck.length > 0) {
            const offset = ownToCheck ? 1 : 0;
            const refused = new Set(heldToCheck.filter((_, index) => !allowed(offset + index)));
            const kept = (state.budgetStash ?? []).filter((entry) => !refused.has(entry));
            state.budgetStash = kept.length > 0 ? kept : null;
            if (refused.size > 0) ctx.traceInfo(`[turn ${state.iteration}] ${refused.size} held queued message(s) refused at the final release`);
        }
        if (ownToCheck && !allowed(0)) {
            clientMessageIds = undefined;
            sender = undefined;
            attachments = undefined;
            cycleOrigin = undefined;
            promptRecorded = false;
            requiredTool = state.budgetStash?.find((entry) => entry.requiredTool)?.requiredTool;
            // The refused attempt's work is gone: its retry count and thrown-turn key go with it.
            state.retryCount = 0;
            state.thrownTurnKey = null;
            // Only separately attributed work remains; every note derived from the refused item is dropped with it.
            turnSystemPrompt = independentSystemPrompt;
            const remains = !!turnSystemPrompt || !!intakePayload || (state.budgetStash?.length ?? 0) > 0 || state.carriedSteers.length > 0;
            if (!remains) {
                state.config.turnSystemPrompt = undefined;
                // No turn ran: the queue's settlement arms again any timer this item released.
                runtime.turnsStarted = Math.max(0, (runtime.turnsStarted ?? 1) - 1);
                ctx.traceInfo(`[turn ${state.iteration}] a queued message was refused at its release; no turn runs`);
                return;
            }
            state.config.turnSystemPrompt = turnSystemPrompt;
            prompt = appendSystemContextBlock(INTERNAL_SYSTEM_TURN_PROMPT, turnSystemPrompt);
            promptIsBootstrap = true;
            systemOnlyTurn = true;
            ctx.traceInfo(`[turn ${state.iteration}] a queued message was refused at its release; the turn runs without it`);
        }
    }

    publishStatus(runtime, "running", { iteration: state.iteration + 1 });
    let turnResult: any;
    // 1.0.81: the key this attempt sends, kept for a retry if it throws.
    let attemptTurnKey = "";
    try {
        // V4 applies CMS controls inside the activity. Do not race away its
        // result: its saved conversation and control outcomes are authoritative.
        // Lifecycle protocol: a deterministic per-turn key (recorded GUID)
        // rides in the activity input with the last committed version. The
        // worker self-validates against them (preamble) and commits the
        // post-turn snapshot inside the activity, returning the new version.
        //
        // 1.0.81: the retry of an attempt that THREW sends that attempt's key
        // again. If the attempt had already committed (a throw after the
        // commit, for example a failed turn end), the preamble finds the turn
        // saved under this key and adopts it: no second model run and no
        // second commit. Otherwise the retry runs the turn normally. The key
        // came from the earlier ctx.newGuid(), so nothing new is generated.
        //
        // 1.0.83 (ordinary retry ownership; reviews D-W2-1, Q-W2-7): only
        // decide's dispatch of the owed retry starts with a thrown attempt's
        // key (its first step, intakeBeforeAttempt, restores it); every other
        // attempt starts with none, so no other turn can adopt that retry's
        // saved result, witness included. The intake asks the same before the
        // attempt: an attempt that sends a thrown attempt's key carries only
        // what that attempt carried (W2-WIT3).
        const reusedTurnKey = intakeReusesThrownTurnKey(state)
            ? state.thrownTurnKey
            : null;
        if (reusedTurnKey) ctx.traceInfo(`[orch] retrying a thrown turn with its earlier turnKey ${reusedTurnKey}`);
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Take, FailedAttempt
        const snapshotTurnKey: string = reusedTurnKey ?? (state.blobEnabled ? yield ctx.newGuid() : "");
        // 1.0.90: the key of the first attempt is the name of the turn. All its attempts keep it, also after a returned
        // error, whose retry has a higher index and a new key. A session without a snapshot store has no name.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla StartModel
        // A retry without a name starts a new turn, and the key that it sends again is the name of the old one.
        runtime.turnName ??= (reusedTurnKey ? yield ctx.newGuid() : snapshotTurnKey) || null;
        attemptTurnKey = snapshotTurnKey;
        state.thrownTurnKey = null;
        const heldAttachments = sanitizePromptAttachmentRefs(
            (state.budgetStash ?? []).flatMap((entry) => entry.attachments ?? []));
        const turnTask = runtime.session.runTurn(prompt, promptIsBootstrap, state.iteration, {
            ...(runtime.options.parentSessionId ? { parentSessionId: runtime.options.parentSessionId } : {}),
            nestingLevel: runtime.options.nestingLevel,
            // Session regeneration: scope the worker's store access to the
            // current epoch chain; the first post-flip turn dispatches as
            // runTurn2 (conditional epoch init — see createSessionProxy).
            ...(state.transcriptEpoch > 0 ? { transcriptEpoch: state.transcriptEpoch } : {}),
            ...(state.epochStartPending ? { epochStart: true } : {}),
            ...(requiredTool ? { requiredTool } : {}),
            ...(cycleOrigin ? { cycleOrigin } : {}),
            retryCount: state.retryCount,
            ...(runtime.turnName ? { turnName: runtime.turnName } : {}),
            ...(state.earlierTurnNames.some((name) => name !== runtime.turnName)
                ? { earlierTurnNames: state.earlierTurnNames.filter((name) => name !== runtime.turnName) } : {}),
            ...(clientMessageIds && clientMessageIds.length > 0 ? { clientMessageIds } : {}),
            // Prompts the gate refused earlier, already durably recorded as
            // user.message at stash time. The activity folds them in front of
            // the model prompt and does NOT re-record them.
            ...(state.budgetStash && state.budgetStash.length > 0
                ? { stashedPrompts: state.budgetStash.map((s) => s.prompt) }
                : {}),
            ...(state.carriedSteers.length > 0 ? { carriedSteers: [...state.carriedSteers] } : {}),
            // 1.0.80: images held with those prompts reach the model too, kept
            // apart so the new prompt's user.message is not credited with them.
            ...(heldAttachments.length > 0 ? { stashedAttachments: heldAttachments } : {}),
            // Session workspaces (1.0.80): the revision the provider leases
            // under, and the pending notes, which the activity appends to
            // whatever prompt it finally sends. The revision also goes out
            // after a clear: the worker then still passes an explicit
            // working folder, and the agent's next set checks under the
            // right revision.
            ...(state.config.workspace || state.workspaceRevision > 0
                ? { workspaceRevision: Math.max(1, state.workspaceRevision) }
                : {}),
            ...(state.workspaceNotice || state.workspaceHeldNote
                ? { workspaceNotice: mergePrompt(state.workspaceNotice, state.workspaceHeldNote) }
                : {}),
            ...(sender ? { sender } : {}),
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
            // Issue 513: the record of this opening prompt exists; this attempt records no prompt.
            // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
            ...(promptRecorded ? { promptRecorded: true } : {}),
            // Store-wins (1.0.59): send only the turnKey. expectedVersion is
            // retired from the wire — the store-wins worker reconciles against
            // the store's own version, never the orchestration's belief.
            // state.snapshotVersion remains an internal telemetry mirror (it
            // powers snapshot_lineage_jump); it is simply no longer transmitted.
            ...(snapshotTurnKey
                ? { snapshot: { turnKey: snapshotTurnKey } }
                : {}),
            // 1.0.83 (design 5.5): the invocation this attempt carries, in a field of its own, never in the prompt.
            ...(intakePayload ? { intake: intakePayload } : {}),
        });
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Take, Ack
        turnResult = yield turnTask;

        // Session regeneration: the rebirth is PROVEN only by the epoch-start
        // turn's committed snapshot (or, for storeless sessions, a non-error
        // result). Until then health reads rebuilding and session.regenerated
        // never fires; a failing grounding turn retries with epochStartPending
        // intact so a retry re-enters the conditional epoch init.
        if (state.epochStartPending && state.pendingEpochCommit) {
            const resultType = String((turnResult as any)?.type ?? "");
            const snapVersion = Number((turnResult as any)?.snapshotVersion);
            const proven = Number.isFinite(snapVersion) && snapVersion >= 1
                ? true
                : (!state.blobEnabled && resultType !== "error" && resultType !== "stopped");
            if (proven) {
                const commit = state.pendingEpochCommit;
                state.epochStartPending = false;
                state.pendingEpochCommit = null;
                const nowMs: number = yield ctx.utcNow();
                yield runtime.manager.recordRegenerated(runtime.input.sessionId, {
                    epoch: commit.toEpoch,
                    attemptId: commit.attemptId,
                    stats: {
                        kind: "regen",
                        fromEpoch: commit.fromEpoch,
                        toEpoch: commit.toEpoch,
                        trigger: commit.trigger,
                        ...(commit.archiveMs ? { archiveMs: commit.archiveMs } : {}),
                        ...(commit.distillMs ? { distillMs: commit.distillMs } : {}),
                        ...(commit.turnsArchived ? { turnsArchived: commit.turnsArchived } : {}),
                        ...(commit.compactionsArchived ? { compactionsArchived: commit.compactionsArchived } : {}),
                        ...(commit.distillMode ? { distillMode: commit.distillMode } : {}),
                        ...(commit.distillerModel ? { distillerModel: commit.distillerModel } : {}),
                        ...(commit.distillerSessionId ? { distillerSessionId: commit.distillerSessionId } : {}),
                        totalMs: Math.max(0, nowMs - (commit as any).requestedAtMs || 0),
                    },
                });
                ctx.traceInfo(`[orch] epoch ${commit.toEpoch} rebirth proven (snapshot v${snapVersion || 0})`);
            }
        }
    } catch (err: any) {
        state.config.turnSystemPrompt = undefined;
        // 1.0.83 (design 5.5): an attempt that threw possibly sent the invocation it carried.
        noteIntakeThrew(runtime);
        noteTurnRan(runtime);
        // 1.0.81: keep this attempt's key for the retry of the same turn.
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Thrown, RunDead
        state.thrownTurnKey = attemptTurnKey || null;
        const errorMsg = err.message || String(err);
        const missingStateIndex = errorMsg.indexOf(SESSION_STATE_MISSING_PREFIX);
        if (missingStateIndex >= 0) {
            const fatalError = errorMsg.slice(missingStateIndex + SESSION_STATE_MISSING_PREFIX.length).trim();
            ctx.traceInfo(`[orch] fatal missing session state: ${fatalError}`);
            publishStatus(runtime, "failed", { error: fatalError, fatal: true });
            state.carriedSteers = [];
            state.thrownTurnKey = null;
            yield runtime.manager.updateCmsState(runtime.input.sessionId, "failed", fatalError);
            throw new Error(fatalError);
        }

        if (isAuthFailureError(errorMsg) && !state.firstMessageOwed) {
            state.thrownTurnKey = null;
            ctx.traceInfo(`[orch] runTurn FAILED with auth error; not retrying: ${errorMsg}`);
            yield* projectAuthFailure(runtime, errorMsg, clientMessageIds);
            return;
        }

        state.retryCount++;
        ctx.traceInfo(`[orch] runTurn FAILED (attempt ${state.retryCount}/${MAX_RETRIES}): ${errorMsg}`);

        const rc: RetryContext = {
            sourcePrompt: prompt,
            systemOnlyTurn,
            requiredTool,
            cycleOrigin,
            turnSystemPrompt,
            clientMessageIds,
            sender,
            attachments,
            phase: "runTurn.throw",
            bootstrap: promptIsBootstrap,
            // A thrown attempt started its turn or not: the turn index is the same, and turn start decides.
            promptRecorded,
            turnName: runtime.turnName ?? null,
        };

        if (isCopilotConnectionClosedError(errorMsg) && !state.firstMessageOwed) {
            yield* handleConnectionClosedRetry(runtime, errorMsg, rc);
            return;
        }

        yield* handleGenericRetry(runtime, errorMsg, rc);
        return;
    }
    state.config.turnSystemPrompt = undefined;

    let result: TurnResult = typeof turnResult === "string" ? JSON.parse(turnResult) : turnResult;
    const { notRun, ranBefore } = result as { notRun?: true; ranBefore?: true };
    if (!(notRun && !ranBefore) && !(result.type === "wait" && timerGate(result as any))) noteTurnRan(runtime);
    // 1.0.83 (design 5.5): the attempt's dispatch witness, or none.
    yield* noteIntakeResult(runtime, (result as any)?.intakeDispatch);
    // Queued messages that delivered converted steers replaced never run as
    // their own turn. Handled before anything else can dequeue them.
    yield* dropConvertedMessages(runtime, (result as any)?.replacedClientMessageIds);
    // Carried steers leave the state only on proof of consumption (plan P12),
    // which includes a stopped consuming turn (D6). A returned error keeps
    // them even when the model ran: its retry re-sends the same prompt and
    // folds them again. Late steers of this turn are appended after the clear.
    if (result.type !== "error" && result.carriedSteersConsumed === true) {
        state.carriedSteers = [];
    }
    if (result.lateSteers?.length) {
        state.carriedSteers.push(...result.lateSteers);
    }
    // Reset the retry counter only when the turn actually succeeded. This
    // blanket-reset used to run for EVERY returned result — including
    // {type:"error"} — so a failure the activity returned (rather than
    // threw) could never count past "retry 1/3": each cycle wiped the
    // carried count, continued-as-new, and started over. An invalid
    // credential looped an execution every ~18 seconds for ever
    // (2026-08-24, found live by the regression workflow).
    //
    // Session workspaces: a refusal by the workspace check is not a success
    // either. The retry turn keeps the count, so the worker adds the
    // partial-changes note and does not record the prompt twice (review F4).
    // TLA+: docs/formal/session-orchestration/OwnedRetry.tla FinishTurn, LaterSuccess
    if ((result as any)?.type !== "error"
        && !((result as any)?.type === "wait" && timerGate(result as any) === "workspace")) {
        state.retryCount = 0;
        state.blockedError = undefined;
        // A Stop is no answer to the first message of a system agent, which sets its timer. Nobody else does.
        if (!timerGate(result as any) && !(result.type === "stopped" && state.firstMessageOwed)) state.firstMessageOwed = state.failureTold = false;
    }
    // Lifecycle protocol: adopt the version the activity committed. The
    // returned value is authoritative even when it disagrees with the
    // expectation (self-healing after a store restore). state.snapshotVersion
    // is a telemetry MIRROR only — store-wins never gates on it.
    if (typeof (result as any)?.snapshotVersion === "number") {
        const adoptedVersion = (result as any).snapshotVersion as number;
        const priorVersion = state.snapshotVersion;
        // Store-wins observability: the adopted store version diverged from
        // prior+1 — someone else moved the store the control plane didn't author.
        //   forward  (adopted > prior+1): a discarded/foreign turn published in
        //            the gap and this turn hydrated + committed on top (the
        //            incident's self-heal).
        //   backward (adopted < prior): the store regressed below the mirror — a
        //            restore from an older backup / data loss — which is silent
        //            on a fresh markerless worker (no local marker → no
        //            snapshot_regressed), so the mirror is the only witness.
        // Deterministic on replay: both operands come from recorded state and
        // the recorded activity result. (New yield in 1.0.59 — the reason this
        // change required freezing 1.0.58; see orchestration_1_0_58/.)
        const forwardJump = adoptedVersion > priorVersion + 1;
        const backwardJump = adoptedVersion < priorVersion;
        if (priorVersion > 0 && (forwardJump || backwardJump)) {
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.snapshot_lineage_jump",
                data: { from: priorVersion, to: adoptedVersion, direction: backwardJump ? "backward" : "forward" },
            }]);
        }
        state.snapshotVersion = adoptedVersion;
    }
    const observedAt: number = yield ctx.utcNow();
    state.contextUsage = updateContextUsageFromEvents(state.contextUsage, (result as any)?.events, observedAt);
    const failedModelSwitchContinuePrompt = captureFailedModelSwitchNotice(runtime, result);
    if (failedModelSwitchContinuePrompt && result.type === "completed") {
        result = {
            ...result,
            forceContinuePrompt: failedModelSwitchContinuePrompt,
        } as TurnResult;
    }

    // A gate-refused turn never ran: no model call, no Copilot state, no
    // charge. Burning a turn index for it made the NEXT turn ask for
    // resumable state at an index that never existed — the worker threw
    // SESSION_STATE_MISSING, and the runtime then wrote a lossy_handoff
    // blaming "a worker restart" that never happened. Deterministic on any
    // session whose first turn was refused.
    const gateRefused = result.type === "wait" && timerGate(result as any) !== undefined;
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
    if (!gateRefused) state.iteration++;
    // The pending workspace notes go with the prompt.
    if ((state.workspaceNotice || state.workspaceHeldNote) && modelGotPrompt(state, result)) {
        state.workspaceNotice = undefined;
        state.workspaceHeldNote = undefined;
    }
    yield* maybeSummarize(runtime);
    const childListing = yield* refreshTrackedSubAgents(runtime);
    // 1.0.82 (issue 192): child status lookups put off behind the user work
    // this turn ran are settled from the same listing, before the result is
    // handled (wait_for_agents reads these statuses). If the listing failed,
    // they are looked up one by one now, after the turn (review F1).
    if (childListing) settleDeferredChildStatusLookups(runtime, childListing);
    else yield* lookUpDeferredChildStatuses(runtime, { resolveAgentWait: false });

    if ("queuedActions" in result && Array.isArray((result as any).queuedActions) && (result as any).queuedActions.length > 0) {
        state.pendingToolActions.push(...(result as any).queuedActions);
        ctx.traceInfo(`[orch] queued ${(result as any).queuedActions.length} extra action(s) from turn`);
    }
    yield* drainLeadingQueuedScheduleActions(runtime, prompt);

    yield* handleTurnResult(runtime, result, prompt, cycleOrigin, clientMessageIds, promptIsBootstrap, requiredTool, sender, attachments);
}

// ─── Post-turn continuation: resume timers / re-arm schedules / go idle ───
//
// Extracted verbatim from the tail of the `completed` turn-result case so the
// stop-turn path shares identical scheduling semantics: stopping a turn must
// not silently kill a recurring session's cron loop or a resumable wait
// (stop-turn plan, edge E9).

function* schedulePostTurnContinuation(runtime: DurableSessionRuntime): Generator<any, void, any> {
    const { ctx, state, options } = runtime;

    // A PROVIDER BUDGET pause is never re-armed. Every other wait is the
    // agent's own: it asked to sleep for N seconds, a message arrived, and
    // the remaining time is still owed. A budget pause owes nothing — it
    // exists only while the budget blocks, and the turn that just ran
    // re-asked the gate on its way in. Re-arming it here is what put a
    // just-released session back to sleep for the rest of its window, so
    // that the raise which woke it appeared to do nothing.
    //
    // THIS is the 1.0.69 schedule change: for a budget wait the yields below
    // (utcNow, and possibly releaseAffinity) do not happen at all. 1.0.68 is
    // frozen beside this file because of it.
    if (timerGate(state.interruptedWaitTimer)) {
        ctx.traceInfo(`[orch] dropping interrupted ${timerGate(state.interruptedWaitTimer)} wait — the gate decides afresh each turn`);
        state.interruptedWaitTimer = null;
    }

    if (state.interruptedWaitTimer && state.interruptedWaitTimer.remainingSec > 0) {
        const saved = state.interruptedWaitTimer;
        state.interruptedWaitTimer = null;
        ctx.traceInfo(`[orch] auto-resuming interrupted wait: ${saved.remainingSec}s (${saved.reason})`);

        // Lifecycle protocol: state is durable from the turn commit — the
        // wait only decides hold (keep GUID, worker stays warm) vs release
        // (rotate GUID, wake-up hydrates anywhere).
        const resumeWaitPlan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: saved.remainingSec,
            holdWindowSeconds: options.idleTimeout,
        });
        if (resumeWaitPlan.shouldRelease) {
            yield* releaseAffinity(runtime, "timer");
        }

        const resumeNow: number = yield ctx.utcNow();
        publishStatus(runtime, "waiting", {
            waitSeconds: saved.remainingSec,
            waitReason: saved.reason,
            waitStartedAt: resumeNow,
        });

        state.activeTimer = {
            deadlineMs: resumeNow + saved.remainingSec * 1000,
            originalDurationMs: saved.remainingSec * 1000,
            reason: saved.reason,
            type: "wait",
        };
        return;
    }

    // 1.0.89: re-arm an interrupted wait_for_signal with its exact original deadline
    // (or deliver a matching signal that arrived during the interrupting turn).
    if (yield* rearmSignalWaitAfterTurn(runtime)) {
        return;
    }

    if (state.interruptedCronTimer && state.interruptedCronTimer.remainingMs > 0) {
        const saved = state.interruptedCronTimer;
        state.interruptedCronTimer = null;
        const remainingMs = Math.max(0, saved.remainingMs);
        const remainingSec = Math.max(1, Math.round(remainingMs / 1000));
        ctx.traceInfo(`[orch] auto-resuming interrupted cron: ${remainingSec}s remain (${saved.reason})`);

        const cronResumePlan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: remainingSec,
            holdWindowSeconds: options.idleTimeout,
        });
        if (cronResumePlan.shouldRelease) {
            yield* releaseAffinity(runtime, "cron");
        }

        const resumeNow: number = yield ctx.utcNow();
        publishStatus(runtime, "waiting", {
            waitSeconds: remainingSec,
            waitReason: saved.reason,
            waitStartedAt: resumeNow,
        });

        state.activeTimer = {
            deadlineMs: resumeNow + remainingMs,
            originalDurationMs: remainingMs,
            reason: saved.reason,
            type: "cron",
        };
        return;
    }

    if (state.cronSchedule) {
        const activeCron = { ...state.cronSchedule };
        const cronPlan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: activeCron.intervalSeconds,
            holdWindowSeconds: options.idleTimeout,
        });
        if (cronPlan.shouldRelease) {
            yield* releaseAffinity(runtime, "cron");
        }
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.cron_started",
            data: { intervalSeconds: activeCron.intervalSeconds, reason: activeCron.reason },
        }]);
        const cronStartedAt: number = yield ctx.utcNow();
        ctx.traceInfo(`[orch] cron timer: ${activeCron.intervalSeconds}s (${activeCron.reason})`);
        publishStatus(runtime, "waiting", {
            waitSeconds: activeCron.intervalSeconds,
            waitReason: activeCron.reason,
            waitStartedAt: cronStartedAt,
        });

        state.activeTimer = {
            deadlineMs: cronStartedAt + activeCron.intervalSeconds * 1000,
            originalDurationMs: activeCron.intervalSeconds * 1000,
            reason: activeCron.reason,
            type: "cron",
        };
        return;
    }

    if (state.cronAtSchedule) {
        const activeCronAt = { ...state.cronAtSchedule };
        if (activeCronAt.maxFires !== undefined && activeCronAt.firesCompleted >= activeCronAt.maxFires) {
            state.cronAtSchedule = undefined;
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.cron_at_completed",
                data: { reason: activeCronAt.reason, firesCompleted: activeCronAt.firesCompleted, maxFires: activeCronAt.maxFires },
            }]);
            return;
        }

        const nowMs: number = yield ctx.utcNow();
        let nextFireAtMs = activeCronAt.nextFireAtMs;
        let nextOccurrenceKey = activeCronAt.nextOccurrenceKey;
        if (!nextFireAtMs || !nextOccurrenceKey) {
            const nextFire = yield runtime.manager.computeCronAtNextFire(activeCronAt, nowMs, activeCronAt.lastOccurrenceKey);
            nextFireAtMs = nextFire.nextFireAtMs;
            nextOccurrenceKey = nextFire.occurrenceKey;
            state.cronAtSchedule = {
                ...activeCronAt,
                nextFireAtMs,
                nextOccurrenceKey,
            };
        }
        if (nextFireAtMs === undefined || !nextOccurrenceKey) {
            throw new Error("cron_at next-fire computation did not return a fire time");
        }

        const waitMs = Math.max(0, nextFireAtMs - nowMs);
        const waitSeconds = Math.max(0, Math.ceil(waitMs / 1000));
        const cronAtPlan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: waitSeconds,
            holdWindowSeconds: options.idleTimeout,
        });
        if (cronAtPlan.shouldRelease) {
            yield* releaseAffinity(runtime, "cron_at");
        }
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.cron_at_started",
            data: {
                ...state.cronAtSchedule,
                nextFireAt: new Date(nextFireAtMs).toISOString(),
            },
        }]);
        publishStatus(runtime, "waiting", {
            waitSeconds,
            waitReason: activeCronAt.reason,
            waitStartedAt: nowMs,
        });

        state.activeTimer = {
            deadlineMs: nowMs + waitMs,
            originalDurationMs: waitMs,
            reason: activeCronAt.reason,
            type: "cron_at",
        };
        return;
    }

    if (!state.blobEnabled || options.idleTimeout < 0) {
        return;
    }

    // The idle timer IS the affinity hold window (lifecycle protocol §3.4):
    // any session activity re-arms it via the drain machinery, and its fire
    // releases the worker — it no longer dehydrates.
    publishStatus(runtime, "idle");
    const idleNow: number = yield ctx.utcNow();
    state.activeTimer = {
        deadlineMs: idleNow + options.idleTimeout * 1000,
        originalDurationMs: options.idleTimeout * 1000,
        reason: "idle timeout",
        type: "idle",
    };
}

// ─── handleTurnResult: dispatch on TurnResult variant ───────

function coerceChildQuestionToWait(
    runtime: DurableSessionRuntime,
    result: TurnResult,
): TurnResult {
    if (
        result.type === "completed"
        && runtime.options.parentSessionId
        && typeof result.content === "string"
        && /^QUESTION FOR PARENT:/i.test(result.content.trim())
    ) {
        runtime.ctx.traceInfo("[orch] coercing child QUESTION FOR PARENT result into durable wait");
        return {
            type: "wait",
            seconds: 60,
            reason: "waiting for parent answer",
            content: result.content.trim(),
            model: (result as any).model,
            // Session workspaces: the turn got past the workspace check.
            ...(result.workspaceAttached === true ? { workspaceAttached: true } : {}),
        } as TurnResult;
    }
    return result;
}


/**
 * Keep a prompt the budget gate refused, so the wake can replay it.
 *
 * Skips prompts that are nobody's words: the wake nudge, internal [SYSTEM:]
 * traffic, and anything already stashed (the same prompt comes back through
 * here on every refused retry).
 */
function* stashBudgetRefusedPrompt(
    runtime: DurableSessionRuntime,
    sourcePrompt: string,
    clientMessageIds?: string[],
    isBootstrap?: boolean,
    requiredTool?: string,
    // 1.0.80: the stash holds prompts for either gate, with their images
    // and their writer.
    gate: "budget" | "workspace" = "budget",
    sender?: MessageSender,
    attachments?: PromptAttachmentRef[],
    // Session workspaces: a retried prompt was recorded by its first
    // attempt, and the worker does not record a retry again. Recording it
    // here as well put it in the transcript twice (review F4).
    // Issue 513: for an opening prompt, the refused attempt's own word that
    // the record exists (heldPromptRecorded).
    alreadyRecorded = false,
): Generator<any, void, any> {
    const { state } = runtime;
    // 1.0.71: the turn's note rides in the prompt as a trailing block. It is
    // turn-scoped machinery, not anybody's words — a stashed prompt replays on
    // a LATER turn that carries its own note — so it is dropped here, and the
    // guards below see the bare prompt exactly as ≤1.0.70 did.
    const bare = splitSystemContextBlock(typeof sourcePrompt === "string" ? sourcePrompt : "").prompt;
    // FU-9: a provider wake can merge with another non-person prompt (never with a person's words). Its own paragraph is
    // machinery and is dropped; the other prompt's words are kept, as when it arrived alone.
    const prompt = bare.split("\n\n").filter((part) => part.trim() !== PROVIDER_BUDGET_WAKE_PROMPT).join("\n\n").trim();
    if (!prompt) return;
    if (/^\[SYSTEM:/i.test(prompt)) return;
    if (prompt === PROVIDER_BUDGET_WAKE_PROMPT) return;
    // The wake nudge never reaches here verbatim: its [SYSTEM:] body is
    // extracted into system context and the turn runs on the substituted
    // internal prompt. That substitute is machinery, not anybody's words —
    // stashing it painted "Internal orchestration wake-up." into transcripts
    // as a queued USER message (caught by the resume tests).
    if (prompt === INTERNAL_SYSTEM_TURN_PROMPT) return;
    // A wait's own timer text is machinery too. Before 1.0.80 a budget wait
    // woke with it, and a still-refusing gate recorded it as a queued USER
    // message (test F11). Old histories can still carry it.
    if (/^The \d+ second wait is now complete\./.test(prompt)) return;

    const ids = Array.isArray(clientMessageIds)
        ? clientMessageIds.filter((id) => typeof id === "string" && id)
        : [];
    const key = ids.length > 0 ? ids.join(",") : prompt;
    const stash = state.budgetStash ?? [];
    const existing = stash.find((entry) => {
        const entryIds = entry.clientMessageIds ?? [];
        const entryKey = entryIds.length > 0 ? entryIds.join(",") : entry.prompt;
        return entryKey === key;
    });
    if (existing) {
        if (!existing.requiredTool && requiredTool) existing.requiredTool = requiredTool;
        return;
    }

    // The durable record, with the ids the outbox acks by — this is what
    // turns the optimistic ✓ into a true one and shows the message in the
    // transcript while the session is still paused.
    //
    // 1.0.70: say WHO wrote it. Before issue 513 this event was the one place
    // a bootstrap prompt could reach a transcript (runTurn now records a
    // session's opening prompt itself), and 1.0.69 wrote it bare. A user-role
    // message with no sender renders from the READER's perspective, so a
    // session the gate blocked at creation opened with the agent's own
    // kickoff instructions under the reader's name.
    //
    // Stamped rather than skipped: the message stays visible (the portal
    // folds a system-sender one into a collapsed row), and the reader can
    // still see what the session was told to do while it sits paused.
    const heldAttachments = sanitizePromptAttachmentRefs(attachments);
    // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Hold
    if (!alreadyRecorded) {
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "user.message",
            data: {
                content: prompt,
                ...(ids.length > 0 ? { clientMessageIds: ids } : {}),
                // Marked, so a reader of the raw events can tell a message that
                // ran from one waiting for the budget (or the workspace) to clear.
                ...(gate === "workspace" ? { workspaceQueued: true } : { budgetQueued: true }),
                // Issue 513 (1.0.88): a held opening prompt (a bootstrap prompt that somebody sent) keeps its
                // sender and gets the marker, as the record of one that ran has them. A bootstrap prompt with
                // no sender keeps the label.
                ...(isBootstrap && sender
                    ? { sender, bootstrap: true }
                    : isBootstrap
                        ? { sender: { kind: "system", display: "agent kickoff" } }
                        : sender ? { sender } : {}),
                ...(heldAttachments.length > 0 ? { attachments: heldAttachments } : {}),
            },
        }]);
    }
    stash.push({
        prompt,
        ...(ids.length > 0 ? { clientMessageIds: ids } : {}),
        ...(requiredTool ? { requiredTool } : {}),
        ...(heldAttachments.length > 0 ? { attachments: heldAttachments } : {}),
        ...(sender && !isBootstrap ? { sender } : {}),
    });
    state.budgetStash = stash;
    runtime.ctx.traceInfo(
        `[orch] stashed prompt refused by the ${gate} gate (${stash.length} waiting)`);
}

/**
 * Session workspaces (1.0.80): the agent's set_session_workspace. The tool
 * already checked the folder on the worker and ended the turn; here the
 * change is stored, the revision rises by one, the event is emitted, and one
 * system-only turn starts at once in the new folder with the changed-cwd
 * note (docs/proposals/session-workspaces.md 4.3, agent flow).
 */
function* applyAgentWorkspaceChange(runtime: DurableSessionRuntime, result: TurnResult): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const action = result as any;
    let next: NonNullable<typeof state.config.workspace> | null = null;
    if (action.workspace !== null && action.workspace !== undefined) {
        const checked = validateWorkspaceText(action.workspace);
        if (!checked.ok) {
            ctx.traceInfo(`[orch] ignoring set_workspace with an invalid record: ${checked.message}`);
            return;
        }
        next = checked.workspace;
    }
    const previous = state.config.workspace ?? null;
    if (sameWorkspace(previous, next)) return;
    const revision = state.workspaceRevision + 1;
    const path = typeof action.path === "string" ? action.path : null;
    const extraPaths = action.extraPaths && typeof action.extraPaths === "object" ? action.extraPaths as Record<string, string> : null;
    if (next) state.config.workspace = next;
    else delete state.config.workspace;
    runtime.session = createSessionProxy(ctx, runtime.input.sessionId, state.affinityKey, state.config, LIVE_SESSION_PROXY_CONTRACT);
    state.workspaceRevision = revision;
    state.workspaceNotice = [workspaceChangedNote(previous, next, path), next ? extraFoldersChangedNote(previous, next, extraPaths) : undefined]
        .filter(Boolean).join(" ");
    state.workspaceRetry = null;
    if (!next) state.workspaceStatus = null;
    if (!next && previous) state.workspaceReleasePending = true;
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.workspace_changed",
        data: { workspace: next, revision, path, ...(extraPaths && Object.keys(extraPaths).length > 0 ? { extraPaths } : {}), source: "agent" },
    }]);
    queueRuntimeWake(runtime, WORKSPACE_CHANGED_CONTINUE_PROMPT);
    ctx.traceInfo(`[orch] agent ${next ? "set" : "cleared"} the workspace: revision ${revision}; continuing in the new folder`);
}

/**
 * Session workspaces (1.0.80): the note a refused turn carried is held for
 * the next turn that gets past the workspace check. The note can hold a
 * child update, a cron or wait wake-up, or a model notice; each was taken
 * from state when the turn was built, so dropping it lost it (review F2,
 * F5). The retry and budget wake-ups' own sentences are left out: they
 * describe the attempt, not the task.
 */
function holdRefusedTurnNote(runtime: DurableSessionRuntime, sourcePrompt: string): void {
    const { state } = runtime;
    const split = splitSystemContextBlock(typeof sourcePrompt === "string" ? sourcePrompt : "");
    let note = split.note ?? "";
    for (const wake of [WORKSPACE_RETRY_WAKE_PROMPT, BUDGET_TIMER_WAKE_PROMPT]) {
        const body = extractPromptSystemContext(wake).systemPrompt;
        if (body) note = note.split(body).join("");
    }
    // A finished wait wakes with its own sentence as the prompt, which the
    // stash does not keep.
    const body = split.prompt.trim();
    const parts = [
        /^The \d+ second wait is now complete\./.test(body) ? body : undefined,
        note.replace(/\n{3,}/g, "\n\n").trim() || undefined,
    ].filter((part): part is string => Boolean(part));
    for (const part of parts) {
        if (state.workspaceHeldNote?.includes(part)) continue;
        state.workspaceHeldNote = mergePrompt(state.workspaceHeldNote, part);
    }
}

/** 1.0.90: a turn that a gate refuses keeps its name, also one without a message: the wake-up of a schedule or of a wait. */
// TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla GateRefuses
function nameHeldTurn(runtime: DurableSessionRuntime): void {
    runtime.state.heldTurnName = runtime.turnName ?? undefined;
}

/** 1.0.90: this turn can have run a command. If it fails for good, or its prompts come again, a later turn tells the model about it. */
function noteTurnRan({ state, turnName }: DurableSessionRuntime): void {
    if (turnName) state.earlierTurnNames = [...state.earlierTurnNames.filter((name) => name !== turnName), turnName].slice(-EARLIER_TURNS_KEPT);
}

/**
 * Issue 513 (1.0.88): whether the hold path must leave a refused prompt's record alone. The hold path and turn
 * start are the two steps that record a session's opening prompt (a bootstrap prompt with a sender), and one bit
 * says that either did: the refused attempt's result carries it (TurnResult.promptRecorded: the orchestration's
 * own bit, or a turn start of this turn index that the session row shows). So a gate that refuses a later attempt
 * records the prompt when no record exists, and never a second time. After the hold the prompt is in the stash,
 * which no step records again. `otherwise` is the rule for any other prompt.
 */
function heldPromptRecorded(result: TurnResult, isBootstrap: boolean | undefined, sender: MessageSender | undefined, otherwise: boolean): boolean {
    return isBootstrap === true && sender !== undefined ? result.promptRecorded === true : otherwise;
}

/**
 * Session workspaces (1.0.80): the attach or the path check failed, so the
 * model was not called. Hold the prompt, pick the next attempt from the
 * schedule, and let another worker try after two failures in a row on one
 * worker (docs/proposals/session-workspaces.md, section 4.7).
 */
function* holdForWorkspace(
    runtime: DurableSessionRuntime,
    result: TurnResult,
    sourcePrompt: string,
    clientMessageIds?: string[],
    isBootstrap?: boolean,
    requiredTool?: string,
    sender?: MessageSender,
    attachments?: PromptAttachmentRef[],
): Generator<any, void, any> {
    const { ctx, state, options } = runtime;
    const wait = result as any;
    // The agent's own wait, interrupted by the refused message, is still
    // owed: it resumes after the turn that finally runs, as the held note
    // tells the model. A gate's wait is never re-armed.
    if (timerGate(state.interruptedWaitTimer)) state.interruptedWaitTimer = null;
    yield* stashBudgetRefusedPrompt(
        runtime, sourcePrompt, clientMessageIds, isBootstrap, requiredTool, "workspace", sender, attachments,
        heldPromptRecorded(result, isBootstrap, sender, state.retryCount > 0),
    );
    holdRefusedTurnNote(runtime, sourcePrompt);
    nameHeldTurn(runtime);

    const failedOn = typeof wait.workerNodeId === "string" ? wait.workerNodeId : "";
    const code = typeof wait.code === "string" ? wait.code : undefined;
    const previous = state.workspaceRetry ?? { step: 0, failures: { workerNodeId: "", count: 0 } };
    const failures = failedOn && previous.failures.workerNodeId === failedOn
        ? { workerNodeId: failedOn, count: previous.failures.count + 1 }
        : { workerNodeId: failedOn, count: 1 };
    const delayMs = workspaceRetryDelayMs(previous.step, wait.retryAfterMs, state.workspaceRetryScheduleMs);
    state.workspaceRetry = { step: previous.step + 1, failures };
    state.workspaceStatus = { state: "unavailable", ...(code ? { code } : {}) };
    ctx.traceInfo(
        `[orch] workspace unavailable (${code ?? "unknown"}) on ${failedOn || "unknown worker"}: `
        + `attempt ${state.workspaceRetry.step}, ${failures.count} in a row there; retry in ${delayMs}ms`,
    );

    // Two failures in a row on one worker: release affinity so the next
    // attempt may land elsewhere. The count is not reset by the release, so
    // every further failure there releases again, until a check passes.
    if (failures.count >= 2 && state.blobEnabled) {
        yield* releaseAffinity(runtime, "workspace_unavailable", {
            ...(code ? { code } : {}),
            workerNodeId: failedOn,
            failures: failures.count,
        });
    } else {
        const plan = planHoldRelease({
            blobEnabled: state.blobEnabled,
            seconds: Math.ceil(delayMs / 1000),
            holdWindowSeconds: options.idleTimeout,
        });
        if (plan.shouldRelease) yield* releaseAffinity(runtime, "timer");
    }

    const startedAt: number = yield ctx.utcNow();
    publishStatus(runtime, "waiting", {
        waitSeconds: Math.ceil(delayMs / 1000),
        waitReason: wait.reason,
        waitStartedAt: startedAt,
        gate: "workspace",
        ...(code ? { workspaceCode: code } : {}),
    });
    state.activeTimer = {
        deadlineMs: startedAt + delayMs,
        originalDurationMs: delayMs,
        reason: String(wait.reason ?? "workspace unavailable"),
        type: "workspace_retry",
        gate: "workspace",
    };
}

function* synthesizeWaitInterruptReplyIfNeeded(
    runtime: DurableSessionRuntime,
    result: TurnResult,
): Generator<any, TurnResult, any> {
    if (
        runtime.state.interruptedWaitTimer?.interruptKind === "user"
        && (result.type === "completed" || result.type === "wait")
        && !(typeof result.content === "string" && result.content.trim())
    ) {
        const content = "I'm here. Resuming the timer.";
        const next = { ...result, content } as TurnResult;
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "assistant.message",
            data: {
                content,
                synthetic: true,
                reason: "wait_interrupt_empty_reply",
            },
        }]);
        runtime.ctx.traceInfo("[orch] synthesized visible assistant reply for wait interrupt");
        return next;
    }
    return result;
}

export function* handleTurnResult(
    runtime: DurableSessionRuntime,
    result: TurnResult,
    sourcePrompt: string,
    cycleOrigin?: "cron" | "cron_at",
    clientMessageIds?: string[],
    // Whether the prompt was an agent's own bootstrap rather than anyone's
    // words. Only the budget stash below needs it, and only to attribute the
    // durable record it writes.
    isBootstrap?: boolean,
    requiredTool?: string,
    // 1.0.80: who wrote the prompt and its images, so a gate can hold them.
    sender?: MessageSender,
    attachments?: PromptAttachmentRef[],
): Generator<any, void, any> {
    const { ctx, state, options } = runtime;
    result = coerceChildQuestionToWait(runtime, result);
    const gate = result.type === "wait" ? timerGate(result as any) : undefined;
    const budgetRefusal = gate !== undefined;
    // 1.0.83 (design 5.5): the transition table for the attempt that carried the invocation (an error result's row is noted where it is handled).
    yield* noteIntakeAttempt(runtime, intakeResultEvent(result.type, budgetRefusal));
    // PR 270: a turn that ran and succeeded drops a failed turn's report still owed (no report after a success).
    if (!budgetRefusal && result.type !== "error" && result.type !== "stopped" && result.type !== "cancelled") dropWorkflowTurnFailure(runtime);
    // "I'm here. Resuming the timer." is for a turn that RAN and said
    // nothing. A gate refusal is a turn that never ran — fabricating an
    // assistant reply for it put words in the transcript that answered a
    // message which was not there.
    if (!budgetRefusal) {
        result = yield* synthesizeWaitInterruptReplyIfNeeded(runtime, result);
    }
    // The activity folded the stashed prompts into the prompt. Once the model
    // got it, holding them longer would replay them twice.
    // A completed turn answered the held prompts, also when its answer is that the session can never have the folder.
    // A system agent's first message stays until it worked: each attempt brings it again.
    if (result.type === "completed" || (modelGotPrompt(state, result) && !state.firstMessageOwed)) {
        state.budgetStash = null;
    }
    // A turn that failed for good leaves its name to one more turn, for the list of what already ran: until a conversation has it.
    // The refusal of a folder is an answer without a model. The conversation of a stopped turn is not saved, so the older names stay; it leaves none itself.
    // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla NextTurn
    const own = (name: string): boolean => name === runtime.turnName;
    if (result.type === "stopped") {
        if (!state.budgetStash && !state.workspaceHeldNote) state.earlierTurnNames = state.earlierTurnNames.filter((name) => !own(name));
    } else if (modelGotPrompt(state, result) && !(result.type === "completed" && result.notRun)) state.earlierTurnNames = result.type === "error" ? state.earlierTurnNames.filter(own) : [];
    // Session workspaces: a turn got past the gate, so the workspace is back.
    if (result.workspaceAttached === true && state.workspaceStatus?.state === "unavailable") {
        state.workspaceStatus = { state: "ready" };
        state.workspaceRetry = null;
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.workspace_available",
            data: { revision: Math.max(1, state.workspaceRevision) },
        }]);
    }

    switch (result.type) {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
        case "completed": {
            ctx.traceInfo(`[response] ${result.content}`);
            if (result.notRun) {
                // The worker answered before the turn began, so no write of its own ends it, or an earlier attempt of it.
                // TLA+: docs/formal/tools-sandbox/ToolsSandboxCallEnd.tla RefusedForGood
                const closed: any = yield runtime.manager.updateCmsState(runtime.input.sessionId, "idle", null, null, givesTurnUp(runtime));
                yield* dropConvertedMessages(runtime, closed?.replacedClientMessageIds);
                state.carriedSteers = [];
            }
            yield* writeLatestResponse(runtime, {
                iteration: state.iteration,
                type: "completed",
                content: result.content,
                model: (result as any).model,
            });

            if (result.forceContinuePrompt) {
                ctx.traceInfo(`[orch] continuing after terminal model switch failure`);
                yield* versionedContinueAsNew(runtime, continueInputWithPrompt(runtime, result.forceContinuePrompt, {
                    bootstrapPrompt: true,
                }));
                return;
            }

            // Read the timer the scheduler actually armed (including resumed
            // waits and exhausted cron_at schedules), not a second clock.
            if (!(options.parentSessionId && runtime.input.isSystem && !state.cronSchedule && !state.cronAtSchedule)) {
                yield* schedulePostTurnContinuation(runtime);
            }
            if (options.parentSessionId) {
                const timer = state.activeTimer;
                const running = timer && (timer.type === "wait" || timer.type === "cron" || timer.type === "cron_at");
                const cycleReport = result.cycleReport;
                const cycleMaterial = cycleReport?.status === "material" || cycleReport?.status === "blocked"
                    ? true
                    : cycleReport?.status === "quiet"
                        ? false
                        : undefined;
                const wakeDecision = shouldWakeParentForChildUpdate({
                    update: {
                        kind: "completed",
                        summary: cycleReport?.summary || result.content,
                        ...(cycleOrigin ? { cyclic: true, childIdle: !running } : {}),
                        ...(cycleMaterial !== undefined ? { material: cycleMaterial } : {}),
                        ...(cycleReport?.status === "blocked" ? { result: { verdict: "blocked" as const } } : {}),
                    },
                    contract: state.config.childContract,
                });
                // A spawned child's FIRST completion always reaches the parent
                // regardless of the wake policy: suppressing it (e.g. a
                // wakeOn=completion contract classifying a verdict-less final
                // answer as merely "material") strands the parent until a
                // human pokes. Later completions respect the contract.
                const firstParentReport = !cycleOrigin && !state.reportedFirstCompletionToParent;
                if (wakeDecision.wake || firstParentReport) {
                    state.reportedFirstCompletionToParent = true;
                    try {
                        const summary = cycleReport?.summary?.slice(0, 600).replace(/[\r\n]+/g, " ");
                        const prefix = summary ? `Summary: ${summary}\n` : "";
                        const meta = [
                            `from=${runtime.input.sessionId}`,
                            `type=completed`,
                            `iter=${state.iteration}`,
                            running ? `state=running next=${new Date(timer.deadlineMs).toISOString()}` : "state=idle",
                            ...(summary ? ["summary=1"] : []),
                            ...(cycleOrigin ? [`cycle=${cycleOrigin}`] : []),
                            ...(cycleReport?.status ? [`status=${cycleReport.status}`] : []),
                        ].join(" ");
                        yield runtime.manager.sendToSession(options.parentSessionId,
                            `[CHILD_UPDATE ${meta}]\n${prefix}${result.content.slice(0, 2000 - prefix.length)}`);
                    } catch (err: any) {
                        ctx.traceInfo(`[orch] sendToSession(parent) failed: ${err.message} (non-fatal)`);
                    }
                } else {
                    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                        eventType: "session.child_update_suppressed",
                        data: { direction: "child_to_parent", updateType: "completed", cycleOrigin, cycleReport, ...wakeDecision },
                    }]);
                }

            }
            return;
        }

        case "cron":
            applyCronAction(runtime, result, sourcePrompt);
            return;

        case "cron_at":
            yield* applyCronAtAction(runtime, result, sourcePrompt);
            return;

        case "signal_wait": {
            state.retryCount = 0;
            if (result.content) {
                yield* writeLatestResponse(runtime, {
                    iteration: state.iteration,
                    type: "wait",
                    content: result.content,
                    waitReason: result.reason,
                    ...(result.timeoutSeconds !== undefined ? { waitSeconds: result.timeoutSeconds } : {}),
                    model: (result as any).model,
                });
            }
            if (result.action === "cancel") {
                yield* cancelSignalWait(runtime, {
                    winner: "cancel",
                    reason: result.reason ?? "Cancelled by agent",
                    publishIdle: false,
                });
                yield runtime.manager.updateCmsState(runtime.input.sessionId, "idle");
                yield* schedulePostTurnContinuation(runtime);
                return;
            }
            state.interruptedWaitTimer = null;
            ensureTaskContext(runtime, sourcePrompt);
            yield* armSignalWait(runtime, {
                mode: result.mode,
                names: result.names ?? [],
                timeoutSeconds: result.timeoutSeconds,
                reason: result.reason,
            });
            yield runtime.manager.updateCmsState(runtime.input.sessionId, "waiting");
            return;
        }

        case "wait": {
            if (gate === "workspace") {
                yield* holdForWorkspace(runtime, result, sourcePrompt, clientMessageIds, isBootstrap, requiredTool, sender, attachments);
                return;
            }
            if (!budgetRefusal && state.pendingSignalWait) {
                yield* cancelSignalWait(runtime, {
                    winner: "cancel",
                    reason: "Replaced by wait",
                    publishIdle: false,
                });
            }
            state.interruptedWaitTimer = null;
            ensureTaskContext(runtime, sourcePrompt);

            // ── a gate refusal must not destroy the prompt that asked ──
            //
            // The transcript write for a prompt lives INSIDE the turn, so a
            // prompt whose turn the gate refuses was consumed from the queue
            // and then simply lost: no user.message, no replay, no trace.
            // The person saw a ✓ and their words went nowhere — including
            // the very FIRST message of a session blocked at creation.
            //
            // So: record it durably NOW (the ✓ becomes true), stash it, and
            // let it ride into every retry until a turn actually runs.
            if (budgetRefusal) {
                yield* stashBudgetRefusedPrompt(runtime, sourcePrompt, clientMessageIds, isBootstrap, requiredTool, "budget", sender, attachments,
                    heldPromptRecorded(result, isBootstrap, sender, false));
                nameHeldTurn(runtime);
            }

            ctx.traceInfo(`[orch] durable timer: ${result.seconds}s (${result.reason})`);

            // Lifecycle protocol: waits within the hold window keep the
            // affinity GUID (worker stays warm — this is now the default,
            // no wait_on_worker opt-in needed); longer waits release. The
            // legacy `preserveWorkerAffinity` flag is accepted and simply
            // subsumed: holds within the window always preserve affinity.
            const waitPlan = planHoldRelease({
                blobEnabled: state.blobEnabled,
                seconds: result.seconds,
                holdWindowSeconds: options.idleTimeout,
            });
            if (waitPlan.shouldRelease) {
                yield* releaseAffinity(runtime, "timer");
            }

            const waitStartedAt: number = yield ctx.utcNow();
            if (result.content) {
                yield* writeLatestResponse(runtime, {
                    iteration: state.iteration,
                    type: "wait",
                    content: result.content,
                    waitReason: result.reason,
                    waitSeconds: result.seconds,
                    waitStartedAt,
                    model: (result as any).model,
                });
                ctx.traceInfo(`[orch] intermediate: ${result.content.slice(0, 80)}`);
            }

            publishStatus(runtime, "waiting", {
                waitSeconds: result.seconds,
                waitReason: result.reason,
                waitStartedAt,
                preserveWorkerAffinity: !waitPlan.shouldRelease,
            });

            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.wait_started",
                data: { seconds: result.seconds, reason: result.reason, preserveAffinity: !waitPlan.shouldRelease },
            }]);

            state.activeTimer = {
                deadlineMs: waitStartedAt + result.seconds * 1000,
                originalDurationMs: result.seconds * 1000,
                reason: result.reason,
                type: "wait",
                content: result.content,
                budget: gate === "budget",
                ...(gate ? { gate } : {}),
            };
            if (options.parentSessionId) {
                const notifyContent = result.content
                    ? result.content.slice(0, 2000)
                    : `[wait: ${result.reason} (${result.seconds}s)]`;
                // ≥1.0.71: a bare wait is a heartbeat (waitIsHeartbeat). The
                // child interrupts its parent from a wait only with
                // wait({material: true}); the QUESTION FOR PARENT coercion
                // stays material inside the classifier.
                const wakeDecision = shouldWakeParentForChildUpdate({
                    update: {
                        kind: "wait",
                        summary: notifyContent,
                        waitIsHeartbeat: true,
                        ...((result as any).material === true ? { material: true } : {}),
                    },
                    contract: state.config.childContract,
                });
                if (wakeDecision.wake) {
                    try {
                        yield runtime.manager.sendToSession(options.parentSessionId,
                            `[CHILD_UPDATE from=${runtime.input.sessionId} type=wait iter=${state.iteration} state=running next=${new Date(state.activeTimer.deadlineMs).toISOString()}]\n${notifyContent}`);
                    } catch (err: any) {
                        ctx.traceInfo(`[orch] sendToSession(parent) wait failed: ${err.message} (non-fatal)`);
                    }
                } else {
                    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                        eventType: "session.child_update_suppressed",
                        data: { direction: "child_to_parent", updateType: "wait", ...wakeDecision },
                    }]);
                }
            }

            return;
        }

        case "input_required": {
            if (state.pendingSignalWait) {
                yield* cancelSignalWait(runtime, {
                    winner: "cancel",
                    reason: "Replaced by ask_user",
                    publishIdle: false,
                });
            }
            ctx.traceInfo(`[orch] waiting for user input: ${result.question}`);
            yield* writeLatestResponse(runtime, {
                iteration: state.iteration,
                type: "input_required",
                question: result.question,
                choices: result.choices,
                allowFreeform: result.allowFreeform,
                model: (result as any).model,
            });

            state.pendingInputQuestion = {
                iteration: state.iteration,
                question: result.question,
                choices: result.choices,
                allowFreeform: result.allowFreeform,
            };
            publishStatus(runtime, "input_required");

            if (!state.blobEnabled || options.inputGracePeriod < 0) {
                return;
            }

            // Lifecycle protocol: waiting on a human is a HOLD, not a
            // dehydrate — arm the hold-window timer directly (its fire
            // releases affinity; an answer within the window lands warm).
            if (options.inputGracePeriod === 0) {
                const inputHoldNow: number = yield ctx.utcNow();
                const inputHoldSeconds = options.idleTimeout > 0 ? options.idleTimeout : 1_800;
                state.activeTimer = {
                    deadlineMs: inputHoldNow + inputHoldSeconds * 1000,
                    originalDurationMs: inputHoldSeconds * 1000,
                    reason: "idle timeout (input required)",
                    type: "idle",
                };
                return;
            }

            const graceNow: number = yield ctx.utcNow();
            state.activeTimer = {
                deadlineMs: graceNow + options.inputGracePeriod * 1000,
                originalDurationMs: options.inputGracePeriod * 1000,
                reason: "input grace period",
                type: "input-grace",
                question: result.question,
                choices: result.choices,
                allowFreeform: result.allowFreeform,
            };
            return;
        }

        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
        case "cancelled":
            ctx.traceInfo("[session] turn cancelled");
            return;

        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack
        case "stopped": {
            // The V4 activity owns Stop settlement; preserve schedules and
            // avoid a second transcript line beside the durable user.stop.
            ctx.traceInfo("[session] turn reported stopped");
            state.retryCount = 0;
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.turn_stopped",
                data: {
                    reason: (result as any).reason ?? "Stopped by user",
                    turnIndex: state.iteration - 1,
                    interrupt: "turn-result",
                    ...(clientMessageIds && clientMessageIds.length > 0 ? { clientMessageIds } : {}),
                },
            }]);
            if (state.firstMessageOwed) {
                state.retryCount = 1;
                yield* handleGenericRetry(runtime, (result as any).reason ?? "Stopped by user", {
                    sourcePrompt, systemOnlyTurn: false, requiredTool, cycleOrigin, clientMessageIds, sender, attachments,
                    phase: "turn.result.error", bootstrap: isBootstrap === true, promptRecorded: result.promptRecorded === true,
                    // The Stop ended the commands of that turn, so the next attempt is a turn of its own.
                    turnName: null,
                }, true);
                return;
            }
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla OrchCms
            yield runtime.manager.updateCmsState(runtime.input.sessionId, "idle");
            yield* schedulePostTurnContinuation(runtime);
            return;
        }

        case "set_workspace":
            yield* applyAgentWorkspaceChange(runtime, result);
            return;

        case "set_workspace_extra":
            yield* applyAgentWorkspaceExtrasChange(runtime, result as Extract<TurnResult, { type: "set_workspace_extra" }>);
            return;

        case "spawn_agent":
        case "message_agent":
        case "check_agents":
        case "list_sessions":
        case "wait_for_agents":
        case "complete_agent":
        case "cancel_agent":
        case "delete_agent":
            yield* handleSubAgentAction(runtime, result);
            return;

        case "error": {
            const missingStateIndex = result.message.indexOf(SESSION_STATE_MISSING_PREFIX);
            if (missingStateIndex >= 0) {
                const fatalError = result.message.slice(missingStateIndex + SESSION_STATE_MISSING_PREFIX.length).trim();
                ctx.traceInfo(`[orch] fatal missing session state: ${fatalError}`);
                publishStatus(runtime, "failed", { error: fatalError, fatal: true });
                state.carriedSteers = [];
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack, OrchCms
                yield runtime.manager.updateCmsState(runtime.input.sessionId, "failed", fatalError);
                throw new Error(fatalError);
            }

            // The throw path short-circuits auth failures to an honest
            // "fix your key" stop; a 401 the activity RETURNED took the
            // generic retry loop instead. Same failure, same answer.
            if (isAuthFailureError(result.message) && !state.firstMessageOwed) {
                ctx.traceInfo(`[orch] turn returned auth error; not retrying: ${result.message}`);
                yield* projectAuthFailure(runtime, result.message, clientMessageIds);
                return;
            }

            if (result.retryable === false && !state.firstMessageOwed) {
                ctx.traceInfo(`[orch] turn returned non-retryable error: ${result.message}`);
                yield* projectNonRetryableTurnFailure(runtime, result.message, clientMessageIds);
                return;
            }

            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Ack, FailedAttempt
            state.retryCount++;
            ctx.traceInfo(`[orch] turn returned error (attempt ${state.retryCount}/${MAX_RETRIES}): ${result.message}`);

            const rc: RetryContext = {
                sourcePrompt,
                systemOnlyTurn: false,
                requiredTool,
                cycleOrigin,
                clientMessageIds,
                sender,
                attachments,
                phase: "turn.result.error",
                bootstrap: isBootstrap === true,
                // The turn activity's word that the opening prompt's record exists: a record step confirmed it. An
                // attempt that returned before its turn start (a failed admission read, a session lock that was
                // not acquired) wrote no record and does not say so, and its retry records the prompt. The worker
                // says it for a session's opening prompt alone (session-proxy.ts withOpeningRecord), so the owed
                // retry of any other prompt, a system-only turn's too, keeps the shape it had.
                // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
                promptRecorded: result.promptRecorded === true,
                turnName: runtime.turnName ?? null,
            };

            if (isCopilotConnectionClosedError(result.message) && !state.firstMessageOwed) {
                yield* handleConnectionClosedRetry(runtime, result.message, rc);
                return;
            }

            yield* handleGenericRetry(runtime, result.message, rc);
            return;
        }
    }
}

// ─── processTimer: handle fired timers by type ──────────────

export function* processTimer(
    runtime: DurableSessionRuntime,
    timerItem: any,
): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const timer = timerItem.timer;
    switch (timer.type) {
        case "signal-timeout": {
            const timeoutPrompt = yield* resolveSignalWaitTimeout(runtime, timerItem.firedAtMs, timer.waitId);
            if (!timeoutPrompt) return;
            runtime.intakeStimulus = "timer";
            yield* processPrompt(
                runtime,
                flushPendingChildDigestIntoPrompt(runtime, timeoutPrompt) ?? timeoutPrompt,
                true,
                undefined,
                undefined,
                undefined,
                systemSender("signal"),
            );
            return;
        }
        case "wait": {
            const seconds = Math.round(timer.originalDurationMs / 1000);
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.wait_completed",
                data: { seconds },
            }]);
            // 1.0.80: a budget wait's timer is not the agent's own wait, so
            // it does not wake with the agent's wait text (test F11).
            if (timerGate(timer) === "budget") {
                runtime.intakeStimulus = "gate_retry";
                yield* processPrompt(runtime, flushPendingChildDigestIntoPrompt(runtime, BUDGET_TIMER_WAKE_PROMPT) ?? BUDGET_TIMER_WAKE_PROMPT, false);
                return;
            }
            const timerPrompt = `The ${seconds} second wait is now complete. Continue with your task.`;
            const resumeSystemPrompt = [
                timer.reason ? `Wait reason: "${timer.reason}".` : undefined,
                state.taskContext ? `Original user request: "${state.taskContext}".` : undefined,
                "Resume the interrupted task now.",
                "Do not treat this as a new unrelated user request.",
                "Do not call wait() again for the delay that already finished.",
            ].filter(Boolean).join(" ");
            // ≥1.0.71: a child digest held for this wake-up (queue.ts
            // nextTimerCandidate) rides into the prompt here, so holding it
            // never loses it.
            runtime.intakeStimulus = "timer";
            yield* processPrompt(
                runtime,
                flushPendingChildDigestIntoPrompt(runtime, appendSystemContext(timerPrompt, resumeSystemPrompt) ?? timerPrompt) ?? timerPrompt,
                false,
            );
            return;
        }
        case "cron": {
            const activeCron = state.cronSchedule;
            if (!activeCron) {
                // A cancel cannot retract the already-scheduled durable timer,
                // so a stale cron fire with no schedule is expected — ignore it.
                ctx.traceInfo("[orch] cron timer fired but no active cronSchedule exists");
                return;
            }
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.cron_fired",
                data: {},
            }]);
            const cycleReportGuidance = "If this cycle finds material changes or blockers that should wake your parent, call report_cycle(status='material' or status='blocked', summary='...') before finishing. If nothing material changed, do NOT call report_cycle at all — just end the turn silently. Do not emit report_cycle(status='quiet') on an uneventful cycle, and never write a tool call as text.";
            const cronPrompt = `[SYSTEM: Scheduled cron wake-up for: "${activeCron.reason}". Resume your recurring task. ${cycleReportGuidance}]`;
            runtime.intakeStimulus = "timer";
            if (timer.shouldRehydrate) {
                yield* processPrompt(
                    runtime,
                    flushPendingChildDigestIntoPrompt(runtime, wrapWithResumeContext(runtime, "Resume your recurring task.",
                        `Scheduled cron wake-up for: "${activeCron.reason}". ${cycleReportGuidance}`)) ?? cronPrompt,
                    true,
                    undefined,
                    undefined,
                    "cron",
                );
            } else {
                yield* processPrompt(runtime, flushPendingChildDigestIntoPrompt(runtime, cronPrompt) ?? cronPrompt, true, undefined, undefined, "cron");
            }
            return;
        }
        case "cron_at": {
            const activeCronAt = state.cronAtSchedule;
            if (!activeCronAt) {
                ctx.traceInfo("[orch] cron_at timer fired but no active cronAtSchedule exists");
                return;
            }
            const scheduledAtMs = activeCronAt.nextFireAtMs ?? timer.deadlineMs;
            const occurrenceKey = activeCronAt.nextOccurrenceKey;
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.cron_at_fired",
                data: {
                    scheduledAt: new Date(scheduledAtMs).toISOString(),
                    occurrenceKey,
                    tz: activeCronAt.tz,
                    minute: activeCronAt.minute,
                    hour: activeCronAt.hour,
                    dayOfWeek: activeCronAt.dayOfWeek,
                    dayOfMonth: activeCronAt.dayOfMonth,
                    firesCompleted: activeCronAt.firesCompleted + 1,
                },
            }]);
            const firedSchedule = {
                ...activeCronAt,
                firesCompleted: activeCronAt.firesCompleted + 1,
                ...(occurrenceKey ? { lastOccurrenceKey: occurrenceKey } : {}),
                nextFireAtMs: undefined,
                nextOccurrenceKey: undefined,
            };
            const finalFire = firedSchedule.maxFires !== undefined && firedSchedule.firesCompleted >= firedSchedule.maxFires;
            state.cronAtSchedule = finalFire ? undefined : firedSchedule;
            if (finalFire) {
                yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                    eventType: "session.cron_at_completed",
                    data: { reason: firedSchedule.reason, firesCompleted: firedSchedule.firesCompleted, maxFires: firedSchedule.maxFires },
                }]);
            }
            const description = describeCronAt(activeCronAt);
            const cronAtPrompt =
                `[SYSTEM: Scheduled wall-clock cron wake-up for "${activeCronAt.reason}". ` +
                `Schedule: ${description}. Scheduled fire: ${new Date(scheduledAtMs).toISOString()}. ` +
                `Resume your recurring task now. ` +
                `If this cycle finds material changes or blockers that should wake your parent, call report_cycle(status='material' or status='blocked', summary='...') before finishing. ` +
                `If nothing material changed, do NOT call report_cycle at all — just end the turn silently. ` +
                `Do not emit report_cycle(status='quiet') on an uneventful cycle, and never write a tool call as text.]`;
            runtime.intakeStimulus = "timer";
            if (timer.shouldRehydrate) {
                yield* processPrompt(
                    runtime,
                    flushPendingChildDigestIntoPrompt(runtime, wrapWithResumeContext(runtime, "Resume your recurring task.",
                        `Scheduled wall-clock cron wake-up for "${activeCronAt.reason}". ` +
                        `Schedule: ${description}. Scheduled fire: ${new Date(scheduledAtMs).toISOString()}. ` +
                        `If this cycle finds material changes or blockers that should wake your parent, call report_cycle(status='material' or status='blocked', summary='...') before finishing. ` +
                        `If nothing material changed, do NOT call report_cycle at all — just end the turn silently. ` +
                        `Do not emit report_cycle(status='quiet') on an uneventful cycle, and never write a tool call as text.`)) ?? cronAtPrompt,
                    true,
                    undefined,
                    undefined,
                    "cron_at",
                );
            } else {
                yield* processPrompt(runtime, flushPendingChildDigestIntoPrompt(runtime, cronAtPrompt) ?? cronAtPrompt, true, undefined, undefined, "cron_at");
            }
            return;
        }
        case "workspace_retry": {
            // Session workspaces: attach again. The worker runs the attach and
            // the path check first; if they pass, the held prompts run as one
            // normal turn, and if not, no model is called and the session is
            // held again. The wake text is [SYSTEM:] traffic, never stashed.
            runtime.intakeStimulus = "gate_retry";
            yield* processPrompt(runtime, WORKSPACE_RETRY_WAKE_PROMPT, true);
            return;
        }
        case "idle": {
            // Lifecycle protocol: hold window expired → release the worker.
            // No dehydrate — every completed turn already committed its
            // snapshot; the old worker's copy is a cache its own eviction
            // clock reclaims.
            ctx.traceInfo("[session] hold window expired, releasing worker affinity");
            yield* releaseAffinity(runtime, "idle");
            return;
        }
        case "agent-poll": {
            if (state.waitingForAgentIds) {
                const stillRunning = state.waitingForAgentIds.filter(id => {
                    const agent = state.subAgents.find(a => a.orchId === id);
                    return agent && !isSubAgentTerminalStatus(agent.status);
                });
                ctx.traceInfo(`[orch] wait_for_agents: fallback poll, checking ${stillRunning.length} agents`);
                for (const targetId of stillRunning) {
                    const agent = state.subAgents.find(a => a.orchId === targetId);
                    if (!agent || isSubAgentTerminalStatus(agent.status)) continue;
                    try {
                        const rawStatus: string = yield runtime.manager.getSessionStatus(agent.sessionId);
                        const parsed = JSON.parse(rawStatus);
                        if (parsed.status === "failed") {
                            agent.status = "failed";
                        } else if (parsed.status === "completed") {
                            agent.status = "completed";
                        } else if (parsed.status === "cancelled") {
                            agent.status = "cancelled";
                        } else if (parsed.status === "waiting") {
                            agent.status = "waiting";
                        } else if (parsed.status === "idle") {
                            // Quiescent child: answered and parked with an empty
                            // queue. It will never speak again unprompted, so
                            // treating it as still-running polls forever
                            // (observed live: 70+ min of 30s polls). "idle"
                            // satisfies the wait via isAgentWaitSettledStatus.
                            agent.status = "idle";
                        } else if (parsed.status === "input_required") {
                            agent.status = "input_required";
                        }
                        agent.result = getChildResultFromStatus(parsed, agent.result)?.slice(0, 2000);
                    } catch {}
                }

                if (yield* maybeResolveAgentWaitCompletion(runtime)) {
                    return;
                }

                const nowRunning = getStillRunningAgentIds(state.subAgents, state.waitingForAgentIds);

                if (state.pendingShutdown) {
                    const now: number = yield ctx.utcNow();
                    if (now >= state.pendingShutdown.deadlineAtMs) {
                        const timeoutMessage =
                            `Graceful ${state.pendingShutdown.mode} timed out after ${Math.round(SHUTDOWN_TIMEOUT_MS / 1000)}s ` +
                            `waiting for ${nowRunning.length} child session(s): ${nowRunning.join(", ") || "unknown"}`;
                        // Issue 594: the session still ends as asked. A busy child has the command in its queue.
                        // TLA+: docs/formal/session-orchestration/OwnedRetry.tla ShutdownDeadline
                        ctx.traceInfo(`[orch] ${timeoutMessage}; ending anyway`);
                        yield* finalizePendingShutdown(runtime);
                        return;
                    }

                    const remainingMs = Math.max(0, state.pendingShutdown.deadlineAtMs - now);
                    const nextPollMs = Math.min(SHUTDOWN_POLL_INTERVAL_MS, remainingMs);
                    state.activeTimer = {
                        deadlineMs: now + nextPollMs,
                        originalDurationMs: nextPollMs,
                        reason: buildShutdownWaitReason(state.pendingShutdown),
                        type: "agent-poll",
                        agentIds: state.waitingForAgentIds,
                    };
                    publishStatus(runtime, "waiting", {
                        waitReason: buildShutdownWaitReason(state.pendingShutdown),
                        waitStartedAt: state.pendingShutdown.startedAtMs,
                        waitSeconds: Math.ceil(remainingMs / 1000),
                    });
                } else {
                    const now: number = yield ctx.utcNow();
                    state.activeTimer = {
                        deadlineMs: now + 30_000,
                        originalDurationMs: 30_000,
                        reason: `waiting for ${nowRunning.length} agent(s)`,
                        type: "agent-poll",
                        agentIds: state.waitingForAgentIds,
                    };
                    // Re-assert "waiting" each poll (mirrors the shutdown
                    // branch) so a stale "running" from a mid-wait worker
                    // swap self-heals instead of spinning "Working…".
                    publishStatus(runtime, "waiting", {
                        waitReason: `waiting for ${nowRunning.length} agent(s)`,
                        waitStartedAt: now,
                    });
                }
            }
            return;
        }
        case "input-grace": {
            // Lifecycle protocol: grace elapsed without an answer → enter
            // the hold window (idle timer). The eventual idle fire releases
            // affinity; an answer any time before that lands warm.
            const graceElapsedNow: number = yield runtime.ctx.utcNow();
            const holdSeconds = runtime.options.idleTimeout > 0 ? runtime.options.idleTimeout : 1_800;
            state.activeTimer = {
                deadlineMs: graceElapsedNow + holdSeconds * 1000,
                originalDurationMs: holdSeconds * 1000,
                reason: "idle timeout (input required)",
                type: "idle",
            };
            return;
        }
    }
}
