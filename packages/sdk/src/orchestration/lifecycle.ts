import type {
    CommandMessage,
    CommandResponse,
    OrchestrationInput,
    PilotSwarmSessionStatus,
    SessionCommandResponse,
    SessionResponsePayload,
    SessionStatusSignal,
    TurnAction,
} from "../types.js";
import { describeCronAt } from "../cron-at.js";
import { normalizeMessageSender } from "../message-sender.js";
import {
    COMMAND_VERSION_KEY,
    RESPONSE_LATEST_KEY,
    RESPONSE_VERSION_KEY,
    commandResponseKey,
} from "../types.js";
import { createSessionProxy } from "../session-proxy.js";
import { sameWorkingFolder, sameWorkspace, validateWorkspaceText, workingFolderOf } from "../workspace-check.js";
import {
    beginGracefulShutdown,
    cancelInFlightDistiller,
    type ShutdownMode,
} from "./agents.js";
import {
    type ActiveTimer,
    FIRST_SUMMARIZE_DELAY,
    INTERNAL_SYSTEM_TURN_PROMPT,
    REPEAT_SUMMARIZE_DELAY,
    WORKSPACE_RELEASE_CAP_MS,
    WORKSPACE_RETRY_WAKE_PROMPT,
    timerGate,
    gateHoldsTurn,
    workspaceChangedNote,
    extraFoldersChangedNote,
    addCancelledMessageIds,
    touchRecentClientMessageIds,
    restoreOwnedRetry,
    type DurableSessionRuntime,
    type PendingChildDigest,
} from "./state.js";
import {
    appendSystemContext,
    extractPromptSystemContext,
    mergePrompt,
    validClientMessageIds,
} from "./utils.js";
import { assertIntakeContinueAsNewTarget, carryIntakeState, type IntakeCarryingInput } from "./intake-state.js";
import { IntakeInvariantError } from "./intake-machine.js";
import { LIVE_SESSION_PROXY_CONTRACT } from "./proxy-contract.js";
import { cancelSignalWait } from "./signals.js";

// ─── Custom status / KV helpers ─────────────────────────────

export function publishStatus(
    runtime: DurableSessionRuntime,
    status: PilotSwarmSessionStatus,
    extra: Record<string, unknown> = {},
): void {
    const { state } = runtime;
    const signal: SessionStatusSignal = {
        status,
        iteration: state.iteration,
        ...(state.lastResponseVersion > 0 ? { responseVersion: state.lastResponseVersion } : {}),
        ...(state.lastCommandVersion > 0 ? { commandVersion: state.lastCommandVersion } : {}),
        ...(state.lastCommandId ? { commandId: state.lastCommandId } : {}),
        ...(state.cronAtSchedule
            ? {
                cronActive: true,
                cronKind: "wall-clock",
                cronReason: state.cronAtSchedule.reason,
                cronNextFireAt: state.cronAtSchedule.nextFireAtMs,
                cronTimezone: state.cronAtSchedule.tz,
                cronMaxFires: state.cronAtSchedule.maxFires,
                cronFiresCompleted: state.cronAtSchedule.firesCompleted,
            }
            : state.cronSchedule
            ? {
                cronActive: true,
                cronKind: "interval",
                cronInterval: state.cronSchedule.intervalSeconds,
                cronReason: state.cronSchedule.reason,
            }
            : { cronActive: false }),
        ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
        ...extra,
        // A late answer may finish another turn while this question remains open.
        // Keep the question independently of latestResponse and its newer iteration.
        ...(status === "input_required" && state.pendingInputQuestion ? {
            pendingQuestion: state.pendingInputQuestion.question,
            questionIteration: state.pendingInputQuestion.iteration ?? state.iteration,
            choices: state.pendingInputQuestion.choices,
            allowFreeform: state.pendingInputQuestion.allowFreeform,
        } : {}),
    } as SessionStatusSignal;
    runtime.ctx.setCustomStatus(JSON.stringify(signal));
}

function writeJsonValue(ctx: any, key: string, value: unknown): void {
    ctx.setValue(key, JSON.stringify(value));
}

export function readCounter(ctx: any, key: string): number {
    const raw = ctx.getValue(key);
    if (raw == null) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

function bumpCounter(ctx: any, key: string): number {
    const next = readCounter(ctx, key) + 1;
    ctx.setValue(key, String(next));
    return next;
}

export function* writeLatestResponse(
    runtime: DurableSessionRuntime,
    payload: Omit<SessionResponsePayload, "schemaVersion" | "version" | "emittedAt">,
): Generator<any, SessionResponsePayload, any> {
    const version = bumpCounter(runtime.ctx, RESPONSE_VERSION_KEY);
    const emittedAt: number = yield runtime.ctx.utcNow();
    const responsePayload: SessionResponsePayload = {
        schemaVersion: 1,
        version,
        emittedAt,
        ...payload,
    };
    writeJsonValue(runtime.ctx, RESPONSE_LATEST_KEY, responsePayload);
    runtime.state.lastResponseVersion = version;
    return responsePayload;
}

export function* writeCommandResponse(
    runtime: DurableSessionRuntime,
    response: CommandResponse,
): Generator<any, SessionCommandResponse, any> {
    const version = bumpCounter(runtime.ctx, COMMAND_VERSION_KEY);
    const emittedAt: number = yield runtime.ctx.utcNow();
    const payload: SessionCommandResponse = {
        ...response,
        schemaVersion: 1,
        version,
        emittedAt,
    };
    writeJsonValue(runtime.ctx, commandResponseKey(response.id), payload);
    runtime.state.lastCommandVersion = version;
    runtime.state.lastCommandId = response.id;
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.command_completed",
        data: { cmd: response.cmd, id: response.id },
    }]);
    return payload;
}

// ─── Hydration / dehydration / checkpointing ────────────────

export function wrapWithResumeContext(
    runtime: DurableSessionRuntime,
    userPrompt: string,
    extra?: string,
): string {
    const base = runtime.state.pendingRehydrationMessage ??
        `The session was dehydrated and has been rehydrated on a new worker. ` +
        `The LLM conversation history is preserved.`;
    runtime.state.pendingRehydrationMessage = undefined;
    const parts = [userPrompt, ``, `[SYSTEM: ${base}`];
    if (extra) parts.push(extra);
    parts.push(`]`);
    return parts.join("\n");
}

/**
 * Session lifecycle protocol (§3.4 tier 3): release the worker affinity by
 * rotating the GUID — a pure orchestration-state change, no activity at all.
 * Nothing needs uploading (every completed turn committed its snapshot
 * inside the runTurn activity) and nothing needs telling the old worker:
 * its local copy is a cache reclaimed by its own eviction clock. The next
 * event hydrates wherever duroxide places the new key.
 */
export function* releaseAffinity(
    runtime: DurableSessionRuntime,
    reason: string,
    eventData?: Record<string, unknown>,
): Generator<any, void, any> {
    const { ctx, state } = runtime;
    ctx.traceInfo(`[orch] releasing worker affinity (reason=${reason})`);
    state.activeTimer = null;
    // Session workspaces (1.0.80): before the session can move, the worker
    // that holds it cancels its shells, disconnects and tells the provider,
    // so no process there keeps writing to the shared checkout. Raced against
    // a cap: a session-pinned activity has no timeout of its own, and a dead
    // or hung worker must not hold the session. Only workspace sessions yield
    // here, so every present and future release site gets it for free.
    // After a clear, the worker may still hold the old folder: the release
    // is owed once (review F6). The worker releases what it has in memory.
    if (state.config.workspace || state.workspaceReleasePending) {
        state.workspaceReleasePending = false;
        try {
            const raced: any = yield ctx.race(
                // After a clear, the folder released is the old one.
                runtime.session.releaseWorkspace({
                    reason: state.config.workspace ? reason : "workspace_changed",
                    revision: Math.max(1, state.workspaceRevision),
                    turnIndex: state.iteration,
                }),
                ctx.scheduleTimer(WORKSPACE_RELEASE_CAP_MS),
            );
            if (raced?.index === 1) {
                ctx.traceInfo(`[orch] releaseWorkspace did not finish within ${WORKSPACE_RELEASE_CAP_MS}ms; releasing affinity anyway`);
            }
        } catch (err: any) {
            ctx.traceInfo(`[orch] releaseWorkspace failed (${err?.message ?? err}); releasing affinity anyway`);
        }
    }
    state.affinityKey = yield ctx.newGuid();
    runtime.session = createSessionProxy(ctx, runtime.input.sessionId, state.affinityKey, state.config, LIVE_SESSION_PROXY_CONTRACT);
    try {
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.affinity_released",
            data: { reason, snapshotVersion: state.snapshotVersion, ...(eventData ?? {}) },
        }]);
    } catch (err: any) {
        ctx.traceInfo(`[orch] affinity_released event failed (non-fatal): ${err.message ?? err}`);
    }
}

export function* maybeSummarize(runtime: DurableSessionRuntime): Generator<any, void, any> {
    if (runtime.options.isSystem) return;
    const now: number = yield runtime.ctx.utcNow();
    if (runtime.state.nextSummarizeAt === 0) {
        runtime.state.nextSummarizeAt = now + FIRST_SUMMARIZE_DELAY;
        return;
    }
    if (now < runtime.state.nextSummarizeAt) return;
    try {
        runtime.ctx.traceInfo(`[orch] summarizing session title`);
        yield runtime.manager.summarizeSession(runtime.input.sessionId);
    } catch (err: any) {
        runtime.ctx.traceInfo(`[orch] summarize failed: ${err.message}`);
    }
    runtime.state.nextSummarizeAt = now + REPEAT_SUMMARIZE_DELAY;
}

// ─── Task context / cron action helpers ─────────────────────

export function ensureTaskContext(runtime: DurableSessionRuntime, sourcePrompt?: string): void {
    if (runtime.state.taskContext || !sourcePrompt) return;
    runtime.state.taskContext = sourcePrompt.slice(0, 2000);
    const base = typeof runtime.options.baseSystemMessage === "string"
        ? runtime.options.baseSystemMessage ?? ""
        : (runtime.options.baseSystemMessage as any)?.content ?? "";
    runtime.state.config.systemMessage = base + (base ? "\n\n" : "") +
        "[RECURRING TASK]\n" +
        "Original user request (always remember, even if conversation history is truncated):\n\"" +
        runtime.state.taskContext + "\"";
}

export function applyCronAction(
    runtime: DurableSessionRuntime,
    action: Extract<TurnAction, { type: "cron" }>,
    sourcePrompt?: string,
): void {
    runtime.state.interruptedCronTimer = null;
    if (action.action === "cancel") {
        runtime.ctx.traceInfo("[orch] cron cancelled");
        runtime.state.cronSchedule = undefined;
        runtime.state.cronAtSchedule = undefined;
        return;
    }

    ensureTaskContext(runtime, sourcePrompt);
    runtime.state.cronAtSchedule = undefined;
    runtime.state.cronSchedule = {
        intervalSeconds: action.intervalSeconds,
        reason: action.reason,
    };
    runtime.ctx.traceInfo(`[orch] cron scheduled: every ${action.intervalSeconds}s (${action.reason})`);
}

export function* applyCronAtAction(
    runtime: DurableSessionRuntime,
    action: Extract<TurnAction, { type: "cron_at" }>,
    sourcePrompt?: string,
): Generator<any, void, any> {
    runtime.state.interruptedCronTimer = null;
    if (action.action === "cancel") {
        runtime.ctx.traceInfo("[orch] cron_at cancelled");
        runtime.state.cronAtSchedule = undefined;
        runtime.state.cronSchedule = undefined;
        yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
            eventType: "session.cron_at_cancelled",
            data: {},
        }]);
        return;
    }

    ensureTaskContext(runtime, sourcePrompt);
    const afterUtcMs: number = yield runtime.ctx.utcNow();
    const nextFire = yield runtime.manager.computeCronAtNextFire(action.schedule, afterUtcMs, action.schedule.lastOccurrenceKey);
    runtime.state.cronSchedule = undefined;
    runtime.state.cronAtSchedule = {
        ...action.schedule,
        firesCompleted: action.schedule.firesCompleted ?? 0,
        nextFireAtMs: nextFire.nextFireAtMs,
        nextOccurrenceKey: nextFire.occurrenceKey,
    };
    runtime.ctx.traceInfo(
        `[orch] cron_at scheduled: ${describeCronAt(runtime.state.cronAtSchedule)} (${runtime.state.cronAtSchedule.reason})`,
    );
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.cron_at_scheduled",
        data: {
            ...runtime.state.cronAtSchedule,
            nextFireAt: new Date(nextFire.nextFireAtMs).toISOString(),
            localTime: nextFire.localTime,
            skippedOccurrences: nextFire.skippedOccurrences,
        },
    }]);
}

/**
 * Session workspaces (1.0.80): set_session_workspace changed extra folders
 * only (section 4.10). The turn went on, so there is no continuation turn:
 * the change is merged into the stored record, the revision rises by one,
 * and the event is emitted, as soon as the turn ends (it is drained with
 * the queued schedule actions, not left for the next wake-up). The next
 * turn gets a short note, because the CLI lists extra folders only when it
 * next resumes from disk.
 */
export function* applyAgentWorkspaceExtrasChange(runtime: DurableSessionRuntime, result: Extract<TurnAction, { type: "set_workspace_extra" }>): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const action = result as any;
    const previous = state.config.workspace ?? null;
    if (!previous) {
        ctx.traceInfo("[orch] ignoring an extra-folder change: the session has no workspace now");
        return;
    }
    const extra: Record<string, unknown> = { ...(previous.extra ?? {}) };
    for (const [name, value] of Object.entries(action.extra && typeof action.extra === "object" ? action.extra : {})) {
        if (value === null) delete extra[name];
        else extra[name] = value;
    }
    const checked = validateWorkspaceText({ ...workingFolderOf(previous), ...(Object.keys(extra).length > 0 ? { extra } : {}) });
    if (!checked.ok) {
        ctx.traceInfo(`[orch] ignoring an extra-folder change with an invalid result: ${checked.message}`);
        return;
    }
    const next = checked.workspace;
    if (sameWorkspace(previous, next)) return;
    const revision = state.workspaceRevision + 1;
    const extraPaths = action.extraPaths && typeof action.extraPaths === "object" ? action.extraPaths as Record<string, string> : null;
    state.config.workspace = next;
    runtime.session = createSessionProxy(ctx, runtime.input.sessionId, state.affinityKey, state.config, LIVE_SESSION_PROXY_CONTRACT);
    state.workspaceRevision = revision;
    const note = extraFoldersChangedNote(previous, next, extraPaths);
    if (note) state.workspaceNotice = state.workspaceNotice ? `${state.workspaceNotice} ${note}` : note;
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.workspace_changed",
        data: {
            workspace: next, revision,
            path: typeof action.path === "string" ? action.path : null,
            ...(extraPaths ? { extraPaths } : {}),
            source: "agent",
        },
    }]);
    ctx.traceInfo(`[orch] agent changed extra folders: revision ${revision}`);
}

/**
 * What a turn queued that applies as soon as it ends: schedule changes, and
 * (1.0.80) extra-folder changes. Only the leading run of them; anything
 * after waits for its turn in decide().
 */
export function* drainLeadingQueuedScheduleActions(runtime: DurableSessionRuntime, sourcePrompt?: string): Generator<any, void, any> {
    const drains = new Set(["cron", "cron_at", "set_workspace_extra"]);
    while (drains.has(runtime.state.pendingToolActions[0]?.type as string)) {
        const action = runtime.state.pendingToolActions.shift()!;
        if (action.type === "cron") {
            applyCronAction(runtime, action as Extract<TurnAction, { type: "cron" }>, sourcePrompt);
        } else if (action.type === "cron_at") {
            yield* applyCronAtAction(runtime, action as Extract<TurnAction, { type: "cron_at" }>, sourcePrompt);
        } else {
            yield* applyAgentWorkspaceExtrasChange(runtime, action as Extract<TurnAction, { type: "set_workspace_extra" }>);
        }
    }
}

export const drainLeadingQueuedCronActions = drainLeadingQueuedScheduleActions;

// ─── Cancellation tombstone helpers ─────────────────────────

export function promptIdsIntersectCancellation(runtime: DurableSessionRuntime, ids: string[]): boolean {
    return ids.length > 0 && ids.some((id) => runtime.state.cancelledMessageIds.has(id));
}

export function* recordCancelledMessageIds(
    runtime: DurableSessionRuntime,
    ids: string[],
    reason: string,
): Generator<any, void, any> {
    const nextIds = ids.filter((id) => id && !runtime.state.emittedCancelledMessageIds.has(id));
    if (nextIds.length === 0) return;
    for (const id of nextIds) runtime.state.emittedCancelledMessageIds.add(id);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "pending_messages.cancelled",
        data: {
            clientMessageIds: nextIds,
            reason,
        },
    }]);
}

/**
 * Drop a cancelled prompt. Its ids leave the cancel set (the prompt is
 * consumed) and join the duplicate window, so a re-send of the same message
 * is still suppressed.
 */
export function* dropCancelledPrompt(
    runtime: DurableSessionRuntime,
    ids: string[],
    reason: string,
): Generator<any, void, any> {
    for (const id of ids) runtime.state.cancelledMessageIds.delete(id);
    touchRecentClientMessageIds(runtime.state, ids);
    yield* recordCancelledMessageIds(runtime, ids, reason);
}

/**
 * 1.0.81: queued messages that delivered converted steers replaced (from a
 * turn result or a give-up write). They join the cancel set before anything
 * is dequeued, so they never run as their own turn.
 */
export function* dropConvertedMessages(runtime: DurableSessionRuntime, raw: unknown): Generator<any, void, any> {
    const ids = validClientMessageIds(raw);
    if (ids.length === 0) return;
    addCancelledMessageIds(runtime.state, ids);
    yield* recordCancelledMessageIds(runtime, ids, "converted_to_steer");
}

// ─── Pending child-digest accumulation ──────────────────────

export function bufferChildUpdate(
    runtime: DurableSessionRuntime,
    update: import("./agents.js").ChildUpdate,
    observedAtMs: number,
): void {
    if (!runtime.state.pendingChildDigest) {
        runtime.state.pendingChildDigest = {
            startedAtMs: observedAtMs,
            updates: [],
        };
    }

    const nextEntry = {
        sessionId: update.sessionId,
        updateType: update.updateType,
        ...(update.state ? { state: update.state } : {}),
        ...(update.next ? { next: update.next } : {}),
        ...(update.summary ? { summary: update.summary } : {}),
        ...(update.content ? { content: update.content.slice(0, 2000) } : {}),
        ...(update.cycleOrigin ? { cycleOrigin: update.cycleOrigin } : {}),
        ...(update.cycleStatus ? { cycleStatus: update.cycleStatus } : {}),
        ...(update.verdict ? { verdict: update.verdict } : {}),
        observedAtMs,
    };
    const existingIndex = runtime.state.pendingChildDigest.updates.findIndex((entry) => entry.sessionId === update.sessionId);
    if (existingIndex >= 0) {
        // One entry per child, latest wins — EXCEPT that a lifecycle update
        // (completed / failed / cancelled) is never overwritten by a later
        // wait or progress note. With the batch window scaled up to five
        // minutes (childUpdateBatchMs) a child can finish and then start
        // waiting inside one window; the parent must still see the finish.
        const existing = runtime.state.pendingChildDigest.updates[existingIndex];
        if (childUpdateRank(nextEntry.updateType) >= childUpdateRank(existing.updateType)) {
            runtime.state.pendingChildDigest.updates[existingIndex] = nextEntry;
        }
    } else {
        runtime.state.pendingChildDigest.updates.push(nextEntry);
    }
}

/**
 * 1.0.82 (issue 192, defect E review): give back a digest that a prompt took
 * and that was never queued (the FIFO was full, or the prompt was cancelled
 * in the same pass), merged with the pending one. Per child, the newer entry
 * wins unless the older one is a lifecycle update and the newer one is not,
 * as in bufferChildUpdate. `chronology` orders entries by when they arrived
 * (higher is newer); entries it ranks equal count the pending one as newer.
 * The merged updates are kept in that order.
 */
export function restorePendingChildDigest(
    runtime: DurableSessionRuntime,
    digest: PendingChildDigest,
    chronology: (entry: PendingChildDigest["updates"][number]) => number = () => 0,
): void {
    const current = runtime.state.pendingChildDigest;
    runtime.state.pendingChildDigest = current ? joinChildDigests(digest, current, chronology) : digest;
}

/** Two digests as one (restorePendingChildDigest's rule). Entries that `chronology` ranks equal count `current`'s as newer. */
export function joinChildDigests(
    digest: PendingChildDigest,
    current: PendingChildDigest,
    chronology: (entry: PendingChildDigest["updates"][number]) => number,
): PendingChildDigest {
    const byChild = new Map<string, PendingChildDigest["updates"][number]>();
    for (const entry of [...digest.updates, ...current.updates]) {
        const held = byChild.get(entry.sessionId);
        if (!held) {
            byChild.set(entry.sessionId, entry);
            continue;
        }
        const [older, newer] = chronology(entry) >= chronology(held) ? [held, entry] : [entry, held];
        byChild.set(entry.sessionId, childUpdateRank(newer.updateType) >= childUpdateRank(older.updateType) ? newer : older);
    }
    return {
        startedAtMs: Math.min(digest.startedAtMs, current.startedAtMs),
        ...(digest.ready || current.ready ? { ready: true } : {}),
        updates: [...byChild.values()].sort((a, b) => chronology(a) - chronology(b)),
    };
}

export function childUpdateRank(updateType: string): number {
    switch (updateType) {
        case "failed":
        case "cancelled":
        case "deleted":
        case "completed":
            return 2;
        default:
            return 1;
    }
}

/** True when the buffered digest carries a child failure or cancellation — the parent should hear those at once. */
export function pendingChildDigestHasError(runtime: DurableSessionRuntime): boolean {
    const digest = runtime.state.pendingChildDigest;
    if (!digest) return false;
    return digest.updates.some((entry) => entry.updateType === "failed" || entry.updateType === "cancelled" || entry.updateType === "deleted");
}

export function clearPendingChildDigest(runtime: DurableSessionRuntime): void {
    runtime.state.pendingChildDigest = null;
}

/** How much of a result a buffered update's text shows. */
const RESULT_PREVIEW_CHARS = 600;

export function buildPendingChildDigestSystemPrompt(
    runtime: DurableSessionRuntime,
    digest: PendingChildDigest | null = runtime.state.pendingChildDigest,
    maxResultChars = RESULT_PREVIEW_CHARS,
): string | undefined {
    if (!digest || digest.updates.length === 0) return undefined;

    const lines = digest.updates.map((update) => {
        const agent = runtime.state.subAgents.find((entry) => entry.sessionId === update.sessionId);
        const label = agent?.orchId ?? update.sessionId;
        const task = agent?.task ? `Task: "${agent.task.slice(0, 120)}"\n` : "";
        const status = update.state ?? agent?.status ?? update.updateType;
        const resultText = update.content ?? (update.state ? "" : agent?.result);
        const result = resultText?.slice(0, maxResultChars) || "(no response)";
        return `  - Agent ${label}\n` +
            `    ${task}` +
            `    Update: ${update.updateType}\n` +
            `    Status: ${status}\n` +
            (update.next ? `    Next wake: ${update.next}\n` : "") +
            (update.summary ? `    Cycle summary: ${update.summary}\n` : "") +
            `    Result: ${result}`;
    });

    return `Buffered child updates arrived during the last 30 seconds:\n${lines.join("\n")}\nReview the updates and continue your task.`;
}

export function flushPendingChildDigestIntoPrompt(
    runtime: DurableSessionRuntime,
    rawPrompt: string | undefined,
): string | undefined {
    const childDigestPrompt = buildPendingChildDigestSystemPrompt(runtime);
    if (!childDigestPrompt) return rawPrompt;
    clearPendingChildDigest(runtime);
    return appendSystemContext(rawPrompt, childDigestPrompt);
}

/** The buffered child updates go into the text of the turn about to start, which keeps them as data too (issue 584). */
export function takeChildDigestForTurn(runtime: DurableSessionRuntime, prompt: string): string {
    runtime.turnChildDigest = runtime.state.pendingChildDigest;
    return flushPendingChildDigestIntoPrompt(runtime, prompt) ?? prompt;
}

/**
 * Issue 584: every turn that starts takes the updates that earlier turns gave back, whatever started it, also when they were
 * given back after its prompt was queued. They are apart from the buffered updates, so a new update of another child does not
 * keep them from this turn. `carried` is what `text`, the turn's own, holds already: an entry that it holds as new or newer for
 * the same child is not told again, unless it is the same answer and `text` shows only its preview. `note` is the text of the
 * rest, and `digest` both as one, for the turn to give back. The note holds each result in full, as the data does: the text of
 * an agent wait, which can be what was given back, is not a preview.
 */
// TLA+: docs/formal/workflow/continued-session/WfTurnVisit.tla TakeOwed, TakeQueued
// TLA+: docs/formal/session-orchestration/DigestWindow.tla Dispatch, OtherTurn
// TLA+: docs/formal/session-orchestration/ChildDelivery.tla NextTurn
export function takeReturnedChildDigest(runtime: DurableSessionRuntime, carried: PendingChildDigest | null, text: string): { note?: string; digest: PendingChildDigest | null } {
    const returned = runtime.state.returnedChildDigest;
    if (!returned) return { digest: carried };
    runtime.state.returnedChildDigest = null;
    const digest = carried ? joinReturnedDigest(returned, carried) : returned;
    const untold = digest.updates.filter((entry) => returned.updates.some((held) => held === entry
        || (held.sessionId === entry.sessionId && held.content && held.content === entry.content && !text.includes(entry.content.trim()))));
    return { note: buildPendingChildDigestSystemPrompt(runtime, { ...returned, updates: untold }, Infinity), digest };
}

/** Issue 584: a turn that was not run gives back the updates that its text held. */
export function returnChildDigest(runtime: DurableSessionRuntime, digest: PendingChildDigest): void {
    const { returnedChildDigest } = runtime.state;
    runtime.state.returnedChildDigest = returnedChildDigest ? joinReturnedDigest(returnedChildDigest, digest) : digest;
}

/**
 * Issue 584: given-back updates and newer ones as one digest. One answer can come twice: a poll finds it, then the child's own
 * message brings it, cut when a summary took part of its room. The newer entry then keeps the whole answer. A start that is
 * longer than a preview tells the same answer from a new one.
 */
function joinReturnedDigest(returned: PendingChildDigest, newer: PendingChildDigest): PendingChildDigest {
    const updates = newer.updates.map((entry) => {
        const start = entry.content?.trim() ?? "";
        const whole = start.length <= RESULT_PREVIEW_CHARS ? undefined
            : returned.updates.find((held) => held.sessionId === entry.sessionId && held.content?.trim().startsWith(start));
        return whole && whole.content !== entry.content ? { ...entry, content: whole.content } : entry;
    });
    return joinChildDigests(returned, { ...newer, updates }, observedChronology);
}

/**
 * 1.0.83 (formal finding so4b F1a): when a child update was observed
 * (bufferChildUpdate sets observedAtMs on every entry; childDigestOf
 * does not check it). An entry without a time counts as older than every
 * timed one. On an equal time the pending entry counts as newer
 * (restorePendingChildDigest's >=), as before.
 */
export function observedChronology(entry: PendingChildDigest["updates"][number]): number {
    return typeof entry?.observedAtMs === "number" && Number.isFinite(entry.observedAtMs) ? entry.observedAtMs : 0;
}

// ─── Followup queueing ──────────────────────────────────────

export function queueFollowup(runtime: DurableSessionRuntime, nextPrompt: string): void {
    let text = nextPrompt;
    const trimmed = text.trim();
    if (trimmed.startsWith("[SYSTEM:") && trimmed.endsWith("]")) {
        text = trimmed.slice("[SYSTEM:".length, -1).trim();
    }
    runtime.state.pendingPrompt = mergePrompt(runtime.state.pendingPrompt, text);
}

// ─── Continue-as-new construction ───────────────────────────

export function buildContinueInput(
    runtime: DurableSessionRuntime,
    overrides: Partial<OrchestrationInput> = {},
): OrchestrationInput {
    const { state, options, input } = runtime;
    const {
        prompt: overridePrompt,
        requiredTool: overrideRequiredTool,
        systemPrompt: overrideSystemPrompt,
        cycleOrigin: overrideCycleOrigin,
        bootstrapPrompt: overrideBootstrapPrompt,
        rehydrationMessage: overrideRehydrationMessage,
        ...restOverrides
    } = overrides;

    const carriedPrompt = overridePrompt ?? state.pendingPrompt;
    const carriedRequiredTool = overrideRequiredTool ?? state.pendingRequiredTool;
    const carriedSystemPrompt = overrideSystemPrompt ?? state.pendingSystemPrompt;
    const carriedCycleOrigin = overrideCycleOrigin ?? state.pendingCycleOrigin;
    const carriedRehydrationMessage = overrideRehydrationMessage ?? state.pendingRehydrationMessage;
    const promptForInput = carriedPrompt
        ?? (carriedSystemPrompt ? INTERNAL_SYSTEM_TURN_PROMPT : undefined);
    const bootstrapForInput = overrideBootstrapPrompt
        ?? (carriedPrompt ? state.bootstrapPrompt : carriedSystemPrompt ? true : undefined);

    return {
        sessionId: input.sessionId,
        config: state.config,
        iteration: state.iteration,
        affinityKey: state.affinityKey,
        preserveAffinityOnHydrate: state.preserveAffinityOnHydrate,
        needsHydration: state.needsHydration,
        snapshotVersion: state.snapshotVersion,
        blobEnabled: state.blobEnabled,
        idleTimeout: options.idleTimeout,
        inputGracePeriod: options.inputGracePeriod,
        ...(carriedRehydrationMessage ? { rehydrationMessage: carriedRehydrationMessage } : {}),
        nextSummarizeAt: state.nextSummarizeAt,
        taskContext: state.taskContext,
        baseSystemMessage: options.baseSystemMessage,
        ...(state.blockedError ? { blockedError: { ...state.blockedError } } : {}),
        ...(state.cronSchedule ? { cronSchedule: state.cronSchedule } : {}),
        ...(state.cronAtSchedule ? { cronAtSchedule: state.cronAtSchedule } : {}),
        ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
        ...(state.recentClientMessageIds?.length ? { recentClientMessageIds: [...state.recentClientMessageIds] } : {}),
        ...(state.cancelledMessageIds.size > 0 ? { cancelledMessageIds: [...state.cancelledMessageIds] } : {}),
        ...(carriedSystemPrompt ? { systemPrompt: carriedSystemPrompt } : {}),
        ...(state.runtimeModelNotice ? { runtimeModelNotice: state.runtimeModelNotice } : {}),
        ...(promptForInput ? { prompt: promptForInput } : {}),
        // Attachment refs ride the carried prompt — without this, any prompt
        // consumed into pendingPrompt across continue-as-new silently became
        // text-only (the string-only carry predates image attachments).
        ...(promptForInput && state.pendingAttachments?.length
            ? { attachments: [...state.pendingAttachments] }
            : {}),
        ...(promptForInput && state.pendingClientMessageIds?.length
            ? { clientMessageIds: [...state.pendingClientMessageIds] }
            : {}),
        ...(promptForInput && state.pendingSender ? { sender: state.pendingSender } : {}),
        ...(carriedRequiredTool ? { requiredTool: carriedRequiredTool } : {}),
        ...(carriedCycleOrigin ? { cycleOrigin: carriedCycleOrigin } : {}),
        ...(promptForInput && bootstrapForInput !== undefined ? { bootstrapPrompt: bootstrapForInput } : {}),
        subAgents: state.subAgents,
        ...(state.reportedFirstCompletionToParent ? { reportedFirstCompletionToParent: true } : {}),
        ...(state.pendingToolActions.length > 0 ? { pendingToolActions: state.pendingToolActions } : {}),
        // Session regeneration (1.0.67): epoch + in-flight pipeline state ride
        // EVERY continue-as-new (forced CANs included) or they silently drop.
        transcriptEpoch: state.transcriptEpoch,
        ...(state.epochStartPending ? { epochStartPending: true } : {}),
        ...(state.epochBootstrap ? { epochBootstrap: state.epochBootstrap } : {}),
        ...(state.regen ? { regen: state.regen } : {}),
        ...(state.pendingEpochCommit ? { pendingEpochCommit: state.pendingEpochCommit } : {}),
        ...(state.epochStartIteration ? { epochStartIteration: state.epochStartIteration } : {}),
        ...(state.lastRegenAtMs ? { lastRegenAtMs: state.lastRegenAtMs } : {}),
        parentSessionId: options.parentSessionId,
        nestingLevel: options.nestingLevel,
        ...(options.isSystem ? { isSystem: true } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        // Session workspaces: a turn held by the workspace check keeps its
        // retry count, so the retry still gets the partial-changes note.
        retryCount: state.workspaceStatus?.state === "unavailable" ? state.retryCount : 0,
        ...(state.pendingInputQuestion ? { pendingInputQuestion: state.pendingInputQuestion } : {}),
        ...(state.waitingForAgentIds ? { waitingForAgentIds: state.waitingForAgentIds } : {}),
        ...(state.interruptedWaitTimer ? { interruptedWaitTimer: state.interruptedWaitTimer } : {}),
        // A queued-while-blocked prompt must survive the epoch boundary too,
        // or continue-as-new becomes one more way to destroy it.
        ...(state.budgetStash && state.budgetStash.length > 0 ? { budgetStash: state.budgetStash } : {}),
        ...(state.carriedSteers.length > 0 ? { carriedSteers: [...state.carriedSteers] } : {}),
        // Session workspaces (1.0.80): each field only when set, so a session
        // without a workspace continues-as-new with the same input as before.
        ...(state.workspaceRevision > 0 ? { workspaceRevision: state.workspaceRevision } : {}),
        ...(state.workspaceStatus ? { workspaceStatus: { ...state.workspaceStatus } } : {}),
        ...(state.workspaceNotice ? { workspaceNotice: state.workspaceNotice } : {}),
        ...(state.workspaceHeldNote ? { workspaceHeldNote: state.workspaceHeldNote } : {}),
        ...(state.workspaceReleasePending ? { workspaceReleasePending: true } : {}),
        ...(state.workspaceRetry ? { workspaceRetry: { step: state.workspaceRetry.step, failures: { ...state.workspaceRetry.failures } } } : {}),
        ...(state.workspaceRetryScheduleMs?.length ? { workspaceRetryScheduleMs: [...state.workspaceRetryScheduleMs] } : {}),
        ...(state.interruptedCronTimer ? { interruptedCronTimer: state.interruptedCronTimer } : {}),
        ...(state.pendingChildDigest ? { pendingChildDigest: state.pendingChildDigest } : {}),
        ...(state.returnedChildDigest ? { returnedChildDigest: state.returnedChildDigest } : {}),
        ...(state.promptChildDigest ? { promptChildDigest: state.promptChildDigest } : {}),
        ...(Object.keys(state.queuedChildDigests).length > 0 ? { queuedChildDigests: { ...state.queuedChildDigests } } : {}),
        ...(state.deferredChildProbes?.length
            ? { deferredChildProbes: state.deferredChildProbes.map((entry) => ({ ...entry })) } : {}),
        ...(state.pendingShutdown ? { pendingShutdown: state.pendingShutdown } : {}),
        // Multi-writer attribution posture (security model): carried so a
        // shared session stays attributed across continue-as-new. Omitted
        // entirely for single-writer sessions, keeping the CAN input
        // byte-identical to pre-sender builds.
        ...(state.observedSenderKeys?.length ? { observedSenderKeys: [...state.observedSenderKeys] } : {}),
        ...(state.multiWriter ? { multiWriter: true } : {}),
        ...(state.sharedPreambleSent ? { sharedPreambleSent: true } : {}),
        ...(state.ownerDisplay ? { ownerDisplay: state.ownerDisplay } : {}),
        // Durable signals (1.0.89): omitted when unused so non-signal CAN inputs stay byte-identical.
        ...(state.pendingSignalWait ? { pendingSignalWait: { ...state.pendingSignalWait, names: [...state.pendingSignalWait.names] } } : {}),
        ...(state.signalWaitInterrupted ? { signalWaitInterrupted: true } : {}),
        ...(state.recentSignalIds.length > 0 ? { recentSignalIds: [...state.recentSignalIds] } : {}),
        ...(state.lastSignalRaceOutcome ? { lastSignalRaceOutcome: { ...state.lastSignalRaceOutcome, losers: { ...state.lastSignalRaceOutcome.losers } } } : {}),
        ...restOverrides,
    };
}

export function buildContinueInputWithPrompt(
    runtime: DurableSessionRuntime,
    nextPrompt?: string,
    overrides: Partial<OrchestrationInput> = {},
): OrchestrationInput {
    const extracted = extractPromptSystemContext(nextPrompt);
    const mergedPrompt = mergePrompt(runtime.state.pendingPrompt, extracted.prompt);
    const mergedSystemPrompt = mergePrompt(runtime.state.pendingSystemPrompt, extracted.systemPrompt);
    return buildContinueInput(runtime, {
        ...(mergedPrompt ? { prompt: mergedPrompt } : {}),
        ...(mergedSystemPrompt ? { systemPrompt: mergedSystemPrompt } : {}),
        ...overrides,
    });
}

/**
 * Capture the active timer state into a continueAsNew input and yield the version-bumped CAN.
 *
 * 1.0.83: every continue-as-new of this version comes here (the
 * orchestration-intake-1-0-83 unit test checks each call site and that
 * nothing else calls the context's continue-as-new). So here, before any
 * yield, it refuses an older target (the floor) and carries the intake
 * state: present only when not empty, so a session with no intake continues
 * as new with exactly the input 1.0.82 builds. The owed retry rides every
 * continue-as-new apart from the pending prompt and its fields, which stay
 * the follow-ups' (ordinary retry ownership; review Q-W2-7): the one a failed
 * turn's retry gives in its input (turn.ts ownedRetryOverrides), else the
 * session's; two at once is a broken invariant. The retry marker rides with
 * it while set (review D-W2-1), and never without it; and an unanswered
 * arrival's flag rides while set (review O-W2-5).
 */
export function* versionedContinueAsNew(
    runtime: DurableSessionRuntime,
    canInput: OrchestrationInput,
): Generator<any, void, any> {
    const { state } = runtime;
    assertIntakeContinueAsNewTarget(runtime.versions.currentVersion, runtime.versions.latestVersion);
    const carriedIntake = carryIntakeState(state.intake);
    if (carriedIntake !== undefined) (canInput as IntakeCarryingInput).intake = carriedIntake;
    else delete (canInput as IntakeCarryingInput).intake;
    const givenOwnedRetry = (canInput as IntakeCarryingInput).ownedRetry;
    if (givenOwnedRetry !== undefined && state.ownedRetry !== null) {
        throw new IntakeInvariantError(null, "a failed turn's retry continues as new while another turn's retry is still owed");
    }
    // Checked whole, and a copy that shares nothing with the state.
    const ownedRetry = restoreOwnedRetry(givenOwnedRetry !== undefined ? givenOwnedRetry : state.ownedRetry ?? undefined);
    if (ownedRetry !== null) (canInput as IntakeCarryingInput).ownedRetry = ownedRetry;
    else delete (canInput as IntakeCarryingInput).ownedRetry;
    if (state.intakeRetryInvocationId !== null) {
        if (ownedRetry === null) {
            throw new IntakeInvariantError(null, `invocation ${state.intakeRetryInvocationId} awaits its turn's retry, but no retry is owed`);
        }
        (canInput as IntakeCarryingInput).intakeRetryInvocationId = state.intakeRetryInvocationId;
    } else {
        delete (canInput as IntakeCarryingInput).intakeRetryInvocationId;
    }
    if (state.intakeArrivalPending) (canInput as IntakeCarryingInput).intakeArrivalPending = true;
    else delete (canInput as IntakeCarryingInput).intakeArrivalPending;
    // PR 270 (in place): an owed report of a Workflow agent session's failed turn rides every continue-as-new while owed.
    if (state.workflowTurnFailure) {
        (canInput as { workflowTurnFailure?: unknown }).workflowTurnFailure = {
            clientMessageIds: [...state.workflowTurnFailure.clientMessageIds], cause: state.workflowTurnFailure.cause,
        };
    } else {
        delete (canInput as { workflowTurnFailure?: unknown }).workflowTurnFailure;
    }
    if (state.workflowPromptLoss) (canInput as { workflowPromptLoss?: unknown }).workflowPromptLoss = { ...state.workflowPromptLoss };
    else delete (canInput as { workflowPromptLoss?: unknown }).workflowPromptLoss;
    if (state.activeTimer && state.activeTimer.type !== "signal-timeout") {
        const now: number = yield runtime.ctx.utcNow();
        const remainingMs = Math.max(0, state.activeTimer.deadlineMs - now);
        (canInput as any).activeTimerState = {
            remainingMs,
            reason: state.activeTimer.reason,
            type: state.activeTimer.type,
            originalDurationMs: state.activeTimer.originalDurationMs,
            ...(state.activeTimer.shouldRehydrate ? { shouldRehydrate: true } : {}),
            ...(state.activeTimer.waitPlan ? { waitPlan: state.activeTimer.waitPlan } : {}),
            ...(state.activeTimer.content ? { content: state.activeTimer.content } : {}),
            ...(state.activeTimer.question ? { question: state.activeTimer.question } : {}),
            ...(state.activeTimer.choices ? { choices: state.activeTimer.choices } : {}),
            ...(state.activeTimer.allowFreeform !== undefined ? { allowFreeform: state.activeTimer.allowFreeform } : {}),
            ...(state.activeTimer.agentIds ? { agentIds: state.activeTimer.agentIds } : {}),
            // 1.0.80: before this, a budget timer lost its flag at every
            // continue-as-new, so a message after the boundary re-armed it.
            ...(timerGate(state.activeTimer) ? { gate: timerGate(state.activeTimer) } : {}),
        };
    }
    // Lifecycle protocol: no checkpoint before a warm CAN — every turn
    // already committed its snapshot inside the runTurn activity, so a CAN
    // carries no undurable state.
    canInput.sourceOrchestrationVersion = runtime.versions.currentVersion;
    yield runtime.ctx.continueAsNewVersioned(canInput, runtime.versions.latestVersion);
}

export function continueInput(
    runtime: DurableSessionRuntime,
    overrides: Partial<OrchestrationInput> = {},
): OrchestrationInput {
    return buildContinueInput(runtime, overrides);
}

export function continueInputWithPrompt(
    runtime: DurableSessionRuntime,
    nextPrompt?: string,
    overrides: Partial<OrchestrationInput> = {},
): OrchestrationInput {
    return buildContinueInputWithPrompt(runtime, nextPrompt, overrides);
}

// ─── Command handling ───────────────────────────────────────

export function* handleCommand(
    runtime: DurableSessionRuntime,
    cmdMsg: CommandMessage,
): Generator<any, void, any> {
    runtime.ctx.traceInfo(`[orch-cmd] ${cmdMsg.cmd} id=${cmdMsg.id}`);
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.command_received",
        data: { cmd: cmdMsg.cmd, id: cmdMsg.id },
    }]);

    switch (cmdMsg.cmd) {
        case "set_model": {
            const newModel = String(cmdMsg.args?.model || "").trim();
            if (!newModel) {
                const resp: CommandResponse = {
                    id: cmdMsg.id,
                    cmd: cmdMsg.cmd,
                    error: "set_model requires a non-empty model",
                };
                yield* writeCommandResponse(runtime, resp);
                publishStatus(runtime, "idle");
                return;
            }
            const oldModel = runtime.state.config.model || "(default)";
            const hasEffort = cmdMsg.args?.reasoningEffort !== undefined;
            const oldEffort = runtime.state.config.reasoningEffort ?? null;
            const newEffort = hasEffort
                ? (cmdMsg.args?.reasoningEffort ? String(cmdMsg.args.reasoningEffort) : null)
                : oldEffort;
            // Context-window tier is applied like reasoning effort: omitted from
            // the args → preserve the session's current tier; present → apply it
            // (the next turn rebinds the model, requiresModelRebind() sees the
            // change). Durable via the checkpointed orchestration config.
            const hasContextTier = cmdMsg.args?.contextTier !== undefined;
            const oldContextTier = runtime.state.config.contextTier ?? null;
            const newContextTier = hasContextTier
                ? (cmdMsg.args?.contextTier ? String(cmdMsg.args.contextTier) : null)
                : oldContextTier;
            runtime.state.config = {
                ...runtime.state.config,
                model: newModel,
                ...(hasEffort ? { reasoningEffort: newEffort as typeof runtime.state.config.reasoningEffort } : {}),
                ...(hasContextTier ? { contextTier: newContextTier as typeof runtime.state.config.contextTier } : {}),
            };
            const newModelLabel = newEffort ? `${newModel}:${newEffort}` : newModel;
            runtime.state.runtimeModelNotice = `Runtime model for this turn is ${newModelLabel}. If asked what model you are using, answer this value.`;
            yield* captureModelSwitchInterruptedTimer(runtime, newModelLabel);
            yield runtime.manager.updateSessionModel(
                runtime.input.sessionId,
                newModel,
                newEffort,
                newContextTier,
                String(cmdMsg.args?.source ?? "user"),
            );
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.model_changed",
                data: { oldModel, newModel, oldReasoningEffort: oldEffort, newReasoningEffort: newEffort, oldContextTier, newContextTier, source: cmdMsg.args?.source ?? "user" },
            }]);
            const resp: CommandResponse = {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: { ok: true, oldModel, newModel, oldReasoningEffort: oldEffort, newReasoningEffort: newEffort, oldContextTier, newContextTier, appliesOn: "next_turn" },
            };
            yield* writeCommandResponse(runtime, resp);
            publishStatus(runtime, "idle");
            // Issue 584: a refused turn that is owed starts on the new model; it needs no prompt to go on.
            yield* versionedContinueAsNew(runtime, runtime.state.ownedRetry?.refused
                ? continueInput(runtime)
                : continueInputWithPrompt(runtime, `Continue on ${newModelLabel}.`, {
                    bootstrapPrompt: true,
                }));
            return;
        }
        case "regenerate": {
            const state = runtime.state;
            const nowMs: number = yield runtime.ctx.utcNow();
            const source = String(cmdMsg.args?.source ?? "operator");
            // Operator force: an explicit operator action (button/API/MCP, gated
            // session:manage) may bypass the SOFT rate limits (min-age; cooldown
            // is already operator-exempt below). It never bypasses the hard
            // gates: a regen already in flight, or a system session.
            const force = cmdMsg.args?.force === true && source === "operator";
            const refuse = function* (reason: string): Generator<any, void, any> {
                yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                    eventType: "session.regenerate_refused",
                    data: { attemptId: cmdMsg.id, reason, source, requestedBy: cmdMsg.requestedBy ?? null },
                }]);
                yield* writeCommandResponse(runtime, { id: cmdMsg.id, cmd: cmdMsg.cmd, error: reason });
                publishStatus(runtime, "idle");
            };

            if (state.regen) { yield* refuse("already_pending"); return; }
            if (runtime.options.isSystem) { yield* refuse("is_system"); return; }
            // A session tearing down must not start a 5-minute distill pipeline
            // the shutdown would then abandon (leaking the distiller and, on a
            // held grounding prompt, spinning continue-as-news). Force cannot
            // bypass this — it is a hard gate, not a rate limit.
            if (state.pendingShutdown) { yield* refuse("shutting_down"); return; }
            // The previous flip's rebirth is not yet proven (grounding turn
            // pending). Starting another regen now would replace the unconsumed
            // pendingEpochCommit and merge the two grounding bootstraps
            // (adversarial-review finding). Also a hard gate — force cannot skip it.
            if (state.epochStartPending) { yield* refuse("epoch_unsettled"); return; }
            if (!force && state.iteration - state.epochStartIteration < 5) { yield* refuse("too_young"); return; }
            // Cooldown applies to every agent-driven trigger — self (tool) AND
            // parent — so a supervising parent (which a child can prompt-inject)
            // cannot destroy a child's transcript every few turns. Operator and
            // policy triggers bypass the cooldown but still respect min-age.
            const REGEN_COOLDOWN_MS = 6 * 60 * 60 * 1000;
            if ((source === "tool" || source === "parent")
                && state.lastRegenAtMs > 0 && nowMs - state.lastRegenAtMs < REGEN_COOLDOWN_MS) {
                yield* refuse("cooldown");
                return;
            }
            if (source === "tool") {
                // Owner-sender gate: a non-owner-attributed turn must not
                // trigger a self-regen. Positive assertion — refuse whenever an
                // explicitly non-owner sender is present (a collaborator human,
                // OR a child/system-instigated turn whose injection tried to
                // make the agent self-regen). A senderless self-driven turn
                // (the common single-writer case) has no non-owner principal
                // and is allowed. Not gated on the derived multiWriter flag,
                // which never flips for agent/system senders.
                const sender = normalizeMessageSender(cmdMsg.sender);
                if (sender && sender.relation !== "owner") { yield* refuse("not_owner"); return; }
            } else if (source === "parent") {
                if (!cmdMsg.requestedBy || cmdMsg.requestedBy !== runtime.options.parentSessionId) {
                    yield* refuse("not_parent");
                    return;
                }
            }

            const handoffRaw = typeof cmdMsg.args?.handoff === "string" ? cmdMsg.args.handoff : undefined;
            const instructionsRaw = typeof cmdMsg.args?.instructions === "string" ? cmdMsg.args.instructions : undefined;
            state.regen = {
                attemptId: cmdMsg.id,
                stage: "requested",
                requestedAtMs: nowMs,
                trigger: source === "tool" ? "tool" : source === "parent" ? "parent" : source === "policy" ? "policy" : "operator",
                ...(cmdMsg.requestedBy ? { requestedBy: cmdMsg.requestedBy } : {}),
                ...(handoffRaw ? { handoff: handoffRaw.slice(0, 4_000) } : {}),
                ...(instructionsRaw ? { instructions: instructionsRaw.slice(0, 4_000) } : {}),
                // LLM (service-session) distillation is the default; callers may
                // pick the fast deterministic package per regen.
                distillMode: cmdMsg.args?.distill_mode === "deterministic" ? "deterministic" : "llm",
                ...(typeof cmdMsg.args?.distillerReasoningEffort === "string" && cmdMsg.args.distillerReasoningEffort
                    ? { distillerReasoningEffort: String(cmdMsg.args.distillerReasoningEffort) }
                    : {}),
                ...(typeof cmdMsg.args?.distillerContextTier === "string" && cmdMsg.args.distillerContextTier
                    ? { distillerContextTier: String(cmdMsg.args.distillerContextTier) }
                    : {}),
                ...(typeof cmdMsg.args?.distillerModel === "string" && cmdMsg.args.distillerModel
                    ? { distillerModel: String(cmdMsg.args.distillerModel) }
                    : {}),
                ...(typeof cmdMsg.args?.model === "string" && cmdMsg.args.model
                    ? { model: String(cmdMsg.args.model) }
                    : {}),
            };
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.regenerate_requested",
                data: { attemptId: cmdMsg.id, trigger: state.regen.trigger, requestedBy: cmdMsg.requestedBy ?? null, hasHandoff: Boolean(handoffRaw) },
            }]);
            yield* writeCommandResponse(runtime, {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: { ok: true, accepted: true, attemptId: cmdMsg.id, fromEpoch: state.transcriptEpoch, appliesOn: "pipeline" },
            });
            publishStatus(runtime, "running", { regenStage: "requested" });
            return;
        }
        case "cancel_regen": {
            const state = runtime.state;
            if (!state.regen) {
                yield* writeCommandResponse(runtime, { id: cmdMsg.id, cmd: cmdMsg.cmd, error: "no_regen_pending" });
                publishStatus(runtime, "idle");
                return;
            }
            const cancelled = state.regen.attemptId;
            yield* cancelInFlightDistiller(runtime);
            state.regen = null;
            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.regenerate_failed",
                data: { attemptId: cancelled, stage: "cancelled", error: "cancelled by request" },
            }]);
            yield* writeCommandResponse(runtime, { id: cmdMsg.id, cmd: cmdMsg.cmd, result: { ok: true, cancelledAttemptId: cancelled } });
            publishStatus(runtime, "idle");
            return;
        }
        case "set_workspace": {
            yield* handleSetWorkspaceCommand(runtime, cmdMsg);
            return;
        }
        case "retry_workspace": {
            // Session workspaces: "retry now". Interrupts a workspace wait the
            // way a message would; the retry turn runs the held prompts, or
            // is held again with no model call.
            const waiting = runtime.state.activeTimer?.type === "workspace_retry";
            if (waiting) endWorkspaceWait(runtime);
            yield* writeCommandResponse(runtime, {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: { ok: true, retried: waiting },
            });
            return;
        }
        case "list_models": {
            publishStatus(runtime, "idle", { cmdProcessing: cmdMsg.id });
            let models: unknown;
            try {
                const raw: any = yield runtime.manager.listModels();
                models = typeof raw === "string" ? JSON.parse(raw) : raw;
            } catch (err: any) {
                const resp: CommandResponse = {
                    id: cmdMsg.id,
                    cmd: cmdMsg.cmd,
                    error: err.message || String(err),
                };
                yield* writeCommandResponse(runtime, resp);
                publishStatus(runtime, "idle");
                return;
            }
            const resp: CommandResponse = {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: { models, currentModel: runtime.state.config.model },
            };
            yield* writeCommandResponse(runtime, resp);
            publishStatus(runtime, "idle");
            return;
        }
        case "get_info": {
            const resp: CommandResponse = {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: {
                    model: runtime.state.config.model || "(default)",
                    iteration: runtime.state.iteration,
                    sessionId: runtime.input.sessionId,
                    affinityKey: runtime.state.affinityKey,
                    affinityKeyShort: runtime.state.affinityKey?.slice(0, 8),
                    preserveAffinityOnHydrate: runtime.state.preserveAffinityOnHydrate,
                    needsHydration: runtime.state.needsHydration,
                    blobEnabled: runtime.state.blobEnabled,
                    contextUsage: runtime.state.contextUsage,
                },
            };
            yield* writeCommandResponse(runtime, resp);
            publishStatus(runtime, "idle");
            return;
        }
        case "cancel_signal_wait": {
            const args = (cmdMsg.args ?? {}) as { waitId?: unknown; reason?: unknown; winner?: unknown };
            const expectedWaitId = typeof args.waitId === "string" && args.waitId.trim() ? args.waitId.trim() : undefined;
            const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
            const winner = args.winner === "cancel" ? "cancel" : "stop";
            const outcome = yield* cancelSignalWait(runtime, {
                winner,
                reason,
                expectedWaitId,
                publishIdle: true,
            });
            yield* writeCommandResponse(runtime, {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                result: outcome,
            });
            return;
        }
        case "done":
        case "cancel":
        case "delete": {
            runtime.ctx.traceInfo(`[orch] ${cmdMsg.cmd} command received — beginning graceful ${cmdMsg.cmd}`);
            if (runtime.state.pendingSignalWait) {
                yield* cancelSignalWait(runtime, {
                    winner: "cancel",
                    reason: `Session ${cmdMsg.cmd}`,
                    publishIdle: false,
                });
            }
            yield* beginGracefulShutdown(runtime, cmdMsg.cmd as ShutdownMode, cmdMsg);
            return;
        }
        default: {
            const resp: CommandResponse = {
                id: cmdMsg.id,
                cmd: cmdMsg.cmd,
                error: `Unknown command: ${cmdMsg.cmd}`,
            };
            yield* writeCommandResponse(runtime, resp);
            publishStatus(runtime, "idle");
            return;
        }
    }
}

/**
 * Session workspaces (1.0.80): set or clear the workspace from outside the
 * session (docs/proposals/session-workspaces.md 4.3, external flow). It
 * runs between turns, so a busy session answers after its turn ends. No
 * model turn is forced and the idle timer stays armed: the changed-cwd note
 * waits for the next turn of any kind.
 */
function* handleSetWorkspaceCommand(runtime: DurableSessionRuntime, cmdMsg: CommandMessage): Generator<any, void, any> {
    const { ctx, state } = runtime;
    const reply = function* (response: { result?: unknown; error?: string }): Generator<any, void, any> {
        yield* writeCommandResponse(runtime, { id: cmdMsg.id, cmd: cmdMsg.cmd, ...response });
        publishStatus(runtime, state.pendingInputQuestion ? "input_required"
            : state.activeTimer && state.activeTimer.type !== "idle" ? "waiting" : "idle");
    };
    const args = (cmdMsg.args ?? {}) as { expectedRevision?: unknown; workspace?: unknown; source?: unknown; extraMode?: unknown };
    const expected = Number(args.expectedRevision);
    if (!Number.isInteger(expected) || expected !== state.workspaceRevision) {
        yield* reply({
            error: `WORKSPACE_REVISION_CONFLICT: expected revision ${String(args.expectedRevision)}, current revision ${state.workspaceRevision}`,
            result: { code: "WORKSPACE_REVISION_CONFLICT", revision: state.workspaceRevision },
        });
        return;
    }
    let next: NonNullable<typeof state.config.workspace> | null = null;
    const previous = state.config.workspace ?? null;
    if (args.workspace !== null && args.workspace !== undefined) {
        const checked = validateWorkspaceText(args.workspace);
        if (!checked.ok) {
            yield* reply({ error: `${checked.code}: ${checked.message}`, result: { code: checked.code, revision: state.workspaceRevision } });
            return;
        }
        next = checked.workspace;
        // Extra folders (section 4.10): a set whose record has no `extra`
        // keeps the ones the session has, so a caller that only knows
        // { root, folder } drops none. `replace` (the record named `extra`,
        // even as {}) sets exactly what it names.
        if (args.extraMode !== "replace" && previous?.extra && Object.keys(previous.extra).length > 0) {
            const kept = validateWorkspaceText({ ...workingFolderOf(next), extra: previous.extra });
            if (!kept.ok) {
                const message = `${kept.message}; the session's extra folders are kept by a set that does not name extra; pass extra to replace them`;
                yield* reply({ error: `${kept.code}: ${message}`, result: { code: kept.code, revision: state.workspaceRevision } });
                return;
            }
            next = kept.workspace;
        }
    }
    if (sameWorkspace(previous, next)) {
        yield* reply({ result: { ok: true, changed: false, revision: state.workspaceRevision, workspace: previous } });
        return;
    }
    const revision = state.workspaceRevision + 1;
    let path: string | null = null;
    let extraPaths: Record<string, string> | null = null;
    if (next) {
        // The attach and the path check, on the worker that holds the
        // session, with the same code as the turn preamble: the working
        // folder and every extra folder.
        // A failed activity (a worker that does not know it, say, during a
        // rolling deploy) answers the command; it must not fail the session.
        let outcome: any;
        try {
            const raw: any = yield runtime.session.checkWorkspace({ workspace: next, revision, turnIndex: state.iteration, previous });
            outcome = typeof raw === "string" ? JSON.parse(raw) : raw;
        } catch (err: any) {
            outcome = { ok: false, code: "WORKSPACE_ATTACH_FAILED", message: `the workspace check did not run: ${err?.message ?? err}` };
        }
        if (!outcome?.ok) {
            const code = typeof outcome?.code === "string" ? outcome.code : "WORKSPACE_ATTACH_FAILED";
            yield* reply({
                error: `${code}: ${String(outcome?.message ?? "the workspace check failed")}`,
                result: { code, revision: state.workspaceRevision },
            });
            return;
        }
        path = typeof outcome.path === "string" ? outcome.path : null;
        if (Array.isArray(outcome.extras) && outcome.extras.length > 0) {
            extraPaths = Object.fromEntries(outcome.extras
                .filter((extra: any) => typeof extra?.name === "string" && typeof extra?.path === "string")
                .map((extra: any) => [extra.name, extra.path]));
        }
    }
    if (next) state.config.workspace = next;
    else delete state.config.workspace;
    // The proxy carries the config into every turn; rebuild it from the
    // changed config rather than rely on sharing one object.
    runtime.session = createSessionProxy(ctx, runtime.input.sessionId, state.affinityKey, state.config, LIVE_SESSION_PROXY_CONTRACT);
    state.workspaceRevision = revision;
    // A change of extra folders only (section 4.10) keeps the working
    // directory, so its note names the extra folders alone. A note not yet
    // delivered stays: this one is added to it.
    const note = [
        sameWorkingFolder(previous, next) ? undefined : workspaceChangedNote(previous, next, path),
        next ? extraFoldersChangedNote(previous, next, extraPaths) : undefined,
    ].filter(Boolean).join(" ");
    if (note) state.workspaceNotice = state.workspaceNotice ? `${state.workspaceNotice} ${note}` : note;
    state.workspaceRetry = null;
    if (!next) state.workspaceStatus = null;
    if (!next && previous) state.workspaceReleasePending = true;
    yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
        eventType: "session.workspace_changed",
        data: { workspace: next, revision, path, ...(extraPaths ? { extraPaths } : {}), source: args.source === "agent" ? "agent" : "external" },
    }]);
    // Prompts held by a workspace wait now run: in the new folder, or with
    // no workspace at all after a clear.
    if (state.activeTimer?.type === "workspace_retry") endWorkspaceWait(runtime);
    ctx.traceInfo(`[orch-cmd] workspace ${next ? "set" : "cleared"}: revision ${revision}${path ? ` path=${path}` : ""}`);
    yield* reply({ result: { ok: true, changed: true, revision, workspace: next, path } });
}

/** End an armed workspace wait: the next turn asks the gate at once. It is the refused turn that is owed (issue 584), else a wake. */
function endWorkspaceWait(runtime: DurableSessionRuntime): void {
    const { state } = runtime;
    const held = gateHoldsTurn(state);
    state.activeTimer = null;
    if (held) return;
    state.pendingPrompt = mergePrompt(state.pendingPrompt, WORKSPACE_RETRY_WAKE_PROMPT);
    state.bootstrapPrompt = true;
}

function* captureModelSwitchInterruptedTimer(runtime: DurableSessionRuntime, newModelLabel: string): Generator<any, void, any> {
    const timer: ActiveTimer | null = runtime.state.activeTimer;
    if (!timer) return;
    if (gateHoldsTurn(runtime.state)) {
        // The gate's wait only holds the refused turn, which starts now. The agent's own wait that it interrupted stays owed.
        runtime.state.activeTimer = null;
        return;
    }
    const now: number = yield runtime.ctx.utcNow();
    const notePrefix = `Model switch accepted; continuing immediately on ${newModelLabel}`;
    switch (timer.type) {
        case "wait": {
            const remainingMs = Math.max(0, timer.deadlineMs - now);
            runtime.state.interruptedWaitTimer = {
                remainingSec: Math.max(1, Math.round(remainingMs / 1000)),
                reason: timer.reason,
                shouldRehydrate: timer.shouldRehydrate ?? false,
                ...(timer.waitPlan ? { waitPlan: timer.waitPlan } : {}),
                // A gate wait is dropped after the turn, never re-armed.
                ...(timerGate(timer) ? { gate: timerGate(timer), ...(timerGate(timer) === "budget" ? { budget: true } : {}) } : {}),
            };
            runtime.ctx.traceInfo(`[orch-cmd] ${notePrefix}; will auto-resume interrupted wait (${runtime.state.interruptedWaitTimer.remainingSec}s remain)`);
            runtime.state.activeTimer = null;
            return;
        }
        case "cron": {
            const remainingMs = Math.max(0, timer.deadlineMs - now);
            runtime.state.interruptedCronTimer = {
                remainingMs,
                reason: timer.reason,
                originalDurationMs: timer.originalDurationMs,
                ...(timer.shouldRehydrate ? { shouldRehydrate: true } : {}),
            };
            runtime.ctx.traceInfo(`[orch-cmd] ${notePrefix}; will auto-resume interrupted cron (${Math.round(remainingMs / 1000)}s remain)`);
            runtime.state.activeTimer = null;
            return;
        }
        case "agent-poll":
            runtime.ctx.traceInfo(`[orch-cmd] ${notePrefix}; clearing active ${timer.type} timer`);
            runtime.state.activeTimer = null;
            // 1.0.82: the agent wait ends with its poll. Kept, it held the
            // continue or grounding prompt with nothing left to settle the
            // wait, and each execution continued as new without running it.
            // A graceful shutdown keeps its wait.
            if (!runtime.state.pendingShutdown && runtime.state.waitingForAgentIds) {
                runtime.ctx.traceInfo(`[orch-cmd] ${notePrefix}; ending the agent wait so the next turn runs`);
                runtime.state.waitingForAgentIds = null;
            }
            return;
        case "cron_at":
        case "idle":
        case "input-grace":
        case "workspace_retry":
            runtime.ctx.traceInfo(`[orch-cmd] ${notePrefix}; clearing active ${timer.type} timer`);
            runtime.state.activeTimer = null;
            return;
    }
}


// ─── Session regeneration pipeline (1.0.67, proposal §4) ────────
//
// Called from the run loop AFTER drain whenever state.regen is set: one
// stage per invocation, returning to the loop between stages so a queued
// cancel_regen / cancel / delete pre-empts a pending regen. Archive and
// distill are attempt-idempotent activities; any pre-flip failure aborts
// into the fail-safe (regen cleared, session continues in the old epoch —
// nothing has changed). The flip is the point of no return: a continue-as-
// new carrying the fresh epoch, the boundary record, and the flip-mutation
// table's dispositions (contextUsage zeroed, shared preamble re-armed,
// pending question and roster carried).
/** Overall budget for a service-session distillation before the deterministic fallback. */
const DISTILLER_SESSION_DEADLINE_MS = 5 * 60 * 1000;
/** Durable pause between distiller polls (drain sweeps for pre-empting cmds in between). */
const DISTILLER_POLL_MS = 10_000;

/**
 * Deterministic distill: the in-activity closure package (M1 path). Shared by
 * the per-regen deterministic mode and every LLM-path fallback (no model,
 * distiller failed, deadline exceeded) — the regen never blocks on
 * distillation quality.
 */
function* runDeterministicDistill(
    runtime: DurableSessionRuntime,
    regen: NonNullable<DurableSessionRuntime["state"]["regen"]>,
): Generator<any, void, any> {
    const state = runtime.state;
    const distill: any = yield runtime.manager.runRegenDistill(runtime.input.sessionId, state.transcriptEpoch, regen.attemptId, {
        ...(regen.handoff ? { handoff: regen.handoff } : {}),
        ...(regen.instructions ? { instructions: regen.instructions } : {}),
        ...(state.config.model ? { sessionModel: state.config.model } : {}),
        ...(regen.distillerModel ? { distillerModel: regen.distillerModel } : {}),
        ...((regen as any).distillerReasoningEffort ? { distillerReasoningEffort: (regen as any).distillerReasoningEffort } : {}),
        ...((regen as any).distillerContextTier ? { distillerContextTier: (regen as any).distillerContextTier } : {}),
        ...(regen.archiveArtifactId ? { archiveArtifactId: regen.archiveArtifactId } : {}),
        ...((regen as any).archiveChunkIds?.length ? { archiveChunkIds: (regen as any).archiveChunkIds } : {}),
    });
    const bootstrap = String(distill?.bootstrap ?? "");
    if (!bootstrap) throw new Error("distill produced no bootstrap");
    state.regen = {
        ...regen,
        stage: "distilled",
        packageArtifactId: String(distill?.packageArtifactId ?? ""),
        bootstrap,
    };
    (state.regen as any).distillMs = Number(distill?.distillMs) || 0;
    (state.regen as any).distillerModel = String(distill?.distillerModel ?? "");
    (state.regen as any).distillModeFinal = "deterministic";
}

export function* advanceRegenPipeline(
    runtime: DurableSessionRuntime,
): Generator<any, boolean, any> {
    const { state } = runtime;
    const regen = state.regen;
    if (!regen) return false;
    const sessionId = runtime.input.sessionId;

    try {
        if (regen.stage === "requested") {
            publishStatus(runtime, "running", { regenStage: "archiving" });
            const archive: any = yield runtime.manager.runRegenArchive(sessionId, state.transcriptEpoch, regen.attemptId);
            state.regen = {
                ...regen,
                stage: "archived",
                archiveArtifactId: String(archive?.archiveArtifactId ?? ""),
            };
            // Chunk list rides alongside the id so the distiller can page the
            // WHOLE archive; archiveArtifactId stays the first chunk for
            // consumers (and already-archived epochs) that predate chunking.
            (state.regen as any).selectionStrategy = String(archive?.selectionStrategy ?? "");
            (state.regen as any).elidedCount = Number(archive?.elidedCount) || 0;
            (state.regen as any).archiveChunkIds = Array.isArray(archive?.archiveChunkIds)
                ? archive.archiveChunkIds.map((id: unknown) => String(id))
                : [];
            (state.regen as any).archiveMs = Number(archive?.archiveMs) || 0;
            (state.regen as any).turnsArchived = Number(archive?.turnsArchived) || 0;
            (state.regen as any).compactionsArchived = Number(archive?.compactionsArchived) || 0;
            return false;
        }

        if (regen.stage === "archived") {
            publishStatus(runtime, "running", { regenStage: "distilling" });
            // Deterministic mode (per-regen choice) → the in-activity closure
            // package, exactly the M1 path. LLM mode (default) → spawn the
            // regen-distiller SERVICE SESSION under the tree root and poll it.
            if (regen.distillMode === "deterministic") {
                yield* runDeterministicDistill(runtime, regen);
                return false;
            }
            const spawn: any = yield runtime.manager.runRegenSpawnDistiller(sessionId, state.transcriptEpoch, regen.attemptId, {
                ...(regen.archiveArtifactId ? { archiveArtifactId: regen.archiveArtifactId } : {}),
                ...((regen as any).archiveChunkIds?.length ? { archiveChunkIds: (regen as any).archiveChunkIds } : {}),
                ...(regen.handoff ? { handoff: regen.handoff } : {}),
                ...(regen.instructions ? { instructions: regen.instructions } : {}),
                ...(regen.distillerModel ? { distillerModel: regen.distillerModel } : {}),
                ...((regen as any).distillerReasoningEffort ? { distillerReasoningEffort: (regen as any).distillerReasoningEffort } : {}),
                ...((regen as any).distillerContextTier ? { distillerContextTier: (regen as any).distillerContextTier } : {}),
            });
            if (!spawn?.distillerSessionId) {
                // No resolvable distiller model (or deterministic-only deployment
                // kill switch inside the activity) — the deterministic package is
                // the floor, never a blocked regen.
                runtime.ctx.traceInfo(`[orch] distiller spawn fell back (${String(spawn?.fallback ?? "unknown")}) — deterministic package`);
                yield* runDeterministicDistill(runtime, regen);
                return false;
            }
            const spawnedAt: number = yield runtime.ctx.utcNow();
            state.regen = {
                ...regen,
                stage: "distilling",
                distillerSessionId: String(spawn.distillerSessionId),
                // Record the RESOLVED model separately — leave distillerModel
                // (the requester's override) intact so a later deterministic
                // fallback still resolves the operator's choice, not "(default)".
                distillerModelResolved: String(spawn.distillerModel ?? "(default)"),
                distillStartedAtMs: spawnedAt,
            };
            return false;
        }

        if (regen.stage === "distilling") {
            publishStatus(runtime, "running", { regenStage: "distilling", distillerSessionId: regen.distillerSessionId });
            const nowMs: number = yield runtime.ctx.utcNow();
            const startedAt = regen.distillStartedAtMs ?? regen.requestedAtMs;
            const check: any = yield runtime.manager.runRegenCheckDistiller(regen.distillerSessionId!);
            if (check?.status === "completed") {
                const collect: any = yield runtime.manager.runRegenCollectDistiller(
                    sessionId, state.transcriptEpoch, regen.attemptId, regen.distillerSessionId!,
                    {
                        ...(regen.archiveArtifactId ? { archiveArtifactId: regen.archiveArtifactId } : {}),
                        ...((regen as any).archiveChunkIds?.length ? { archiveChunkIds: (regen as any).archiveChunkIds } : {}),
                        ...(regen.handoff ? { handoff: regen.handoff } : {}),
                        ...(regen.instructions ? { instructions: regen.instructions } : {}),
                        ...(regen.distillerModel ? { distillerModel: regen.distillerModel } : {}),
                        ...((regen as any).distillerReasoningEffort ? { distillerReasoningEffort: (regen as any).distillerReasoningEffort } : {}),
                        ...((regen as any).distillerContextTier ? { distillerContextTier: (regen as any).distillerContextTier } : {}),
                    },
                );
                const bootstrap = String(collect?.bootstrap ?? "");
                if (!bootstrap) throw new Error("distiller collect produced no bootstrap");
                const doneAt: number = yield runtime.ctx.utcNow();
                state.regen = {
                    ...regen,
                    stage: "distilled",
                    packageArtifactId: String(collect?.packageArtifactId ?? ""),
                    bootstrap,
                    distillerModelResolved: String(collect?.distillerModel ?? regen.distillerModelResolved ?? "(default)"),
                };
                (state.regen as any).distillMs = Math.max(0, doneAt - startedAt);
                (state.regen as any).distillModeFinal = String(collect?.distillMode ?? "llm");
                return false;
            }
            if (check?.status === "failed" || nowMs - startedAt > DISTILLER_SESSION_DEADLINE_MS) {
                runtime.ctx.traceInfo(`[orch] distiller ${regen.distillerSessionId} ${check?.status === "failed" ? `failed (${check?.reason})` : "deadline exceeded"} — cancelling + deterministic package`);
                yield runtime.manager.runRegenCancelDistiller(regen.distillerSessionId!);
                yield* runDeterministicDistill(runtime, regen);
                return false;
            }
            // Still running: pace the poll with a short durable timer, then
            // yield back to the drain (which sweeps for pre-empting cmds).
            yield runtime.ctx.scheduleTimer(DISTILLER_POLL_MS);
            return false;
        }

        // stage "distilled" → FLIP. COMMIT POINT: the distill result is in
        // history; from here replay roll-forwards through the CAN.
        const nowMs: number = yield runtime.ctx.utcNow();
        publishStatus(runtime, "running", { regenStage: "flipping" });
        const fromEpoch = state.transcriptEpoch;
        const toEpoch = fromEpoch + 1;
        const r: any = regen;
        // Clear the armed idle/affinity/cron timer (stashing wait/cron as
        // interrupted so they re-arm after the grounding turn) — exactly as
        // set_model does before its bootstrap CAN. Without this the reborn
        // execution restores the timer and drain parks on it BEFORE decide
        // dispatches the grounding bootstrap, delaying the rebirth for up to
        // the hold window.
        yield* captureModelSwitchInterruptedTimer(runtime, "regenerated context");
        // Optional model rebind: the reborn session's grounding turn runs on
        // config.model, so an operator-supplied replacement (e.g. escaping a
        // removed model) must be applied to the carried config before the CAN.
        if (r.model && typeof r.model === "string") {
            state.config = { ...state.config, model: r.model };
            yield runtime.manager.updateSessionModel(sessionId, r.model);
        }
        // Drop runtime notices that describe the dead transcript before the
        // carry-list is built.
        state.runtimeModelNotice = undefined;
        const canInput: OrchestrationInput = {
            // TLA+: docs/formal/workflow/continued-session/WfTurnVisit.tla Regenerate
            // Issue 584: an owed turn (a refused or a failed one) starts the new conversation, before anything else. The package
            // stays apart from it: if that turn is not run, the next one brings the package.
            ...(state.ownedRetry ? continueInput(runtime, { epochBootstrap: regen.bootstrap }) : continueInputWithPrompt(runtime, regen.bootstrap ?? "", { bootstrapPrompt: true })),
            // Grounding is prompt-level in M1 (FIRST ACTIONS in the rendered
            // bootstrap): a hard requiredTool would fail the grounding turn on
            // deployments without fact tools. Enforce once fact tools are
            // guaranteed present.
            transcriptEpoch: toEpoch,
            epochStartPending: true,
            epochStartIteration: state.iteration,
            lastRegenAtMs: nowMs,
            regen: undefined,
            contextUsage: undefined,
            sharedPreambleSent: false,
            pendingEpochCommit: {
                fromEpoch,
                toEpoch,
                attemptId: regen.attemptId,
                trigger: regen.trigger,
                requestedAtMs: regen.requestedAtMs,
                ...(regen.archiveArtifactId ? { archiveArtifactId: regen.archiveArtifactId } : {}),
                ...((regen as any).archiveChunkIds?.length ? { archiveChunkIds: (regen as any).archiveChunkIds } : {}),
                ...(regen.packageArtifactId ? { packageArtifactId: regen.packageArtifactId } : {}),
                ...(r.turnsArchived ? { turnsArchived: r.turnsArchived } : {}),
                ...(r.compactionsArchived ? { compactionsArchived: r.compactionsArchived } : {}),
                ...(r.archiveMs ? { archiveMs: r.archiveMs } : {}),
                ...(r.distillMs ? { distillMs: r.distillMs } : {}),
                ...(r.distillModeFinal ? { distillMode: r.distillModeFinal } : {}),
                ...((r.distillerModelResolved || r.distillerModel) ? { distillerModel: r.distillerModelResolved || r.distillerModel } : {}),
                ...(r.distillerSessionId && r.distillModeFinal === "llm" ? { distillerSessionId: r.distillerSessionId } : {}),
            },
        };
        yield* versionedContinueAsNew(runtime, canInput);
        return true;
    } catch (err: any) {
        // FAIL-SAFE (pre-flip only): clear the pipeline so a later attempt is
        // not refused as pending; the session continues in the old epoch. If a
        // distiller service session was in flight, cancel it first so it does
        // not park idle forever (the sweeper never reclaims a live session).
        const failedStage = state.regen?.stage ?? "requested";
        const attemptId = state.regen?.attemptId ?? "unknown";
        yield* cancelInFlightDistiller(runtime);
        state.regen = null;
        runtime.ctx.traceInfo(`[orch] regen attempt ${attemptId} failed at ${failedStage}: ${err?.message ?? err}`);
        yield runtime.manager.recordSessionEvent(sessionId, [{
            eventType: "session.regenerate_failed",
            data: { attemptId, stage: failedStage, error: String(err?.message ?? err).slice(0, 500) },
        }]);
        publishStatus(runtime, "idle");
        return false;
    }
}
