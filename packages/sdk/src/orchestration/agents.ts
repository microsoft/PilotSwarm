import { formatSessionTimestamp } from "../session-list-timestamps.js";
import { applySessionWorkspaceSelection } from "../workspace.js";
import type {
    CommandMessage,
    CommandResponse,
    SerializableSessionConfig,
    SubAgentEntry,
} from "../types.js";
import {
    clearPendingChildDigest,
    joinChildDigests,
    observedChronology,
    publishStatus,
    queueFollowup,
    writeCommandResponse,
} from "./lifecycle.js";
import { cancelSignalWait } from "./signals.js";
import {
    MAX_NESTING_LEVEL,
    MAX_SUB_AGENTS,
    SHUTDOWN_POLL_INTERVAL_MS,
    SHUTDOWN_TIMEOUT_MS,
    type DurableSessionRuntime,
    type PendingChildDigest,
    type PendingShutdownState,
    type ShutdownMode,
} from "./state.js";

export type { PendingShutdownState, ShutdownMode };

// ─── Pure helpers ───────────────────────────────────────────

export function isSubAgentTerminalStatus(status?: string): boolean {
    return status === "completed" || status === "failed" || status === "cancelled";
}

/** Preserve child answers when a status probe only has orchestration exit output. */
export function getChildResultFromStatus(
    child: { result?: unknown; resultSource?: string },
    previous?: string,
): string | undefined {
    if (typeof child.result !== "string" || !child.result) return previous;
    if (child.resultSource === "orchestration") return previous;
    return child.result;
}

/**
 * A status that satisfies a parent's wait: the child either finished
 * (terminal) or will never speak again on its own — idle after answering, or
 * blocked asking for input. "running" and "waiting" (child on a timer) stay
 * pending: those children will still act without help. Without the idle
 * mapping a wait_for_agents parent polls an idle child forever (observed
 * live: 70+ minutes of 30s polls until a human poked).
 */
export function isAgentWaitSettledStatus(status?: string): boolean {
    return isSubAgentTerminalStatus(status) || status === "idle" || status === "input_required";
}

export type ChildUpdate = Omit<PendingChildDigest["updates"][number], "observedAtMs"> & { content: string };

export function parseChildUpdate(promptText?: string): ChildUpdate | null {
    if (typeof promptText !== "string") return null;
    const match = promptText.match(/^\[CHILD_UPDATE\s+([^\]]+)\]/);
    if (!match) return null;
    const fields = new Map<string, string>();
    for (const token of match[1].split(/\s+/)) {
        const [key, ...rest] = token.split("=");
        if (!key || rest.length === 0) continue;
        fields.set(key, rest.join("="));
    }
    const cycle = fields.get("cycle");
    const status = fields.get("status");
    const verdictField = fields.get("verdict");
    const sessionId = fields.get("from") ?? "";
    const updateType = fields.get("type") ?? "";
    if (!sessionId || !updateType) return null;
    const cycleOrigin = cycle === "cron" || cycle === "cron_at" ? cycle : undefined;
    const cycleStatus = status === "quiet" || status === "material" || status === "blocked" ? status : undefined;
    const verdict = verdictField === "success" || verdictField === "partial" || verdictField === "blocked" || verdictField === "failed" || verdictField === "cancelled" || verdictField === "timed_out"
        ? verdictField
        : undefined;
    const state = fields.get("state");
    const hasState = state === "running" || state === "idle" || state === "completed" || state === "failed" || state === "cancelled";
    const next = fields.get("next");
    const body = promptText.slice(match[0].length).replace(/^\r?\n/, "");
    const summary = fields.get("summary") === "1" ? /^Summary: ([^\n]*)\n/.exec(body) : null;
    return {
        sessionId,
        updateType,
        content: summary ? body.slice(summary[0].length) : hasState ? body : body.trim(),
        ...(hasState ? { state } : {}),
        ...(state === "running" && next ? { next } : {}),
        ...(summary ? { summary: summary[1] } : {}),
        ...(cycleOrigin ? { cycleOrigin } : {}),
        ...(cycleStatus ? { cycleStatus } : {}),
        ...(verdict ? { verdict } : {}),
    };
}

export function defaultShutdownReason(mode: ShutdownMode): string {
    switch (mode) {
        case "done":
            return "Completed by user";
        case "cancel":
            return "Cancelled by user";
        case "delete":
            return "Deleted by user";
    }
}

export function buildShutdownWaitReason(shutdown: PendingShutdownState): string {
    switch (shutdown.mode) {
        case "done":
            return `Waiting for ${shutdown.targetAgentIds.length} child session(s) to complete before closing.`;
        case "cancel":
            return `Waiting for ${shutdown.targetAgentIds.length} child session(s) to cancel before closing.`;
        case "delete":
            return `Waiting for ${shutdown.targetAgentIds.length} child session(s) to cancel before deletion.`;
    }
}

export function findTrackedAgentByOrchId(subAgents: SubAgentEntry[], orchId: string): SubAgentEntry | undefined {
    return subAgents.find((agent) => agent.orchId === orchId);
}

export function areTrackedAgentsTerminal(subAgents: SubAgentEntry[], agentIds: string[]): boolean {
    return agentIds.every((agentId) => {
        const agent = findTrackedAgentByOrchId(subAgents, agentId);
        return Boolean(agent && isSubAgentTerminalStatus(agent.status));
    });
}

export function getStillRunningAgentIds(subAgents: SubAgentEntry[], agentIds: string[]): string[] {
    return agentIds.filter((agentId) => {
        const agent = findTrackedAgentByOrchId(subAgents, agentId);
        return agent && !isAgentWaitSettledStatus(agent.status);
    });
}

export function buildWaitForAgentsFollowup(subAgents: SubAgentEntry[], targetIds: string[]): string {
    const describeStatus = (agent: SubAgentEntry): string => {
        if (agent.status === "idle") {
            return "idle — went quiet after answering; treat its last message as its result (message_agent to re-task it, complete_agent to finish it)";
        }
        if (agent.status === "input_required") {
            return "input_required — blocked waiting for an answer; relay the question to the user or answer it via message_agent";
        }
        return agent.status;
    };
    const summaries = targetIds
        .map((targetId) => subAgents.find((agent) => agent.orchId === targetId))
        .filter((agent): agent is SubAgentEntry => Boolean(agent))
        .map((agent) =>
            `  - Agent ${agent.orchId}\n` +
            `    Task: "${agent.task.slice(0, 120)}"\n` +
            `    Status: ${describeStatus(agent)}\n` +
            `    Result: ${agent.result ?? "(no result)"}`,
        );

    if (summaries.length === 0) {
        return `[SYSTEM: No tracked sub-agents produced a completion summary.]`;
    }

    if (summaries.length === 1) {
        return `[SYSTEM: Sub-agent completed. If the user asked you to relay the child's final output, return the single sub-agent Result text verbatim.\n${summaries[0]}]`;
    }

    return `[SYSTEM: Sub-agents completed:\n${summaries.join("\n")}]`;
}

export function buildSubAgentSystemMessage(options: {
    parentSessionId: string;
    childNestingLevel: number;
    maxNestingLevel: number;
    agentTask: string;
    agentIsSystem: boolean;
    parentSystemMessage: string;
    sharedWorkflowWorkspace?: boolean;
}): string {
    const {
        parentSessionId,
        childNestingLevel,
        maxNestingLevel,
        agentTask,
        agentIsSystem,
        parentSystemMessage,
        sharedWorkflowWorkspace,
    } = options;
    const canSpawnMore = childNestingLevel < maxNestingLevel;
    const timingInstruction = agentIsSystem
                ? `- For recurring or periodic work, use the \`cron\` or \`cron_at\` tool instead of ending every cycle with \`wait\`. ` +
          `Call \`cron(seconds=<N>, reason="...")\` to start or update the durable recurring schedule, ` +
                    `or \`cron_at(minute=<M>, hour=<H>, tz="...", reason="...")\` for wall-clock schedules. ` +
          `then finish turns normally so the orchestration wakes you automatically on each cron cycle. ` +
          `Use \`wait\` only for one-shot delays inside a turn. ` +
                    `Call \`cron(action="cancel")\` or \`cron_at(action="cancel")\` only when you intentionally want to stop the recurring loop.\n`
                : `- For ANY waiting, sleeping, delaying, or scheduling, you MUST use the \`wait\`, \`wait_on_worker\`, \`cron\`, or \`cron_at\` tools. ` +
                    `Use \`wait\` or \`wait_on_worker\` for one-shot delays. Use \`cron\` for fixed intervals and \`cron_at\` for wall-clock schedules. ` +
          `Do NOT burn tokens polling inside one LLM turn; after a brief immediate re-check at most, yield with a durable timer. ` +
          `NEVER use setTimeout, sleep, setInterval, or any other timing mechanism. ` +
          `Durable waits survive process restarts.\n`;
    const subAgentPreamble =
        `[SUB-AGENT CONTEXT]\n` +
        `You are a sub-agent spawned by a parent session (ID: session-${parentSessionId}).\n` +
        `Your nesting level: ${childNestingLevel} (max: ${maxNestingLevel}).\n` +
        `Your task: "${agentTask.slice(0, 500)}"\n\n` +
        `Instructions:\n` +
        `- Focus exclusively on your assigned task.\n` +
        `- Your final response will be automatically forwarded to the parent agent.\n` +
        `- Be thorough but concise — the parent will synthesize results from multiple agents.\n` +
        `- Do NOT ask the user for input — you are autonomous.\n` +
        `- You are autonomous and goal-driven. If the task implies ongoing monitoring or follow-through until done, keep yourself alive with durable timers until the goal is complete or you can no longer make progress.\n` +
        `- If it is ambiguous whether the task should become a long-running recurring workflow, report that ambiguity back to the parent instead of guessing or asking the user directly.\n` +
        `- When your task is complete, provide a clear summary of your findings/results. Your final assistant message is automatically forwarded to the parent.\n` +
        `- After you finish a task you stay ALIVE and idle, ready for the parent to send you a follow-up via \`message_agent\`. You are NOT auto-terminated when you produce a final answer.\n` +
        `- Only the parent decides when you are no longer needed. The parent will close you with \`complete_agent\`, \`cancel_agent\`, or \`delete_agent\`. Do not assume you have been shut down just because you produced a final reply.\n` +
        `- Prefer using \`store_fact\` for larger structured context handoffs across your spawn tree. Put the durable details in facts, then pass fact keys or \`read_facts\` pointers in messages/prompts instead of pasting large context blobs. Sibling and cousin agents under the same root can read your session-scoped facts directly via \`read_facts\` — you do NOT need to mark them \`shared=true\` just to share with peers.\n` +
        (sharedWorkflowWorkspace
            ? `- FILESYSTEM ISOLATION: worker-local scratch files do NOT share a filesystem across pods; they may vanish after a wait or worker restart. Attached durable workspace folders are shared: follow the Workflow's inherited workspace, coordinate edits, and allow only one writer when Git HEAD, index or stash can overlap. Use artifacts to hand off worker-local files.\n`
            : `- FILESYSTEM ISOLATION: your parent, siblings, and sub-agents each run on their own worker pod — they can NEVER see your local files, and yours may vanish on the next turn, after a durable wait, or on worker restart. The artifact store is the ONLY shared byte channel. To hand off any file (especially binaries/archives): \`write_artifact({fromFile: "<path>"})\` on the producing side, \`read_artifact({toFile: "<path>"})\` on the consuming side. Bytes move server-side with a SHA-256 in every result — never read a file just to re-type its bytes as inline content, and never base64 payloads through messages.\n`) +
        `- \`write_artifact\` returns the artifact:// link — include it in your response whenever the user or your parent should see the file. Use \`store_fact\` for structured state, artifacts for files.\n` +
        `- If you override a sub-agent model, you MUST first call list_available_models in this session and use only an exact provider:model value returned there. ` +
        `NEVER invent, guess, shorten, or reuse a stale model name.\n` +
        `- Worker-managed system agents are not valid spawn targets. If you expect one and it is missing, report that the workers likely need to be restarted.\n` +
        timingInstruction +
        (canSpawnMore
            ? `- If your parent task explicitly asks you to spawn sub-agents, delegate, fan out, or parallelize work, you SHOULD do so within runtime limits instead of collapsing the task into a direct answer. ` +
              `If delegation was not explicitly requested, use your judgment and avoid unnecessary fan-out. ` +
              `You have ${maxNestingLevel - childNestingLevel} level(s) of nesting remaining. ` +
              `After spawning, finish the turn normally and let qualifying child updates wake you according to contract.wakeOn. ` +
              `Do not schedule wait or cron solely to poll check_agents; use wait_for_agents only when you need an explicit synchronization barrier.\n`
            : `- You CANNOT spawn sub-agents — you are at the maximum nesting depth. Handle everything directly.\n`);

    return subAgentPreamble + (parentSystemMessage ? "\n\n" + parentSystemMessage : "");
}

// ─── Child agent tracking ───────────────────────────────────

/**
 * Refine a tracked sub-agent from a read of the child session's live status:
 * a status lookup, or the child's entry in a listing of the children.
 * `updateType` is the type of the child update that asked for the read.
 */
export function applyChildStatusRead(
    agent: SubAgentEntry,
    parsed: { status?: string; result?: unknown; resultSource?: string },
    updateType: string,
): void {
    if (parsed.status === "failed") {
        agent.status = "failed";
    } else if (parsed.status === "completed") {
        agent.status = "completed";
    } else if (parsed.status === "cancelled") {
        agent.status = "cancelled";
    } else if (parsed.status === "running" && updateType === "check_agents") {
        agent.status = "running";
    } else if (parsed.status === "waiting" && updateType !== "completed") {
        // A "completed" update means the child turn ended with a final
        // answer; a concurrent "waiting" probe at that moment is almost
        // always the auto-resumed remainder of a wait timer the parent's
        // own message interrupted. Downgrading on it deadlocks
        // wait_for_agents: the idle child may never speak again, and the
        // fallback poll cannot re-derive "completed" from an idle probe.
        // Deliberate continuation waits arrive as updateType "wait" and
        // still downgrade here.
        agent.status = "waiting";
    } else if (parsed.status === "idle" && !isSubAgentTerminalStatus(agent.status) && updateType !== "completed") {
        // Quiescent child: answered and parked. Not terminal (it can be
        // re-tasked), but it satisfies a parent wait.
        agent.status = "idle";
    } else if (parsed.status === "input_required" && !isSubAgentTerminalStatus(agent.status)) {
        // Blocked asking for input — it will never act unprompted; the
        // parent must be told so it can answer or re-task.
        agent.status = "input_required";
    }
    agent.result = getChildResultFromStatus(parsed as { result?: unknown; resultSource?: string }, agent.result)?.slice(0, 2000);
}

/**
 * Apply a child update to the tracked sub-agent. Returns false for an
 * untracked child.
 *
 * With `lookupStatus: false` (1.0.82, issue 192) the update is applied from
 * its own fields and the live status lookup is left to the caller to settle
 * later (state.deferredChildProbes), so queued user work is not delayed by
 * one lookup activity per update.
 */
export function* applyChildUpdate(
    runtime: DurableSessionRuntime,
    update: ChildUpdate,
    options: { lookupStatus?: boolean } = {},
): Generator<any, boolean, any> {
    runtime.ctx.traceInfo(`[orch] child update from=${update.sessionId} type=${update.updateType}`);
    const agent = runtime.state.subAgents.find(a => a.sessionId === update.sessionId);
    if (!agent) {
        runtime.ctx.traceInfo(`[orch] ignoring child update from untracked session ${update.sessionId}`);
        return false;
    }

    if (update.content) {
        agent.result = update.content.slice(0, 2000);
    }
    // Any substantive update from the child satisfies the spawn-time
    // report expectation.
    agent.expectsReport = false;

    if (update.state) {
        agent.status = update.state;
        return true;
    }

    if (update.updateType === "completed") {
        agent.status = "completed";
    } else if (update.updateType === "cancelled" || update.updateType === "deleted") {
        agent.status = "cancelled";
    } else if (update.updateType === "failed") {
        agent.status = "failed";
    }

    if (options.lookupStatus === false) {
        // Until the lookup is settled, say what the update itself says: a
        // child that sends "wait" is waiting, even if its last turn left it
        // "completed". A stale terminal status here would be read as done by
        // wait_for_agents and shown in a digest (issue 192 review F2, F3).
        if (update.updateType === "wait") agent.status = "waiting";
        return true;
    }

    try {
        const rawStatus: string = yield runtime.manager.getSessionStatus(agent.sessionId);
        applyChildStatusRead(agent, JSON.parse(rawStatus), update.updateType);
    } catch {}

    return true;
}

/**
 * 1.0.82 (issue 192): record a child status lookup put off behind queued user
 * work. One entry per child: the latest update type wins, and a first report
 * the parent was expecting stays marked.
 */
export function deferChildStatusLookup(
    runtime: DurableSessionRuntime,
    sessionId: string,
    updateType: string,
    expectingReport: boolean,
): void {
    const { state } = runtime;
    const current = state.deferredChildProbes ?? [];
    const prior = current.find((entry) => entry.sessionId === sessionId);
    state.deferredChildProbes = [
        ...current.filter((entry) => entry.sessionId !== sessionId),
        { sessionId, updateType, ...(expectingReport || prior?.expectingReport ? { expectingReport: true } : {}) },
    ];
}

/** A lookup done at once supersedes one put off for the same child. */
export function forgetDeferredChildStatusLookup(runtime: DurableSessionRuntime, sessionId: string): void {
    if (runtime.state.deferredChildProbes?.some((entry) => entry.sessionId === sessionId)) {
        runtime.state.deferredChildProbes = runtime.state.deferredChildProbes.filter((entry) => entry.sessionId !== sessionId);
    }
}

/**
 * All-quiet fast path: a freshly buffered child update revealed that EVERY
 * tracked sub-agent is settled (terminal, idle, or blocked on input) — nothing
 * will ever act again unprompted. Deliver the digest immediately instead of
 * waiting out the remainder of the batch window so the parent looks at its
 * children NOW rather than after a human pokes it.
 */
export function markDigestReadyIfAllAgentsSettled(runtime: DurableSessionRuntime): void {
    const { state } = runtime;
    if (state.waitingForAgentIds) return; // wait resolution handles this case
    if (!state.pendingChildDigest || state.pendingChildDigest.updates.length === 0) return;
    if (state.subAgents.length === 0) return;
    if (!state.subAgents.every((agent) => isAgentWaitSettledStatus(agent.status))) return;
    state.pendingChildDigest.ready = true;
}

/**
 * 1.0.82 (issue 192): settle the status lookups put off behind user work from
 * a listing of the children (the one a turn takes anyway), with the same rules
 * as a lookup. A child missing from the listing was dropped by the refresh
 * that took it, so there is nothing left to settle for it.
 * Returns true when one of them was a first report the parent was expecting.
 */
export function settleDeferredChildStatusLookups(
    runtime: DurableSessionRuntime,
    listing: Array<{ sessionId: string; status?: string; result?: unknown; resultSource?: string }> | null,
): boolean {
    const { state } = runtime;
    if (!state.deferredChildProbes?.length) return false;
    const deferred = state.deferredChildProbes;
    state.deferredChildProbes = [];
    let expectingReport = false;
    for (const entry of deferred) {
        if (entry.expectingReport) expectingReport = true;
        const agent = state.subAgents.find((candidate) => candidate.sessionId === entry.sessionId);
        const read = listing?.find((child) => child.sessionId === entry.sessionId);
        if (agent && read) applyChildStatusRead(agent, read, entry.updateType);
    }
    runtime.ctx.traceInfo(`[orch] settled ${deferred.length} child status lookup(s) put off behind user work`);
    if (expectingReport) markDigestReadyIfAllAgentsSettled(runtime);
    return expectingReport;
}

/**
 * 1.0.82 (issue 192): when no turn is coming to settle them (the user work
 * they waited behind is gone), do the lookups put off behind it now, one per
 * child, as they would have been done when the updates arrived.
 */
export function* lookUpDeferredChildStatuses(
    runtime: DurableSessionRuntime,
    options: { resolveAgentWait?: boolean } = {},
): Generator<any, void, any> {
    const { state } = runtime;
    if (!state.deferredChildProbes?.length) return;
    const deferred = state.deferredChildProbes;
    state.deferredChildProbes = [];
    let expectingReport = false;
    for (const entry of deferred) {
        if (entry.expectingReport) expectingReport = true;
        const agent = state.subAgents.find((candidate) => candidate.sessionId === entry.sessionId);
        if (!agent) continue;
        try {
            const rawStatus: string = yield runtime.manager.getSessionStatus(agent.sessionId);
            applyChildStatusRead(agent, JSON.parse(rawStatus), entry.updateType);
        } catch {}
    }
    if (expectingReport) markDigestReadyIfAllAgentsSettled(runtime);
    if (options.resolveAgentWait !== false && state.waitingForAgentIds) yield* maybeResolveAgentWaitCompletion(runtime);
}

/**
 * 1.0.82 (issue 192): a child update needs its status looked up at once, not
 * put off, while something reads the statuses before the next turn could
 * settle them: a live agent wait, a queued wait_for_agents action (decide runs
 * queued actions before queued prompts), or a pending shutdown.
 */
export function childStatusNeededNow(runtime: DurableSessionRuntime): boolean {
    const { state } = runtime;
    return Boolean(state.waitingForAgentIds)
        || Boolean(state.pendingShutdown)
        || Boolean(state.pendingToolActions?.some((action: any) => action?.type === "wait_for_agents"));
}

/** One child in a listing of a parent's children (manager.listChildSessions). */
export interface ChildListingEntry {
    orchId: string;
    sessionId: string;
    title?: string;
    status?: string;
    iterations?: number;
    parentSessionId?: string;
    isSystem?: boolean;
    agentId?: string;
    result?: string;
    resultSource?: string;
    error?: string;
}

/** Refresh the tracked sub-agents from a listing of the children; returns the listing, or null when it failed. */
export function* refreshTrackedSubAgents(
    runtime: DurableSessionRuntime,
    options: { preserveTerminalTaskStatus?: boolean } = {},
): Generator<any, ChildListingEntry[] | null, any> {
    const preserveTerminalTaskStatus = options.preserveTerminalTaskStatus !== false;
    try {
        const rawChildren: string = yield runtime.manager.listChildSessions(runtime.input.sessionId);
        const directChildren = JSON.parse(rawChildren) as ChildListingEntry[];

        runtime.state.subAgents = directChildren
            .filter(child => !child.isSystem)
            .map((child) => {
                const existing = runtime.state.subAgents.find(agent => agent.sessionId === child.sessionId || agent.orchId === child.orchId);
                const contract = (child as any).contract ?? existing?.contract;
                const localStatus = existing?.status;
                // A child whose turn failed for good reports "failed" and parks in state error (issues 466, 515).
                // It has not ended: its next prompt runs it again. A listing that shows it at work again replaces
                // the remembered "failed". A listing that shows error or failed keeps it.
                const worksAgain = localStatus === "failed"
                    && (child.status === "running" || child.status === "waiting" || child.status === "idle" || child.status === "input_required");
                if (preserveTerminalTaskStatus && localStatus && isSubAgentTerminalStatus(localStatus) && !worksAgain) {
                    return {
                        orchId: child.orchId,
                        sessionId: child.sessionId,
                        task: existing?.task ?? child.title ?? "(spawned sub-agent)",
                        status: localStatus,
                        result: getChildResultFromStatus(child, existing?.result),
                        agentId: child.agentId ?? existing?.agentId,
                        contract,
                    } satisfies SubAgentEntry;
                }
                const rawStatus = child.status ?? localStatus ?? "running";
                const normalizedStatus =
                    rawStatus === "idle" || rawStatus === "input_required" ? rawStatus
                        : rawStatus === "failed" ? "failed"
                        : rawStatus === "cancelled" ? "cancelled"
                            : rawStatus === "waiting" ? "waiting"
                                : rawStatus === "completed" ? "completed"
                                    : "running";
                return {
                    orchId: child.orchId,
                    sessionId: child.sessionId,
                    task: existing?.task ?? child.title ?? "(spawned sub-agent)",
                    status: normalizedStatus,
                    result: getChildResultFromStatus(child, existing?.result),
                    agentId: child.agentId ?? existing?.agentId,
                    contract,
                } satisfies SubAgentEntry;
            });
        return directChildren;
    } catch (err: any) {
        runtime.ctx.traceInfo(`[orch] refreshTrackedSubAgents failed (non-fatal): ${err.message ?? err}`);
        return null;
    }
}

// ─── Graceful shutdown cascade ──────────────────────────────

export function* notifyParentOfTerminalState(
    runtime: DurableSessionRuntime,
    updateType: "completed" | "cancelled",
    reason: string,
    commandId?: string,
    requestedBy?: string,
): Generator<any, void, any> {
    if (!runtime.options.parentSessionId) return;
    try {
        // Acknowledge the parent's own cleanup without delivering another
        // CHILD_UPDATE prompt. That prompt replaced real child results in a
        // digest and woke an already-finished parent for no new work. Keep the
        // lifecycle in CMS and an audit event; check_agents/wait_for_agents and
        // graceful-shutdown polling still observe the actual terminal state.
        // Only runtime-stamped provenance matching the direct parent qualifies.
        // A user-supplied reason such as "Completed by parent" is not evidence.
        if (commandId && requestedBy === runtime.options.parentSessionId) {
            yield runtime.manager.recordSessionEvent(runtime.options.parentSessionId, [{
                eventType: "session.child_cleanup_completed",
                data: {
                    childSessionId: runtime.input.sessionId,
                    commandId,
                    requestedBy,
                    status: updateType,
                },
            }]);
            return;
        }
        const verdict = updateType === "completed" ? "success" : "cancelled";
        yield runtime.manager.sendToSession(runtime.options.parentSessionId,
            `[CHILD_UPDATE from=${runtime.input.sessionId} type=${updateType} iter=${runtime.state.iteration} verdict=${verdict} state=${updateType}]\n${reason}`);
    } catch (err: any) {
        runtime.ctx.traceInfo(`[orch] parent notification on ${updateType} failed: ${err.message} (non-fatal)`);
    }
}

export function* completeSession(
    runtime: DurableSessionRuntime,
    reason: string,
    commandId?: string,
    requestedBy?: string,
): Generator<any, void, any> {
    runtime.state.pendingShutdown = null;
    runtime.state.waitingForAgentIds = null;
    clearPendingChildDigest(runtime);
    runtime.state.activeTimer = null;

    runtime.state.carriedSteers = [];
    yield runtime.manager.updateCmsState(runtime.input.sessionId, "completed", null, null);
    publishStatus(runtime, "completed");
    yield* notifyParentOfTerminalState(runtime, "completed", reason, commandId, requestedBy);

    try {
        yield runtime.session.destroy();
    } catch {}

    if (commandId) {
        const resp: CommandResponse = {
            id: commandId,
            cmd: "done",
            result: { ok: true, message: "Session completed" },
        };
        yield* writeCommandResponse(runtime, resp);
    }

    runtime.state.orchestrationResult = "done";
}

export function* cancelSession(
    runtime: DurableSessionRuntime,
    reason: string,
    commandId?: string,
    deleteAfterCancel = false,
    requestedBy?: string,
): Generator<any, void, any> {
    runtime.state.pendingShutdown = null;
    runtime.state.waitingForAgentIds = null;
    clearPendingChildDigest(runtime);
    runtime.state.activeTimer = null;

    const commandName = deleteAfterCancel ? "delete" : "cancel";
    runtime.state.carriedSteers = [];
    if (!deleteAfterCancel) {
        yield runtime.manager.updateCmsState(runtime.input.sessionId, "cancelled", null, null);
        publishStatus(runtime, "cancelled");
    }

    yield* notifyParentOfTerminalState(runtime, "cancelled", reason, commandId, requestedBy);

    try {
        yield runtime.session.destroy();
    } catch {}

    if (deleteAfterCancel) {
        const deleteReason = reason || "Deleted by user";
        let descendants: string[] = [];
        try {
            descendants = yield runtime.manager.getDescendantSessionIds(runtime.input.sessionId);
        } catch (err: any) {
            runtime.ctx.traceInfo(`[orch] delete: failed to enumerate descendants: ${err.message}`);
        }

        for (const descendantId of descendants) {
            try {
                yield runtime.manager.deleteSession(descendantId, `Ancestor ${runtime.input.sessionId} deleted: ${deleteReason}`);
            } catch (err: any) {
                runtime.ctx.traceInfo(`[orch] delete: failed to delete descendant ${descendantId}: ${err.message} (non-fatal)`);
            }
        }

        try {
            yield runtime.manager.deleteSession(runtime.input.sessionId, deleteReason, { skipOrchestrationCancel: true });
        } catch (err: any) {
            const rawDetail = err instanceof Error
                ? err.message
                : typeof err?.message === "string"
                    ? err.message
                    : String(err ?? "");
            const detail = rawDetail.trim() || "Unknown error";
            const errorMessage = `Failed to delete session: ${detail}`;
            runtime.ctx.traceInfo(`[orch] delete: failed to delete ${runtime.input.sessionId}: ${detail}`);
            if (commandId) {
                const resp: CommandResponse = {
                    id: commandId,
                    cmd: commandName,
                    error: errorMessage,
                };
                yield* writeCommandResponse(runtime, resp);
            }
            publishStatus(runtime, "failed", { error: errorMessage });
            try {
                yield runtime.manager.updateCmsState(runtime.input.sessionId, "failed", errorMessage, null);
            } catch (cmsErr: any) {
                runtime.ctx.traceInfo(`[orch] delete: failed to update CMS state for ${runtime.input.sessionId}: ${cmsErr?.message ?? cmsErr}`);
            }
            runtime.state.orchestrationResult = "failed";
            return;
        }

        if (commandId) {
            const resp: CommandResponse = {
                id: commandId,
                cmd: commandName,
                result: {
                    ok: true,
                    message: "Session deleted",
                },
            };
            yield* writeCommandResponse(runtime, resp);
        }
        runtime.state.orchestrationResult = "deleted";
        return;
    }

    if (commandId) {
        const resp: CommandResponse = {
            id: commandId,
            cmd: commandName,
            result: {
                ok: true,
                message: "Session cancelled",
            },
        };
        yield* writeCommandResponse(runtime, resp);
    }

    runtime.state.orchestrationResult = "cancelled";
}

export function* failPendingShutdown(
    runtime: DurableSessionRuntime,
    errorMessage: string,
): Generator<any, void, any> {
    const shutdown = runtime.state.pendingShutdown;
    runtime.state.pendingShutdown = null;
    runtime.state.waitingForAgentIds = null;
    clearPendingChildDigest(runtime);
    runtime.state.activeTimer = null;

    try {
        yield runtime.session.destroy();
    } catch {}

    if (shutdown?.commandId) {
        const resp: CommandResponse = {
            id: shutdown.commandId,
            cmd: shutdown.mode,
            error: errorMessage,
        };
        yield* writeCommandResponse(runtime, resp);
    }

    publishStatus(runtime, "failed", { error: errorMessage });
    runtime.state.carriedSteers = [];
    yield runtime.manager.updateCmsState(runtime.input.sessionId, "failed", errorMessage, null);
    runtime.state.orchestrationResult = "failed";
}

/**
 * Best-effort cancel of a distiller SERVICE SESSION still running when its
 * regen is torn down (cancel_regen, a pre-flip failure, or the served session
 * shutting down). Without this the distiller finishes its LLM turn then parks
 * idle forever — the sweeper never reclaims a LIVE session, so each abort leaks
 * one (adversarial-review finding). The cancel is a queued cmd (the activity
 * swallows its own errors), so it is safe to yield from any teardown path.
 */
export function* cancelInFlightDistiller(runtime: DurableSessionRuntime): Generator<any, void, any> {
    const regen: any = runtime.state.regen;
    if (regen?.stage === "distilling" && regen.distillerSessionId) {
        yield runtime.manager.runRegenCancelDistiller(regen.distillerSessionId);
    }
}

export function* finalizePendingShutdown(runtime: DurableSessionRuntime): Generator<any, void, any> {
    if (!runtime.state.pendingShutdown) return;
    yield* cancelInFlightDistiller(runtime);
    const shutdown = runtime.state.pendingShutdown;
    if (shutdown.mode === "done") {
        yield* completeSession(runtime, shutdown.reason, shutdown.commandId, shutdown.requestedBy);
        return;
    }
    yield* cancelSession(runtime, shutdown.reason, shutdown.commandId, shutdown.mode === "delete", shutdown.requestedBy);
}

/**
 * Issue 584: the follow-up of an agent wait holds the sub-agents' results as text. Keep them as data too, so that its turn can
 * give them back when it is not run: for each target the settled status and result that the follow-up tells, and every other
 * buffered update. A target's buffered update can be an older note: a poll finds how it ended before its update arrives. So the
 * note never gives the status or the next wake, and gives its summary only when its text is still the newest.
 */
function keepAgentWaitResults(runtime: DurableSessionRuntime, targetIds: readonly string[]): void {
    const { state } = runtime;
    const buffered = state.pendingChildDigest?.updates ?? [];
    const told = state.subAgents.filter((agent) => targetIds.includes(agent.orchId)).map((agent) => {
        const update = buffered.find((entry) => entry.sessionId === agent.sessionId);
        const { status } = agent;
        const content = agent.result ?? update?.content;
        return {
            sessionId: agent.sessionId,
            updateType: status === "failed" || status === "cancelled" ? status : "completed",
            ...(status === "input_required" || status === "waiting" ? {} : { state: status }),
            ...(content ? { content } : {}),
            ...(update?.summary && update.content === content ? { summary: update.summary } : {}),
            observedAtMs: update?.observedAtMs ?? 0,
        };
    });
    const others = buffered.filter((entry) => !told.some((one) => one.sessionId === entry.sessionId));
    if (told.length + others.length === 0) return;
    const digest: PendingChildDigest = { startedAtMs: 0, updates: [...told, ...others] };
    state.promptChildDigest = state.promptChildDigest ? joinChildDigests(state.promptChildDigest, digest, observedChronology) : digest;
}

export function* maybeResolveAgentWaitCompletion(runtime: DurableSessionRuntime): Generator<any, boolean, any> {
    const { state } = runtime;
    const allSettled = state.waitingForAgentIds?.every((targetId) => {
        const agent = state.subAgents.find((entry) => entry.orchId === targetId);
        return agent ? isAgentWaitSettledStatus(agent.status) : true;
    });
    if (!state.waitingForAgentIds || !allSettled) {
        return false;
    }

    if (state.pendingShutdown) {
        yield* finalizePendingShutdown(runtime);
        return true;
    }

    queueFollowup(runtime, buildWaitForAgentsFollowup(state.subAgents, state.waitingForAgentIds));
    keepAgentWaitResults(runtime, state.waitingForAgentIds);
    state.waitingForAgentIds = null;
    clearPendingChildDigest(runtime);
    state.activeTimer = null;
    return true;
}

export function* beginGracefulShutdown(
    runtime: DurableSessionRuntime,
    mode: ShutdownMode,
    cmdMsg: CommandMessage,
): Generator<any, void, any> {
    const { state } = runtime;
    if (state.pendingShutdown) {
        const now: number = yield runtime.ctx.utcNow();
        const resp: CommandResponse = {
            id: cmdMsg.id,
            cmd: cmdMsg.cmd,
            result: {
                ok: true,
                message: `Shutdown already in progress (${state.pendingShutdown.mode}).`,
            },
        };
        yield* writeCommandResponse(runtime, resp);
        publishStatus(runtime, "waiting", {
            waitReason: buildShutdownWaitReason(state.pendingShutdown),
            waitStartedAt: state.pendingShutdown.startedAtMs,
            waitSeconds: Math.max(0, Math.ceil((state.pendingShutdown.deadlineAtMs - now) / 1000)),
        });
        return;
    }

    // Task completion does not make a child session terminal: non-system
    // children stay alive for follow-up messages. During parent shutdown the
    // CMS session lifecycle is authoritative, so an idle child must still
    // receive done/cancel even if its last tracked task status was completed.
    yield* refreshTrackedSubAgents(runtime, { preserveTerminalTaskStatus: false });

    const shutdownReason = String(cmdMsg.args?.reason || defaultShutdownReason(mode));
    const requestedBy = typeof cmdMsg.requestedBy === "string"
        && cmdMsg.requestedBy === runtime.options.parentSessionId
        && typeof cmdMsg.id === "string" && cmdMsg.id.trim()
        ? cmdMsg.requestedBy : undefined;
    const targetAgents = state.subAgents.filter((agent) => !isSubAgentTerminalStatus(agent.status));

    if (targetAgents.length === 0) {
        if (mode === "done") {
            yield* completeSession(runtime, shutdownReason, cmdMsg.id, requestedBy);
            return;
        }
        yield* cancelSession(runtime, shutdownReason, cmdMsg.id, mode === "delete", requestedBy);
        return;
    }

    const childCmd: "done" | "cancel" = mode === "done" ? "done" : "cancel";
    const childReason = mode === "done"
        ? "Parent session completing"
        : shutdownReason;

    runtime.ctx.traceInfo(`[orch] ${cmdMsg.cmd}: cascading ${childCmd} to ${targetAgents.length} child session(s)`);
    for (const child of targetAgents) {
        try {
            const childCmdId = `${cmdMsg.cmd}-cascade-${state.iteration}-${child.sessionId.slice(0, 8)}`;
            yield runtime.manager.sendCommandToSession(child.sessionId,
                { type: "cmd", cmd: childCmd, id: childCmdId, args: { reason: childReason }, requestedBy: runtime.input.sessionId });
        } catch (err: any) {
            runtime.ctx.traceInfo(`[orch] ${cmdMsg.cmd}: failed to signal child ${child.sessionId}: ${err.message} (non-fatal)`);
        }
    }

    const startedAtMs: number = yield runtime.ctx.utcNow();
    state.pendingShutdown = {
        mode,
        reason: shutdownReason,
        startedAtMs,
        deadlineAtMs: startedAtMs + SHUTDOWN_TIMEOUT_MS,
        targetAgentIds: targetAgents.map((agent) => agent.orchId),
        commandId: cmdMsg.id,
        ...(requestedBy ? { requestedBy } : {}),
    };
    state.waitingForAgentIds = [...state.pendingShutdown.targetAgentIds];
    clearPendingChildDigest(runtime);
    state.activeTimer = {
        deadlineMs: startedAtMs + SHUTDOWN_POLL_INTERVAL_MS,
        originalDurationMs: SHUTDOWN_POLL_INTERVAL_MS,
        reason: buildShutdownWaitReason(state.pendingShutdown),
        type: "agent-poll",
        agentIds: state.waitingForAgentIds,
    };
    publishStatus(runtime, "waiting", {
        waitReason: buildShutdownWaitReason(state.pendingShutdown),
        waitStartedAt: startedAtMs,
        waitSeconds: Math.ceil(SHUTDOWN_TIMEOUT_MS / 1000),
    });
}

// ─── Sub-agent tool actions (spawn/message/check/wait/etc.) ─

export function* handleSubAgentAction(
    runtime: DurableSessionRuntime,
    result: any,
): Generator<any, boolean, any> {
    const { ctx, state } = runtime;
    switch (result.type) {
        case "spawn_agent": {
            const childNestingLevel = runtime.options.nestingLevel + 1;
            if (childNestingLevel > MAX_NESTING_LEVEL) {
                ctx.traceInfo(`[orch] spawn_agent denied: nesting level ${runtime.options.nestingLevel} is at max (${MAX_NESTING_LEVEL})`);
                queueFollowup(runtime,
                    `[SYSTEM: spawn_agent failed — you are already at nesting level ${runtime.options.nestingLevel} (max ${MAX_NESTING_LEVEL}). ` +
                    `Sub-agents at this depth cannot spawn further sub-agents. Handle the task directly instead.]`);
                return true;
            }

            // Every child that has not ended counts, including idle and
            // input_required ones: an idle child stays alive until the parent
            // completes, cancels or deletes it (system prompt rule 12).
            const activeCount = state.subAgents.filter(a => !isSubAgentTerminalStatus(a.status)).length;
            if (activeCount >= MAX_SUB_AGENTS) {
                ctx.traceInfo(`[orch] spawn_agent denied: ${activeCount}/${MAX_SUB_AGENTS} agents not ended`);
                // Kept as a literal (not imported from child-budget.ts) so freezing 1.0.88 pins its replay text;
                // exact parity with spawnAgentBudgetRefusal is asserted in test/unit/spawn-agent-child-budget.test.mjs.
                queueFollowup(runtime,
                    `[SYSTEM: spawn_agent failed — This session already has ${activeCount} sub-agents and active Workflows that have not ended, idle ones included (max ${MAX_SUB_AGENTS}). ` +
                    `Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more.]`);
                return true;
            }

            let agentTask = result.task;
            let agentSystemMessage = result.systemMessage;
            let agentToolNames = result.toolNames;
            const agentModel = result.model;
            const agentReasoningEffort = result.reasoningEffort;
            let agentIsSystem = false;
            const explicitAgentTitle = typeof result.title === "string" && result.title.trim() ? result.title.trim() : undefined;
            let agentTitle: string | undefined = explicitAgentTitle;
            let agentTitleIsExplicit = Boolean(explicitAgentTitle);
            let agentId: string | undefined;
            let agentSplash: string | undefined;
            let bootstrapRequiredTool: string | undefined;
            let boundAgentName: string | undefined;
            let boundAgentPackageId: string | undefined;
            let promptLayeringKind: "app-agent" | "app-system-agent" | "pilotswarm-system-agent" | undefined;
            let resolvedAgentName = result.agentName;
            if (result.toolNames !== undefined && (result.grant !== undefined || result.tools !== undefined)) {
                queueFollowup(runtime, "Error: deprecated tool_names cannot be combined with grant or tools.");
                return true;
            }
            if (Object.hasOwn(result, "requiredTool") || Object.hasOwn(result, "required_tool")) {
                queueFollowup(runtime,
                    `[SYSTEM: spawn_agent failed — required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task.]`);
                return true;
            }
            const applyAgentDef = (agentDef: any) => {
                agentTask = result.task || agentDef.initialPrompt || `You are the ${agentDef.name} agent. Begin your work.`;
                agentSystemMessage = undefined;
                // A named child's package owns its complete extra-tool surface.
                // Explicit [] also prevents inheriting a parent's specialist tools.
                agentToolNames = agentDef.tools ?? [];
                agentIsSystem = agentDef.system ?? false;
                if (!agentTitleIsExplicit) agentTitle = agentDef.title;
                agentId = agentDef.id ?? agentDef.name;
                agentSplash = agentDef.splash;
                bootstrapRequiredTool = agentDef.initialRequiredTool;
                boundAgentName = !agentDef.packageId && agentDef.namespace ? `${agentDef.namespace}:${agentDef.name}` : agentDef.name;
                boundAgentPackageId = agentDef.packageId;
                promptLayeringKind = agentDef.promptLayerKind
                    ?? (agentDef.system
                        ? ((agentDef.namespace || "pilotswarm") === "pilotswarm"
                            ? "pilotswarm-system-agent"
                            : "app-system-agent")
                        : "app-agent");
            };

            let agentDef: any = null;
            if (resolvedAgentName) {
                ctx.traceInfo(`[orch] resolving agent config for: ${resolvedAgentName}`);
                agentDef = yield runtime.manager.resolveAgentConfig(resolvedAgentName, runtime.input.sessionId);
                if (!agentDef) {
                    queueFollowup(runtime, `[SYSTEM: spawn_agent failed — agent "${resolvedAgentName}" not found. Use ps_list_agents to see available agents.]`);
                    return true;
                }
            }
            if (agentDef) {
                if (agentDef.system && agentDef.creatable === false) {
                    queueFollowup(runtime,
                        `[SYSTEM: spawn_agent failed — agent "${resolvedAgentName}" is a worker-managed system agent and cannot be spawned from a session. ` +
                        `If it is missing, the workers likely need to be restarted.]`,
                    );
                    return true;
                }
                if (result.toolNames !== undefined) {
                    queueFollowup(runtime,
                        `[SYSTEM: spawn_agent failed — tool_names cannot override a bound named-agent definition. Use a custom task without agent_name, or remove tool_names.]`);
                    return true;
                }
                if (result.systemMessage !== undefined) {
                    queueFollowup(runtime,
                        `[SYSTEM: spawn_agent failed — system_message cannot override a bound named-agent definition. Put the bounded assignment in task instead.]`);
                    return true;
                }
                // The named definition owns its startup requirement.
                applyAgentDef(agentDef);
            }

            // NOTE: a system parent does NOT make its children system.
            // agentIsSystem stays purely definition-driven (agentDef.system —
            // the worker-managed agents). Ad-hoc children of system sessions
            // are ordinary deletable sessions that inherit the SYSTEM user as
            // their OWNER instead (resolveEffectiveSpawnOwner in the
            // spawnChildSession activity), which is how they reach the
            // admin-stored System GitHub Copilot key.

            if (agentModel && !agentModel.includes(":")) {
                ctx.traceInfo(`[orch] spawn_agent denied: unqualified model override "${agentModel}"`);
                queueFollowup(runtime,
                    `[SYSTEM: spawn_agent failed — model "${agentModel}" is not allowed. ` +
                    `When overriding a sub-agent model, first call list_available_models and then use the exact provider:model value from that list. ` +
                    `If you are unsure, omit model so the sub-agent inherits your current model.]`);
                return true;
            }

            if (!agentTitle && agentIsSystem) {
                const text = agentTask || "";
                const titleMatch = text.match(/You are the \*{0,2}([^*\n]+?)\*{0,2}\s*[—–-]/i)
                    || text.match(/You are the \*{0,2}([^*\n]+?Agent)\*{0,2}/i);
                if (titleMatch) {
                    agentTitle = titleMatch[1].trim();
                }
            }

            ctx.traceInfo(`[orch] spawning sub-agent via SDK: task="${agentTask.slice(0, 80)}" model=${agentModel || "inherit"} agent=${resolvedAgentName || "custom"} nestingLevel=${childNestingLevel}`);

            const {
                boundAgentName: _parentBoundAgentName,
                boundAgentPackageId: _parentBoundAgentPackageId,
                boundAgentSource: _parentBoundAgentSource,
                namedAgentToolAdditions: _parentNamedAgentToolAdditions,
                childContract: _parentChildContract,
                detachedPackageToolPolicy: _parentDetachedPackageToolPolicy,
                promptLayering: _parentPromptLayering,
                agentIdentity: _parentAgentIdentity,
                isCrawler: _parentIsCrawler,
                isHarvester: _parentIsHarvester,
                toolGrant: _parentToolGrant,
                ...parentConfig
            } = state.config;
            let childConfig: SerializableSessionConfig = {
                ...parentConfig,
                // Pass the assignment and sub-agent context to named children,
                // not the parent's custom persona competing with their own.
                ...(boundAgentName ? { systemMessage: undefined } : {}),
                ...(agentModel ? { model: agentModel } : {}),
                ...(agentReasoningEffort ? { reasoningEffort: agentReasoningEffort } : {}),
                ...(result.contextTier !== undefined ? { contextTier: result.contextTier } : {}),
                ...(agentSystemMessage ? { systemMessage: agentSystemMessage } : {}),
                ...(boundAgentName ? { boundAgentName } : {}),
                ...(boundAgentPackageId ? { boundAgentPackageId } : {}),
                ...(boundAgentName && !boundAgentPackageId ? { boundAgentSource: "deployment" as const } : {}),
                detachedPackageToolPolicy: boundAgentName || result.toolNames?.length ? "reject" : "drop",
                ...(promptLayeringKind ? { promptLayering: { kind: promptLayeringKind } } : {}),
                ...(agentToolNames ? { toolNames: agentToolNames } : {}),
                ...(result.contract ? { childContract: result.contract } : {}),
            };
            childConfig = applySessionWorkspaceSelection(childConfig, result.workspace, result.workspaceInherited === true);

            const parentSystemMsg = typeof childConfig.systemMessage === "string"
                ? childConfig.systemMessage
                : (childConfig.systemMessage as any)?.content ?? "";
            childConfig.systemMessage = buildSubAgentSystemMessage({
                parentSessionId: runtime.input.sessionId,
                childNestingLevel,
                maxNestingLevel: MAX_NESTING_LEVEL,
                agentTask,
                agentIsSystem,
                parentSystemMessage: parentSystemMsg,
                sharedWorkflowWorkspace: (state.config as import("../types.js").ManagedSessionConfig).workflowInsideWorkflow === true,
            });

            let childSessionId: string;
            try {
                const composition = yield runtime.session.captureSpawnTools(childConfig, result.grant, result.tools, agentDef,
                    result.toolNames !== undefined, {
                        transcriptEpoch: state.transcriptEpoch, workspaceRevision: state.workspaceRevision, turnIndex: state.iteration,
                    });
                Object.assign(childConfig, composition);
                childSessionId = yield runtime.manager.spawnChildSession(
                    runtime.input.sessionId,
                    childConfig,
                    agentTask,
                    childNestingLevel,
                    agentIsSystem,
                    agentTitle,
                    agentId,
                    agentSplash,
                    agentTitleIsExplicit,
                    bootstrapRequiredTool,
                    ...(result.lockTitle !== undefined
                        ? [result.workspace ? true : undefined, result.lockTitle]
                        : result.workspace ? [true] : []),
                );
            } catch (err: any) {
                ctx.traceInfo(`[orch] spawnChildSession failed: ${err.message}`);
                // Issue 515: the creation counts the children again, under the session's lock. It can refuse a spawn
                // that passed the count above: another child took the last slot, or a child that this session
                // remembers as failed is parked in state error and still holds its slot. The refusal arrives inside
                // the activity's error text. Answer with its words, as the count above does (a literal, as there).
                const limitWords = /This session already has \d+ sub-agents and active Workflows that have not ended, idle ones included \(max \d+\)\. Complete, cancel, or delete finished or failed sub-agents, or wait for Workflows to end, before starting more\./
                    .exec(String(err.message));
                queueFollowup(runtime, limitWords
                    ? `[SYSTEM: spawn_agent failed — ${limitWords[0]}]`
                    : `[SYSTEM: spawn_agent failed: ${err.message}]`);
                return true;
            }

            const childOrchId = `session-${childSessionId}`;

            yield runtime.manager.recordSessionEvent(runtime.input.sessionId, [{
                eventType: "session.agent_spawned",
                data: { childSessionId, agentId: agentId || undefined, task: agentTask.slice(0, 500) },
            }, {
                eventType: "session.tools_granted",
                data: { childSessionId, agent: agentDef?.name ?? null, tools: childConfig.toolGrant?.tools,
                    sources: childConfig.toolGrant?.toolSources, packages: childConfig.toolGrant?.packagePins,
                    owner: childConfig.toolGrant?.owner },
            }]);

            state.subAgents.push({
                orchId: childOrchId,
                sessionId: childSessionId,
                task: agentTask.slice(0, 500),
                status: "running",
                agentId: agentId || undefined,
                contract: result.contract,
                expectsReport: true,
            });

            queueFollowup(runtime,
                `[SYSTEM: Sub-agent spawned successfully.\n` +
                `  Agent ID: ${childOrchId}\n` +
                `  ${resolvedAgentName ? `Agent: ${resolvedAgentName}\n  ` : ``}Task: "${agentTask.slice(0, 200)}"\n` +
                `  The agent is now running autonomously. Continue your work in this SAME turn and keep following the user's remaining steps. ` +
                `Do NOT stop just because the child started. If you need to pause, call wait or wait_for_agents explicitly. ` +
                `You can also use check_agents to poll status, ` +
                `or message_agent to send instructions.]`);
            return true;
        }

        case "message_agent": {
            const targetOrchId = result.agentId;
            const agentEntry = state.subAgents.find(a => a.orchId === targetOrchId);

            if (!agentEntry) {
                ctx.traceInfo(`[orch] message_agent: unknown agent ${targetOrchId}`);
                queueFollowup(runtime,
                    `[SYSTEM: message_agent failed — agent "${targetOrchId}" not found. ` +
                    `Known agents: ${state.subAgents.map(a => a.orchId).join(", ") || "none"}]`);
                return true;
            }

            ctx.traceInfo(`[orch] message_agent via SDK: ${agentEntry.sessionId} msg="${result.message.slice(0, 60)}"`);

            if (result.contractPatch && typeof result.contractPatch === "object") {
                agentEntry.contract = {
                    ...(agentEntry.contract ?? {}),
                    ...result.contractPatch,
                };
            }

            try {
                yield runtime.manager.sendToSession(agentEntry.sessionId, result.message);
            } catch (err: any) {
                ctx.traceInfo(`[orch] message_agent failed: ${err.message}`);
                queueFollowup(runtime, `[SYSTEM: message_agent failed: ${err.message}]`);
                return true;
            }

            queueFollowup(runtime,
                `[SYSTEM: Message sent to sub-agent ${targetOrchId}: "${result.message.slice(0, 200)}". ` +
                `Continue your work in this SAME turn. If you are waiting on the child, call wait_for_agents explicitly rather than stopping here.]`,
            );
            return true;
        }

        case "check_agents": {
            ctx.traceInfo(`[orch] check_agents: ${state.subAgents.length} agents tracked`);

            if (state.subAgents.length === 0) {
                queueFollowup(runtime, `[SYSTEM: No sub-agents have been spawned yet.]`);
                return true;
            }

            const statusLines: string[] = [];
            for (const agent of state.subAgents) {
                try {
                    const rawStatus: string = yield runtime.manager.getSessionStatus(agent.sessionId);
                    const parsed = JSON.parse(rawStatus);
                    applyChildStatusRead(agent, parsed, "check_agents");
                    statusLines.push(
                        `  - Agent ${agent.orchId}\n` +
                        `    Task: "${agent.task.slice(0, 120)}"\n` +
                        `    Status: ${parsed.status}\n` +
                        `    Iterations: ${parsed.iterations ?? 0}\n` +
                        `    Output: ${getChildResultFromStatus(parsed, agent.result) ?? "(no output yet)"}`
                    );
                } catch (err: any) {
                    statusLines.push(
                        `  - Agent ${agent.orchId}\n` +
                        `    Task: "${agent.task.slice(0, 120)}"\n` +
                        `    Status: unknown (error: ${err.message})`
                    );
                }
            }

            queueFollowup(runtime, `[SYSTEM: Sub-agent status report (${state.subAgents.length} agents):\n${statusLines.join("\n")}]`);
            return true;
        }

        case "list_sessions": {
            ctx.traceInfo(`[orch] list_sessions`);

            const rawSessions: string = yield runtime.manager.listSessions({
                includeSystem: result.includeSystem,
                ownerQuery: result.ownerQuery,
                ownerKind: result.ownerKind,
                includeTimestamps: true,
            });
            const sessions = JSON.parse(rawSessions);

            if (!Array.isArray(sessions) || sessions.length === 0) {
                queueFollowup(runtime, "[SYSTEM: Active sessions (0). No sessions matched the requested filters.]");
                return true;
            }

            const lines: string[] = sessions.map((s: any) =>
                `  - ${s.sessionId}${s.sessionId === runtime.input.sessionId ? " (this session)" : ""}\n` +
                `    Title: ${s.title ?? "(untitled)"}\n` +
                `    Owner: ${s.ownerKind === "system"
                    ? "system"
                    : s.ownerKind === "unowned"
                        ? "unowned"
                        : (s.owner?.displayName || s.owner?.email || [s.owner?.provider, s.owner?.subject].filter(Boolean).join(":") || "user")}\n` +
                `    Created: ${formatSessionTimestamp(s.createdAt)}\n` +
                `    Updated: ${formatSessionTimestamp(s.updatedAt)}\n` +
                `    Status: ${s.status}, Iterations: ${s.iterations ?? 0}\n` +
                `    Parent: ${s.parentSessionId ?? "none"}`
            );

            queueFollowup(runtime, `[SYSTEM: Active sessions (${sessions.length}):\n${lines.join("\n")}]`);
            return true;
        }

        case "wait_for_agents": {
            let targetIds = result.agentIds;
            if (!targetIds || targetIds.length === 0) {
                const runningAgentIds = state.subAgents.filter(a => a.status === "running").map(a => a.orchId);
                targetIds = runningAgentIds.length > 0
                    ? runningAgentIds
                    : state.subAgents.map(a => a.orchId);
            }

            if (targetIds.length === 0) {
                ctx.traceInfo(`[orch] wait_for_agents: no running agents to wait for`);
                queueFollowup(runtime, `[SYSTEM: No running sub-agents to wait for. All agents have already completed.]`);
                return true;
            }

            const stillRunning = getStillRunningAgentIds(state.subAgents, targetIds);

            if (stillRunning.length === 0) {
                queueFollowup(runtime, buildWaitForAgentsFollowup(state.subAgents, targetIds));
                keepAgentWaitResults(runtime, targetIds);
                return true;
            }

            ctx.traceInfo(`[orch] wait_for_agents: waiting for ${targetIds.length} agents`);
            if (state.pendingSignalWait) {
                yield* cancelSignalWait(runtime, {
                    winner: "cancel",
                    reason: "Replaced by wait_for_agents",
                    publishIdle: false,
                });
            }
            state.waitingForAgentIds = targetIds;

            const agentPollNow: number = yield ctx.utcNow();
            // The turn is over and the session is parked (interruptible — an
            // interactive prompt preempts the poll), so surface "waiting" with
            // a reason like every other durable wait. Publishing "running"
            // here made the UI spin "Working…" for the whole agent wait.
            publishStatus(runtime, "waiting", {
                waitReason: `waiting for ${targetIds.length} agent(s)`,
                waitStartedAt: agentPollNow,
            });
            state.activeTimer = {
                deadlineMs: agentPollNow + 30_000,
                originalDurationMs: 30_000,
                reason: `waiting for ${targetIds.length} agent(s)`,
                type: "agent-poll",
                agentIds: targetIds,
            };
            return true;
        }

        case "complete_agent": {
            const targetOrchId = result.agentId;
            const agentEntry = state.subAgents.find(a => a.orchId === targetOrchId);

            if (!agentEntry) {
                ctx.traceInfo(`[orch] complete_agent: unknown agent ${targetOrchId}`);
                queueFollowup(runtime,
                    `[SYSTEM: complete_agent failed — agent "${targetOrchId}" not found. ` +
                    `Known agents: ${state.subAgents.map(a => a.orchId).join(", ") || "none"}]`);
                return true;
            }

            ctx.traceInfo(`[orch] complete_agent: sending /done to ${agentEntry.sessionId}`);

            try {
                const cmdId = `done-${state.iteration}`;
                yield runtime.manager.sendCommandToSession(agentEntry.sessionId,
                    { type: "cmd", cmd: "done", id: cmdId, args: { reason: "Completed by parent" }, requestedBy: runtime.input.sessionId });
            } catch (err: any) {
                ctx.traceInfo(`[orch] complete_agent failed: ${err.message}`);
                queueFollowup(runtime, `[SYSTEM: complete_agent failed: ${err.message}]`);
                return true;
            }

            queueFollowup(runtime,
                `[SYSTEM: Graceful completion requested for sub-agent ${targetOrchId}. ` +
                `Use check_agents or wait_for_agents to observe final completion.]`,
            );
            return true;
        }

        case "cancel_agent": {
            const targetOrchId = result.agentId;
            const agentEntry = state.subAgents.find(a => a.orchId === targetOrchId);

            if (!agentEntry) {
                ctx.traceInfo(`[orch] cancel_agent: unknown agent ${targetOrchId}`);
                queueFollowup(runtime,
                    `[SYSTEM: cancel_agent failed — agent "${targetOrchId}" not found. ` +
                    `Known agents: ${state.subAgents.map(a => a.orchId).join(", ") || "none"}]`);
                return true;
            }

            const cancelReason = result.reason ?? "Cancelled by parent";
            ctx.traceInfo(`[orch] cancel_agent: sending cancel to ${agentEntry.sessionId} reason="${cancelReason}"`);

            try {
                const cmdId = `cancel-${state.iteration}-${agentEntry.sessionId.slice(0, 8)}`;
                yield runtime.manager.sendCommandToSession(agentEntry.sessionId,
                    { type: "cmd", cmd: "cancel", id: cmdId, args: { reason: cancelReason }, requestedBy: runtime.input.sessionId });
            } catch (err: any) {
                ctx.traceInfo(`[orch] cancel_agent failed: ${err.message}`);
                queueFollowup(runtime, `[SYSTEM: cancel_agent failed: ${err.message}]`);
                return true;
            }

            queueFollowup(runtime,
                `[SYSTEM: Graceful cancellation requested for sub-agent ${targetOrchId}. ` +
                `Use check_agents or wait_for_agents to observe final termination.${result.reason ? ` Reason: ${result.reason}` : ""}]`,
            );
            return true;
        }

        case "delete_agent": {
            const targetOrchId = result.agentId;
            const agentEntry = state.subAgents.find(a => a.orchId === targetOrchId);

            if (!agentEntry) {
                ctx.traceInfo(`[orch] delete_agent: unknown agent ${targetOrchId}`);
                queueFollowup(runtime,
                    `[SYSTEM: delete_agent failed — agent "${targetOrchId}" not found. ` +
                    `Known agents: ${state.subAgents.map(a => a.orchId).join(", ") || "none"}]`);
                return true;
            }

            const deleteReason = result.reason ?? "Deleted by parent";
            ctx.traceInfo(`[orch] delete_agent: deleting ${agentEntry.sessionId} reason="${deleteReason}"`);

            try {
                if (isSubAgentTerminalStatus(agentEntry.status)) {
                    yield runtime.manager.deleteSession(agentEntry.sessionId, deleteReason);
                    state.subAgents = state.subAgents.filter((agent) => agent.orchId !== targetOrchId);
                    queueFollowup(runtime, `[SYSTEM: Sub-agent ${targetOrchId} has been deleted.${result.reason ? ` Reason: ${result.reason}` : ""}]`);
                    return true;
                }

                const cmdId = `delete-${state.iteration}-${agentEntry.sessionId.slice(0, 8)}`;
                yield runtime.manager.sendCommandToSession(agentEntry.sessionId,
                    { type: "cmd", cmd: "delete", id: cmdId, args: { reason: deleteReason }, requestedBy: runtime.input.sessionId });
            } catch (err: any) {
                ctx.traceInfo(`[orch] delete_agent failed: ${err.message}`);
                queueFollowup(runtime, `[SYSTEM: delete_agent failed: ${err.message}]`);
                return true;
            }

            queueFollowup(runtime,
                `[SYSTEM: Graceful deletion requested for sub-agent ${targetOrchId}. ` +
                `It will cancel its descendants first and then delete itself.${result.reason ? ` Reason: ${result.reason}` : ""}]`,
            );
            return true;
        }

        default:
            return false;
    }
}
