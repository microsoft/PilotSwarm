import { sanitizePromptAttachmentRefs } from "../types.js";
import { normalizeMessageSender, type MessageSender } from "../message-sender.js";
import type { PromptAttachmentRef } from "../types.js";
import type { RegenState, PendingEpochCommit } from "../types.js";
export type { RegenState, PendingEpochCommit } from "../types.js";
import type {
    OrchestrationInput,
    SerializableSessionConfig,
    SessionContextUsage,
    SubAgentEntry,
    TurnAction,
    LateSteer,
} from "../types.js";
import type { PendingSignalWait, SignalRaceOutcome } from "../session-signals.js";
import { SIGNAL_DEDUP_LIMIT } from "../session-signals.js";
import { cloneContextUsage, validClientMessageIds } from "./utils.js";
import {
    restoreIntakeArrivalPending, restoreIntakeRetryInvocationId, restoreIntakeState,
    type IntakeCarryingInput, type IntakeState,
} from "./intake-state.js";
import type { IntakeAttemptDispatch, IntakeStimulus } from "./intake-machine.js";
import { IntakeShapeError, intakeId, intakeObject } from "../workflow/intake.js";
import { restoreWorkflowPromptLoss, restoreWorkflowTurnFailure, type WorkflowPromptLossReport, type WorkflowTurnFailureReport } from "./workflow-turn-failure.js";

export interface ActiveTimer {
    deadlineMs: number;
    originalDurationMs: number;
    reason: string;
    type: "wait" | "cron" | "cron_at" | "idle" | "agent-poll" | "input-grace" | "workspace_retry" | "signal-timeout";
    shouldRehydrate?: boolean;
    waitPlan?: { shouldDehydrate: boolean; resetAffinityOnDehydrate: boolean; preserveAffinityOnHydrate: boolean };
    content?: string;
    question?: string;
    choices?: string[];
    allowFreeform?: boolean;
    agentIds?: string[];
    /** Set by the provider-budget gate. See TurnResult's wait variant. */
    budget?: boolean;
    /** 1.0.80: the gate that created this wait. Read with timerGate(), which falls back to `budget`. */
    gate?: "budget" | "workspace";
    /** 1.0.89: waitId bound to a signal-timeout timer so stale fires are ignored. */
    waitId?: string;
}

export type ShutdownMode = NonNullable<OrchestrationInput["pendingShutdown"]>["mode"];
export type PendingShutdownState = NonNullable<OrchestrationInput["pendingShutdown"]>;
export type PendingChildDigest = NonNullable<OrchestrationInput["pendingChildDigest"]>;
export type DeferredChildProbe = NonNullable<OrchestrationInput["deferredChildProbes"]>[number];
export type PendingInputQuestion = NonNullable<OrchestrationInput["pendingInputQuestion"]>;
export type CronSchedule = NonNullable<OrchestrationInput["cronSchedule"]>;
export type CronAtSchedule = NonNullable<OrchestrationInput["cronAtSchedule"]>;

export interface InterruptedWaitTimer {
    remainingSec: number;
    reason: string;
    shouldRehydrate: boolean;
    waitPlan?: ActiveTimer["waitPlan"];
    interruptKind?: "child" | "user";
    /** A budget pause is re-derived by the next turn, never re-armed. */
    budget?: boolean;
    /** 1.0.80: a gate wait (budget or workspace) is never re-armed. */
    gate?: "budget" | "workspace";
}

export interface InterruptedCronTimer {
    remainingMs: number;
    reason: string;
    originalDurationMs?: number;
    shouldRehydrate?: boolean;
}

/** Mutable orchestration state — replaces the closure of `let`s in the prior monolith. */
export interface BudgetStashedPrompt {
    prompt: string;
    clientMessageIds?: string[];
    /** Turn-level contract that must survive a provider-budget refusal with its prompt. */
    requiredTool?: string;
    /** 1.0.80: image refs held with the prompt; they ride the recovery turn as `attachments`. */
    attachments?: PromptAttachmentRef[];
    /** 1.0.80: who wrote the held prompt, also stamped on its stash-time user.message. */
    sender?: MessageSender;
}

/** Session workspaces (1.0.80): the retry state behind a held workspace wait. */
export interface WorkspaceRetryState {
    /** How many failed attempts in a row; picks the next wait from the schedule. */
    step: number;
    /** Consecutive failures on one worker; two in a row release affinity. */
    failures: { workerNodeId: string; count: number };
}

export interface DurableSessionState {
    config: SerializableSessionConfig;
    affinityKey: string;

    iteration: number;
    loopIteration: number;
    retryCount: number;

    needsHydration: boolean;
    /**
     * Session lifecycle protocol: last committed snapshot-store version,
     * recorded from each runTurn result. 0 = no commit recorded yet.
     * Threaded through continue-as-new; the next turn's activity input
     * carries it as `snapshot.expectedVersion` for worker self-validation.
     */
    snapshotVersion: number;
    preserveAffinityOnHydrate: boolean;
    blobEnabled: boolean;
    pendingRehydrationMessage?: string;

    pendingPrompt?: string;
    /** Attachment refs for the carried pendingPrompt — dropped silently before 1.0.65's carry fix. */
    pendingAttachments?: import("../types.js").PromptAttachmentRef[];
    /** 1.0.81: the client message ids and sender of the carried pendingPrompt. */
    pendingClientMessageIds?: string[];
    pendingSender?: MessageSender;
    pendingRequiredTool?: string;
    pendingSystemPrompt?: string;
    runtimeModelNotice?: string;
    blockedError?: { message: string; authFailure?: boolean };
    pendingCycleOrigin?: "cron" | "cron_at";
    bootstrapPrompt: boolean;

    pendingToolActions: TurnAction[];
    subAgents: SubAgentEntry[];
    /** Child-side: first completion report already sent to the parent. */
    reportedFirstCompletionToParent: boolean;

    taskContext?: string;
    cronSchedule?: CronSchedule;
    cronAtSchedule?: CronAtSchedule;
    nextSummarizeAt: number;

    contextUsage?: SessionContextUsage;

    activeTimer: ActiveTimer | null;
    pendingInputQuestion: PendingInputQuestion | null;
    waitingForAgentIds: string[] | null;
    interruptedWaitTimer: InterruptedWaitTimer | null;
    /**
     * Prompts the budget gate refused before their turn could run.
     *
     * The turn is what records a prompt into the transcript, so a prompt
     * whose turn the gate refuses was — before 1.0.70 — simply destroyed:
     * consumed from the queue, never recorded, never replayed. Each entry
     * here has already been written as a durable user.message (at stash
     * time), and rides into the next turn attempt as `stashedPrompts` so
     * the model finally sees it when the gate clears. Cleared the moment a
     * turn actually runs.
     */
    budgetStash: BudgetStashedPrompt[] | null;
    /**
     * Session turn control (1.0.81): steers accepted too late for the turn
     * that received them, in seq order. Every turn sends them as
     * `carriedSteers`; the worker folds them into the prompt and records no
     * new user message. They leave this state only when a result reports
     * `carriedSteersConsumed` (and is not an error), or on a give-up or
     * terminal path, whose state write closes them in SQL. A returned error
     * that will be retried keeps them, so the retry folds them again.
     */
    carriedSteers: LateSteer[];
    /**
     * 1.0.81: the snapshot turnKey of a runTurn attempt that threw, kept for
     * the retry of that same turn (see `OrchestrationInput.thrownTurnKey`).
     * Cleared when any turn result arrives and on give-up paths.
     *
     * 1.0.83 (ordinary retry ownership): the retry's continue-as-new carries
     * it in the owed retry (`ownedRetry`), and only that retry's dispatch
     * sets it again, for its own attempt; every other attempt starts with
     * none, and each attempt clears it once it has chosen its key.
     */
    thrownTurnKey: string | null;
    interruptedCronTimer: InterruptedCronTimer | null;

    // ── Session workspaces (1.0.80) ──────────────────────────────
    /** Rises by one on every set or clear. 0 = never set. */
    workspaceRevision: number;
    /** `unavailable` while a workspace wait holds prompts; cleared on recovery. */
    workspaceStatus: { state: "ready" | "unavailable"; code?: string } | null;
    /** The changed-cwd note for the next turn of any kind that gets past the workspace check. */
    workspaceNotice?: string;
    /**
     * The notes of turns the workspace check refused (a child update, a
     * cron or wait wake-up, a model notice). They ride the next turn that
     * gets past the check, with the held prompts.
     */
    workspaceHeldNote?: string;
    /**
     * The workspace was cleared, and the worker that holds the session may
     * still have the old folder attached, with shells running in it. The
     * next affinity release tells that worker to release it.
     */
    workspaceReleasePending: boolean;
    workspaceRetry: WorkspaceRetryState | null;
    /** Test only: the retry schedule in milliseconds, replacing WORKSPACE_RETRY_SCHEDULE_SECONDS. */
    workspaceRetryScheduleMs?: number[];
    pendingChildDigest: PendingChildDigest | null;
    /** Issue 584: the child updates that turns which were not run gave back. The next turn that starts takes them. */
    returnedChildDigest: PendingChildDigest | null;
    /** Issue 584: the child updates that `pendingPrompt`'s text holds (an agent wait's result), as data. */
    promptChildDigest: PendingChildDigest | null;
    /** Issue 584: the child updates of queued prompts too large to carry them (queue.ts markCarriedWork), by the item's key. */
    queuedChildDigests: Record<string, PendingChildDigest>;
    /** 1.0.82: child status lookups put off behind queued user work (see OrchestrationInput). */
    deferredChildProbes: DeferredChildProbe[];
    pendingShutdown: PendingShutdownState | null;

    lastResponseVersion: number;
    lastCommandVersion: number;
    lastCommandId?: string;

    cancelledMessageIds: Set<string>;
    emittedCancelledMessageIds: Set<string>;
    recentClientMessageIds: string[];

    legacyPendingMessage: unknown;

    orchestrationResult: string | null;

    // ── Multi-writer attribution (security model) ────────────────
    // Distinct sender identity keys observed on sender-carrying messages.
    // Only populated when payloads carry the (optional) sender field, so
    // pre-sender histories replay identically.
    observedSenderKeys: string[];
    /** True once a non-owner sender (or a second distinct sender) appears. */
    multiWriter: boolean;
    /** Whether the [SHARED SESSION] preamble has been issued to the agent. */
    sharedPreambleSent: boolean;
    /** Owner display name learned from an owner-relation sender. */
    ownerDisplay?: string;

    // ── Session regeneration (epoch rebirth, 1.0.67) ─────────────
    /**
     * Which incarnation of the SDK transcript is live. 0 = original.
     * Carried across every continue-as-new; incremented only by the
     * regenerate flip. The turn index is NEVER reset (turn controls in the
     * CMS, stopTurn queues of older versions, turn metrics and cascade ids
     * all rely on its monotonicity).
     */
    transcriptEpoch: number;
    /**
     * One-shot: the next turn is the first of a fresh epoch and dispatches
     * as the runTurn2 activity (conditional epoch init). Cleared once that
     * turn's result is recorded.
     */
    epochStartPending: boolean;
    /** Issue 584: the resume package of an epoch that starts with an owed turn, sent until that epoch is proven. */
    epochBootstrap?: string;
    /** In-flight regeneration pipeline (cleared at the flip and on abort). */
    regen: RegenState | null;
    /** iteration at the current epoch's start (min-age gate baseline). */
    epochStartIteration: number;
    /** Epoch-ms of the last completed flip (agent cooldown baseline). */
    lastRegenAtMs: number;
    /**
     * Post-flip boundary record: set by the flip CAN, consumed by the new
     * execution's first drain, which emits session.epoch_committed + sets
     * sessions.transcript_epoch in one CMS transaction, then clears this.
     */
    pendingEpochCommit: PendingEpochCommit | null;

    // ── Durable workflow intake (1.0.83; off unless the deployment capability is on) ──
    /**
     * The intake queue and the one invocation (design
     * workflow-durable-intake.md 5.4, 5.5). Orchestration state, never KV:
     * restored from the input by createInitialState (absent is empty, an
     * invalid one fails the execution) and carried by every continue-as-new
     * (lifecycle.ts versionedContinueAsNew).
     */
    intake: IntakeState;
    /**
     * The retry marker (design 5.5, I8; reviews D-W2-1, Q-W2-7): the sent
     * invocation that rides the owed retry of its turn (ownedRetry), and no
     * other attempt. Set when an attempt that sent it decides its turn's
     * retry, consumed only by decide's dispatch of the owed retry, and
     * carried by every continue-as-new with that retry. Present exactly while
     * a sent invocation awaits its retry, and never without an owed retry.
     */
    intakeRetryInvocationId: string | null;
    /**
     * 1.0.83 (ordinary retry ownership; review Q-W2-7, decision
     * ordinary-retry-ownership-83): the owed retry of a turn that failed and
     * retries, owned apart from the pending prompt and its fields, which stay
     * the channel of ordinary follow-ups. It holds that turn's exact prompt
     * contract, its retry count and the key of its thrown attempt. Every
     * continue-as-new carries it; decide dispatches it before any unrelated
     * turn, and only that dispatch takes its count and key and the intake's
     * retry marker, which requires it.
     */
    ownedRetry: OwnedRetry | null;
    /**
     * A newly claimed item that no attempt carrying the invocation has
     * answered yet (design 5.5, one attempt per arrival; review O-W2-5): it
     * starts one turn for a parked invocation (not a gate's). Carried by
     * every continue-as-new.
     */
    intakeArrivalPending: boolean;
    /**
     * 1.0.83 (PR 270, in place): the report owed for a Workflow agent session's turn that failed for good
     * (workflow-turn-failure.ts): null when none is owed. Carried by every continue-as-new while owed.
     */
    workflowTurnFailure: WorkflowTurnFailureReport | null;
    /** Issue 584: the owed report of prompts that the session could not queue (workflow-turn-failure.ts). A later turn's success does not drop it. */
    workflowPromptLoss: WorkflowPromptLossReport | null;

    // ── Durable signals (1.0.89) ─────────────────────────────────
    /** Active `wait_for_signal` or `wait_for_any` park. */
    pendingSignalWait: PendingSignalWait | null;
    /** True while `wait_for_signal` is suspended for an interrupting turn. */
    signalWaitInterrupted: boolean;
    /** Recently accepted signal IDs for idempotency deduplication (max 128). */
    recentSignalIds: string[];
    /** Most recent `wait_for_any` race resolution outcome. */
    lastSignalRaceOutcome: SignalRaceOutcome | null;
}

/**
 * The owed retry of a failed turn (DurableSessionState.ownedRetry): the
 * turn's prompt with its bootstrap flag, required tool, cron origin, client
 * message ids, sender and attachments; its retry count; the key of its
 * thrown attempt, which the retry sends again to adopt that attempt's saved
 * turn (null when the attempt returned an error); and `fresh` for a lossy
 * handoff, whose retry never adopts (its count 0 and no key).
 *
 * Issue 513 (1.0.88): `bootstrap` is the prompt's own flag, kept by every
 * attempt of the prompt. `promptRecorded` is set once a record step confirmed
 * the record of a session's opening prompt (a bootstrap prompt with a
 * sender): the turn activity's result says so. It is absent otherwise (so the
 * owed retry of any other prompt keeps its shape), and in an input that 1.0.87 or older
 * wrote.
 *
 * Issue 584 (1.0.89): a turn of a Workflow agent state's session that a gate refused is owed too, whole (`refused`,
 * turn.ts keepRefusedTurn). Nothing of it was recorded and no model ran, so it starts again as itself: `prompt` is its
 * words and `note` its system note, kept apart so that neither is parsed again. It is due when no gate's timer is armed
 * (gateHoldsTurn). `childDigest` (a refused turn or a failed one) is the sub-agents' updates that its text holds, as data:
 * they are given back when the turn is not run because its visit is over (turn.ts, `stopped`).
 */
export interface OwnedRetry {
    prompt: string;
    bootstrap: boolean;
    requiredTool: string | null;
    cycleOrigin: "cron" | "cron_at" | null;
    clientMessageIds: string[];
    sender: MessageSender | null;
    attachments: PromptAttachmentRef[];
    retryCount: number;
    thrownTurnKey: string | null;
    fresh: boolean;
    promptRecorded?: true;
    refused?: true;
    note?: string;
    childDigest?: PendingChildDigest;
}

const OWNED_RETRY_KEYS = [
    "prompt", "bootstrap", "requiredTool", "cycleOrigin", "clientMessageIds", "sender", "attachments", "retryCount", "thrownTurnKey", "fresh",
] as const;
/** The fields an owed retry has only when they are set. */
const OWNED_RETRY_OPTIONAL_KEYS = ["promptRecorded", "refused", "note", "childDigest"] as const;

/**
 * The owed retry that `raw` (an input's `ownedRetry`) carries, checked whole:
 * absent is none; anything else that does not have its shape fails the
 * execution with the field's path. A fresh retry has count 0 and no key.
 */
export function restoreOwnedRetry(raw: unknown, path = "$.ownedRetry"): OwnedRetry | null {
    if (raw === undefined) return null;
    const set = OWNED_RETRY_OPTIONAL_KEYS.filter((key) => raw !== null && typeof raw === "object" && Object.hasOwn(raw, key));
    const value = intakeObject(raw, path, [...OWNED_RETRY_KEYS, ...set]);
    const [recorded, refused, noted, digested] = OWNED_RETRY_OPTIONAL_KEYS.map((key) => set.includes(key));
    const fail = (field: string, message: string): never => { throw new IntakeShapeError(`${path}.${field}`, message); };
    if (typeof value.prompt !== "string" || value.prompt.length === 0) fail("prompt", "is not a prompt");
    if (typeof value.bootstrap !== "boolean") fail("bootstrap", "is not a boolean");
    if (value.requiredTool !== null && (typeof value.requiredTool !== "string" || value.requiredTool.length === 0)) fail("requiredTool", "is not a tool name or null");
    if (value.cycleOrigin !== null && value.cycleOrigin !== "cron" && value.cycleOrigin !== "cron_at") fail("cycleOrigin", "is not cron, cron_at or null");
    const ids = value.clientMessageIds;
    if (!Array.isArray(ids) || validClientMessageIds(ids).length !== ids.length) fail("clientMessageIds", "is not a list of client message ids");
    let sender: MessageSender | null = null;
    if (value.sender !== null) sender = normalizeMessageSender(value.sender) ?? fail("sender", "is not a sender");
    const attachments = value.attachments;
    if (!Array.isArray(attachments) || sanitizePromptAttachmentRefs(attachments).length !== attachments.length) fail("attachments", "is not a list of attachment refs");
    const retryCount = value.retryCount;
    if (typeof retryCount !== "number" || !Number.isSafeInteger(retryCount) || retryCount < 0) fail("retryCount", "is not a count");
    const key = value.thrownTurnKey;
    const thrownTurnKey = key === null ? null : intakeId(key, `${path}.thrownTurnKey`);
    if (typeof value.fresh !== "boolean") fail("fresh", "is not a boolean");
    if (value.fresh === true && (retryCount !== 0 || thrownTurnKey !== null)) fail("fresh", "is set on a retry with a count or a key");
    if (recorded && value.promptRecorded !== true) fail("promptRecorded", "is not true");
    if (refused && value.refused !== true) fail("refused", "is not true");
    if (refused && thrownTurnKey !== null) fail("refused", "is set on a retry with a thrown attempt's key");
    if (noted && (!refused || typeof value.note !== "string" || value.note.length === 0)) fail("note", "is not the note of a refused turn");
    const childDigest = digested ? childDigestOf(value.childDigest) ?? fail("childDigest", "is not a list of child updates") : null;
    return {
        prompt: value.prompt as string, bootstrap: value.bootstrap as boolean, requiredTool: value.requiredTool as string | null,
        cycleOrigin: value.cycleOrigin as OwnedRetry["cycleOrigin"], clientMessageIds: [...(ids as string[])], sender,
        attachments: sanitizePromptAttachmentRefs(attachments), retryCount: retryCount as number, thrownTurnKey, fresh: value.fresh as boolean,
        ...(recorded ? { promptRecorded: true as const } : {}),
        ...(refused ? { refused: true as const } : {}),
        ...(noted ? { note: value.note as string } : {}),
        ...(childDigest ? { childDigest } : {}),
    };
}

/** A child digest read back from JSON (a queued prompt's, an owed retry's); null when it is none or malformed. */
export function childDigestOf(value: unknown): PendingChildDigest | null {
    if (!value || typeof value !== "object") return null;
    const digest = value as PendingChildDigest;
    return typeof digest.startedAtMs === "number" && Array.isArray(digest.updates) && digest.updates.length > 0
        && digest.updates.every(entry => entry && typeof entry === "object" && typeof entry.sessionId === "string")
        ? digest : null;
}

/** Issue 584: whether a refused turn waits for a gate: it is owed, and the gate's timer is armed. Nothing starts before it. */
// TLA+: docs/formal/workflow/continued-session/WfTurnVisit.tla Refuse, GateOpens
// TLA+: docs/formal/session-orchestration/OwnedRetry.tla GateRefuses, GateWaitEnds
export function gateHoldsTurn(state: DurableSessionState): boolean {
    return state.ownedRetry?.refused === true && timerGate(state.activeTimer) !== undefined;
}

/**
 * 1.0.83 (ordinary retry ownership; review Q-W2-7): the continue-as-new
 * overrides of a failed turn's retry, with that turn's prompt contract owned
 * (`ownedRetry`) instead of overriding the pending prompt. `retry` is what
 * 1.0.82 gives that retry (turn.ts retryContinueOverrides): the turn's
 * prompt, the bootstrap flag of a system-only turn, its required tool, cron
 * origin, client message ids, sender and attachments, its count and, for a
 * thrown turn, the thrown attempt's key. The pending prompt's own fields are
 * not read: they stay the follow-ups', and the input carries them as any
 * continue-as-new does. `fresh`, a lossy handoff's retry, has count 0 and no
 * key, so it never adopts a saved turn. `promptRecorded` (issue 513): a
 * record step confirmed the opening prompt's record. `childDigest` (issue
 * 584): the sub-agents' updates that the prompt's text holds.
 */
export function ownedRetryOverrides(retry: Partial<OrchestrationInput>, fresh = false, promptRecorded = false,
    childDigest: PendingChildDigest | null = null): Partial<OrchestrationInput> {
    const { prompt, bootstrapPrompt, requiredTool, cycleOrigin, clientMessageIds, sender, attachments, retryCount, thrownTurnKey, ...rest } = retry;
    const ownedRetry: OwnedRetry = {
        prompt: prompt ?? "", bootstrap: bootstrapPrompt === true, requiredTool: requiredTool || null, cycleOrigin: cycleOrigin ?? null,
        clientMessageIds: validClientMessageIds(clientMessageIds), sender: normalizeMessageSender(sender) ?? null,
        attachments: sanitizePromptAttachmentRefs(attachments), retryCount: fresh ? 0 : retryCount ?? 0,
        thrownTurnKey: fresh ? null : thrownTurnKey || null, fresh,
        ...(promptRecorded ? { promptRecorded: true as const } : {}),
        ...(childDigest ? { childDigest } : {}),
    };
    // Checked whole (an empty prompt fails the execution), as its continue-as-new checks it again.
    return { ...rest, ownedRetry: restoreOwnedRetry(ownedRetry) } as Partial<OrchestrationInput>;
}

/**
 * Whether `input` was written by 1.0.83 or later, whose continue-as-new
 * carries an owed retry only as `ownedRetry` (or by a session start, which
 * owes none): its source version. An input written by an older version, or
 * with no readable version, carries a turn's retry as its prompt.
 */
function writtenWithOwnedRetry(input: OrchestrationInput): boolean {
    const source = typeof input.sourceOrchestrationVersion === "string" ? input.sourceOrchestrationVersion : "";
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(source);
    if (match === null) return false;
    const [major, minor, patch] = match.slice(1).map(Number);
    return major > 1 || (major === 1 && (minor > 0 || patch >= 83));
}

/**
 * The owed retry of a continue-as-new input (restoreOwnedRetry), or, for an
 * input written by 1.0.82 or earlier (writtenWithOwnedRetry), the retry of a
 * thrown turn that it carries as its prompt: a count above 0 and the thrown
 * attempt's key, which the retry sends again to adopt that attempt's saved
 * turn. That prompt and its fields are then owned and not a pending prompt.
 * Any other such input keeps its prompt as the pending prompt, as 1.0.82
 * does: a returned error's retry has no key to adopt, and a lossy handoff's
 * (count 0) never adopts.
 */
function ownedRetryOfInput(input: OrchestrationInput): OwnedRetry | null {
    const carried = (input as IntakeCarryingInput).ownedRetry;
    if (carried !== undefined) return restoreOwnedRetry(carried);
    if (writtenWithOwnedRetry(input) || !input.prompt || !((input.retryCount ?? 0) > 0)) return null;
    if (typeof input.thrownTurnKey !== "string" || input.thrownTurnKey === "") return null;
    return {
        prompt: input.prompt, bootstrap: input.bootstrapPrompt === true, requiredTool: input.requiredTool || null,
        cycleOrigin: input.cycleOrigin ?? null, clientMessageIds: validClientMessageIds(input.clientMessageIds),
        sender: normalizeMessageSender(input.sender) ?? null, attachments: sanitizePromptAttachmentRefs(input.attachments),
        retryCount: input.retryCount ?? 0, thrownTurnKey: input.thrownTurnKey, fresh: false,
    };
}


/** Immutable per-execution configuration derived from the orchestration input. */
export interface DurableSessionOptions {
    idleTimeout: number;
    inputGracePeriod: number;
    isSystem: boolean;
    parentSessionId?: string;
    nestingLevel: number;
    baseSystemMessage?: string | { mode: "append" | "replace"; content: string };
}

/** Single object passed through every orchestration helper. */
/**
 * 1.0.82: a timer that drain released for queued work, with what it changed,
 * so that it can be armed again when no turn runs (a cancelled prompt, a stale
 * timer item). See settleQueuedWorkAfterDecide in queue.ts.
 */
export interface ReleasedTimerRecord {
    timer: ActiveTimer;
    priorInterruptedWait: InterruptedWaitTimer | null;
    priorInterruptedCron: InterruptedCronTimer | null;
    savedInterruptedWait?: InterruptedWaitTimer;
    savedInterruptedCron?: InterruptedCronTimer;
    waitingForAgentIds: string[] | null;
}

/** What a turn attempt starts with: its words, its system note apart from them, and its envelope (turn.ts processPrompt). */
export interface TurnAttempt {
    prompt: string;
    note?: string;
    bootstrap: boolean;
    requiredTool?: string;
    cycleOrigin?: "cron" | "cron_at";
    clientMessageIds?: string[];
    sender?: MessageSender;
    attachments?: PromptAttachmentRef[];
    retryCount: number;
    promptRecorded: boolean;
    childDigest: PendingChildDigest | null;
}

export interface DurableSessionRuntime {
    ctx: any;
    input: OrchestrationInput;
    versions: { currentVersion: string; latestVersion: string };
    manager: any;
    /** Mutable: reassigned when affinity rotates on hydrate/dehydrate. */
    session: any;
    state: DurableSessionState;
    options: DurableSessionOptions;
    /**
     * 1.0.82: set by drain when it releases a timer for queued work, settled
     * after decide (and before a regeneration stage) by
     * settleQueuedWorkAfterDecide. Lives within one execution; continue-as-new
     * never carries it.
     */
    releasedForQueuedWork?: ReleasedTimerRecord;
    /**
     * 1.0.82: how many turns processPrompt has started in this execution,
     * whatever their outcome (completed, gate-refused, error, thrown). The
     * settlement uses it to tell "a turn was attempted" from "no turn ran".
     */
    turnsStarted?: number;
    /**
     * 1.0.83 (design 5.5): what started the turn attempt about to run, set
     * just before processPrompt and taken by its first step
     * (intake-wiring.ts intakeBeforeAttempt); "other" when unset.
     */
    intakeStimulus?: IntakeStimulus;
    /**
     * 1.0.83 (ordinary retry ownership; reviews D-W2-1, Q-W2-7): set only by
     * decide's dispatch of the owed retry (state.ownedRetry), which it clears,
     * and taken by that attempt's first step (intake-wiring.ts
     * intakeBeforeAttempt): the retry's count and thrown-turn key. Only that
     * attempt runs with them, sends that key again and takes the intake's
     * retry marker; every other attempt sends no earlier key.
     */
    ownedRetryAttempt?: { retryCount: number; thrownTurnKey: string | null };
    /**
     * Issue 584: the sub-agents' updates that whoever starts the next turn put into its text, as data. Set right before
     * processPrompt, which takes it.
     */
    turnChildDigest?: PendingChildDigest | null;
    /** Issue 584: what the turn attempt in flight started with (processPrompt), so that a gate's refusal can keep it whole. */
    turnAttempt?: TurnAttempt;
    /** 1.0.83 (design 5.5): the attempt in flight that carries the invocation, and what it reported so far; null when it carries none. */
    intakeAttempt?: { invocationId: string; dispatch: IntakeAttemptDispatch | null } | null;
    /** 1.0.89: set by drain() when MAX_DRAIN_PER_TURN was hit during a signal wait, so decide() re-drains for queued Stop/cancel first. */
    signalDrainPending?: boolean;
}

// ─── Constants ──────────────────────────────────────────────

export const INTERNAL_SYSTEM_TURN_PROMPT =
    "Internal orchestration wake-up. The user did not send a new message. Continue with the latest system instructions.";

/**
 * Session workspaces: how long to wait before the next attempt after a failed
 * attach or path check: 30 s, 2 min, 5 min, then every 15 min, or the
 * provider's retryAfterMs when larger (docs/proposals/session-workspaces.md 4.7).
 */
export const WORKSPACE_RETRY_SCHEDULE_SECONDS = [30, 120, 300, 900];

/**
 * The prompt a workspace retry wakes with. It is [SYSTEM:] traffic, so it is
 * never stashed as a user message; when prompts are held, the activity runs
 * them instead of this text.
 */
export const WORKSPACE_RETRY_WAKE_PROMPT =
    "[SYSTEM: Retrying the workspace that held this session. The user did not send a new message. Continue with your task.]";

/** The system-only turn after the agent's set_session_workspace; the worker adds the changed-cwd note. */
export const WORKSPACE_CHANGED_CONTINUE_PROMPT =
    "[SYSTEM: The working directory changed at your request. Continue your task in the new working directory.]";

/**
 * 1.0.80: the prompt a budget wait's own timer wakes with. Before 1.0.80 it
 * woke with "The N second wait is now complete. Continue with your task.",
 * which the stash recorded as a queued USER message whenever the gate still
 * refused (test F11).
 */
export const BUDGET_TIMER_WAKE_PROMPT =
    "[SYSTEM: Checking again whether the budget that paused this session allows a turn. The user did not send a new message. Continue with your task.]";

/**
 * Session workspaces: how long the orchestration waits for releaseWorkspace
 * before it releases affinity anyway. Under the 15 s retry floor.
 */
export const WORKSPACE_RELEASE_CAP_MS = 10_000;

/** How a note names a workspace: its root and folder, or the default working directory. */
export function describeWorkspace(workspace: { root: string; folder?: string } | null | undefined): string {
    if (!workspace) return "the default working directory";
    return workspace.folder ? `root "${workspace.root}", folder "${workspace.folder}"` : `root "${workspace.root}"`;
}

/** The changed-cwd note the next turn gets after a workspace set or clear. */
export function workspaceChangedNote(
    from: { root: string; folder?: string } | null | undefined,
    to: { root: string; folder?: string } | null | undefined,
    path?: string | null,
): string {
    return `The working directory changed from ${describeWorkspace(from)} to ${describeWorkspace(to)}${path ? ` (${path})` : ""}.`;
}

/**
 * The note the next turn gets when extra folders changed (section 4.10):
 * added, moved or removed, with the paths when known. undefined when the
 * folders stayed the same.
 */
export function extraFoldersChangedNote(
    from: { extra?: Record<string, { root: string; folder?: string }> } | null | undefined,
    to: { extra?: Record<string, { root: string; folder?: string }> } | null | undefined,
    paths?: Record<string, string> | null,
): string | undefined {
    const before = from?.extra ?? {};
    const after = to?.extra ?? {};
    const own = (map: Record<string, { root: string; folder?: string }>, name: string) =>
        (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : undefined);
    const parts: string[] = [];
    for (const name of Object.keys(after).sort()) {
        const next = after[name];
        const old = own(before, name);
        if (old && old.root === next.root && (old.folder ?? "") === (next.folder ?? "")) continue;
        const at = paths?.[name] ? `, at ${paths[name]}` : "";
        parts.push(`${old ? "moved" : "added"} "${name}" (${describeWorkspace(next)}${at})`);
    }
    for (const name of Object.keys(before).sort()) {
        if (!own(after, name)) parts.push(`removed "${name}"`);
    }
    return parts.length > 0 ? `Your extra folders changed: ${parts.join("; ")}.` : undefined;
}

/** The gate behind a wait result, a timer or an interrupted wait. `budget: true` is the pre-1.0.80 spelling. */
export function timerGate(value: { gate?: unknown; budget?: unknown } | null | undefined): "budget" | "workspace" | undefined {
    if (!value) return undefined;
    if (value.gate === "workspace") return "workspace";
    if (value.gate === "budget" || value.budget === true) return "budget";
    return undefined;
}

/** Milliseconds before the next workspace attempt. */
export function workspaceRetryDelayMs(step: number, retryAfterMs: unknown, scheduleMs?: number[]): number {
    const index = Math.max(0, Math.floor(step));
    const schedule = Array.isArray(scheduleMs) && scheduleMs.length > 0
        ? scheduleMs
        : WORKSPACE_RETRY_SCHEDULE_SECONDS.map((seconds) => seconds * 1000);
    const base = Number(schedule[Math.min(index, schedule.length - 1)]) || 0;
    const provider = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;
    return Math.max(base, provider);
}

export const MAX_RETRIES = 3;
// Kept as a literal (not imported from child-budget.ts) so freezing 1.0.88 pins its replay-sensitive cap;
// parity with WORKFLOW_CHILD_BUDGET_MAX is asserted in test/unit/spawn-agent-child-budget.test.mjs.
export const MAX_SUB_AGENTS = 100;
export const MAX_NESTING_LEVEL = 2;
export const CHILD_UPDATE_BATCH_MS = 30_000;

/**
 * How long a parent buffers child updates before it wakes for them, scaled
 * with fan-out. A parent with two children keeps the 30-second window; one
 * with twenty buffers for five minutes. Furiosa on chk (20+ children) woke
 * three times in two minutes on child updates and made no tool call each
 * time, ~687K input tokens per wake-up. Pure in its inputs, so replay is
 * deterministic: `subAgentCount` comes from replayed state.
 */
export const CHILD_UPDATE_BATCH_MAX_MS = 300_000;
export function childUpdateBatchMs(subAgentCount: number): number {
    const n = Number.isFinite(subAgentCount) && subAgentCount > 0 ? Math.floor(subAgentCount) : 0;
    return Math.min(CHILD_UPDATE_BATCH_MAX_MS, Math.max(CHILD_UPDATE_BATCH_MS, 15_000 * n));
}

/**
 * If the parent's own timer will fire within this window, a buffered child
 * digest waits for that wake-up instead of causing one of its own. The
 * digest rides into the timer turn's prompt (processTimer flushes it).
 */
export const CHILD_DIGEST_COALESCE_MS = 60_000;
export const SHUTDOWN_TIMEOUT_MS = 60_000;
export const SHUTDOWN_POLL_INTERVAL_MS = 5_000;

export const FIRST_SUMMARIZE_DELAY = 60_000;
export const REPEAT_SUMMARIZE_DELAY = 300_000;

export const FIFO_BUCKET_COUNT = 20;
export const MAX_BUCKET_BYTES = 14 * 1024;
/**
 * 1.0.82 (issue 192, defect E): the largest item the FIFO stores, in UTF-8
 * bytes of its bucket value. The runtime fails the whole orchestration on a
 * KV value above duroxide's MAX_KV_VALUE_BYTES (64 KiB), and an item larger
 * than MAX_BUCKET_BYTES is stored in a bucket of its own. An item above this
 * cap is not stored; it is reported like an overflow (R8). Kept below the
 * runtime limit with room to spare; a test checks the two against each other.
 */
export const MAX_FIFO_ITEM_BYTES = 60 * 1024;
export const MAX_DRAIN_PER_TURN = 50;
export const MAX_PREDISPATCH_SWEEP = 50;
export const MAX_ITERATIONS_PER_EXECUTION = 10;
export const MAX_HISTORY_SIZE_BEFORE_CONTINUE_AS_NEW_BYTES = 800 * 1024;
export const HISTORY_SIZE_CHECK_INTERVAL_ITERATIONS = 3;
export const NON_BLOCKING_TIMER_MS = 10;
export const PREDISPATCH_CANCEL_SWEEP_MS = 100;
export const RECENT_CLIENT_MESSAGE_ID_LIMIT = 20;

// ─── Initial state construction ─────────────────────────────

function clonePendingChildDigest(input: OrchestrationInput["pendingChildDigest"]): PendingChildDigest | null {
    if (!input) return null;
    return {
        startedAtMs: input.startedAtMs,
        ...(input.ready ? { ready: true } : {}),
        updates: [...(input.updates || [])],
    };
}

function clonePendingShutdown(input: OrchestrationInput["pendingShutdown"]): PendingShutdownState | null {
    if (!input) return null;
    return {
        ...input,
        targetAgentIds: [...(input.targetAgentIds || [])],
    };
}

export function normalizeRecentClientMessageIds(value: unknown, limit = RECENT_CLIENT_MESSAGE_ID_LIMIT): string[] {
    if (!Array.isArray(value)) return [];
    const ids: string[] = [];
    for (const raw of value) {
        if (typeof raw !== "string" || !raw || ids.includes(raw)) continue;
        ids.push(raw);
    }
    return ids.slice(-limit);
}

/** 1.0.81: cancelled ids kept while their prompt has not been dropped (oldest evicted first). */
export const CANCELLED_MESSAGE_ID_LIMIT = 200;

/** Add cancelled or converted ids; past the limit the oldest is evicted. */
export function addCancelledMessageIds(state: DurableSessionState, ids: string[]): void {
    for (const id of ids) {
        if (!id || state.cancelledMessageIds.has(id)) continue;
        state.cancelledMessageIds.add(id);
        if (state.cancelledMessageIds.size > CANCELLED_MESSAGE_ID_LIMIT) {
            state.cancelledMessageIds.delete(state.cancelledMessageIds.values().next().value as string);
        }
    }
}

export function touchRecentClientMessageIds(state: DurableSessionState, ids: string[]): void {
    const validIds = ids.filter((id, index) => Boolean(id) && ids.indexOf(id) === index);
    if (validIds.length === 0) return;
    const touched = new Set(validIds);
    state.recentClientMessageIds = state.recentClientMessageIds.filter((id) => !touched.has(id));
    state.recentClientMessageIds.push(...validIds);
    state.recentClientMessageIds = state.recentClientMessageIds.slice(-RECENT_CLIENT_MESSAGE_ID_LIMIT);
}

export function createInitialState(input: OrchestrationInput, options: DurableSessionOptions): DurableSessionState {
    const config = { ...input.config };
    if (input.taskContext) {
        const base = typeof options.baseSystemMessage === "string"
            ? options.baseSystemMessage ?? ""
            : (options.baseSystemMessage as any)?.content ?? "";
        config.systemMessage = base + (base ? "\n\n" : "") +
            "[RECURRING TASK]\n" +
            "Original user request (always remember, even if conversation history is truncated):\n\"" +
            input.taskContext + "\"";
    }
    if (input.agentId) {
        config.agentIdentity = input.agentId;
    }
    // 1.0.83: the carried intake state, and the retry marker and the arrival flag checked against it.
    const intake = restoreIntakeState((input as IntakeCarryingInput).intake);
    const intakeRetryInvocationId = restoreIntakeRetryInvocationId((input as IntakeCarryingInput).intakeRetryInvocationId, intake);
    // 1.0.83 (ordinary retry ownership): the owed retry, apart from the pending prompt; the intake's marker requires it.
    const ownedRetry = ownedRetryOfInput(input);
    if (intakeRetryInvocationId !== null && ownedRetry === null) {
        throw new IntakeShapeError("$.ownedRetry", `is missing while invocation ${intakeRetryInvocationId} awaits its turn's retry`);
    }
    // An input of 1.0.82 or earlier whose prompt is a thrown turn's retry: that prompt and its fields are owned, not pending.
    const legacyRetry = ownedRetry !== null && (input as IntakeCarryingInput).ownedRetry === undefined;
    const pendingPrompt = legacyRetry ? undefined : input.prompt;

    return {
        config,
        affinityKey: input.affinityKey ?? input.sessionId,

        iteration: input.iteration ?? 0,
        loopIteration: 0,
        retryCount: input.retryCount ?? 0,

        needsHydration: input.needsHydration ?? false,
        snapshotVersion: input.snapshotVersion ?? 0,
        preserveAffinityOnHydrate: input.preserveAffinityOnHydrate ?? false,
        blobEnabled: input.blobEnabled ?? false,
        pendingRehydrationMessage: input.rehydrationMessage,

        pendingPrompt,
        pendingAttachments: legacyRetry ? [] : sanitizePromptAttachmentRefs(input.attachments),
        pendingClientMessageIds: pendingPrompt && validClientMessageIds(input.clientMessageIds).length > 0
            ? validClientMessageIds(input.clientMessageIds)
            : undefined,
        pendingSender: pendingPrompt ? normalizeMessageSender(input.sender) : undefined,
        pendingRequiredTool: legacyRetry ? undefined : input.requiredTool,
        pendingSystemPrompt: input.systemPrompt,
        runtimeModelNotice: input.runtimeModelNotice,
        blockedError: input.blockedError ? { ...input.blockedError } : undefined,
        pendingCycleOrigin: legacyRetry ? undefined : input.cycleOrigin,
        bootstrapPrompt: legacyRetry ? false : input.bootstrapPrompt ?? false,

        pendingToolActions: input.pendingToolActions ? [...input.pendingToolActions] : [],
        subAgents: input.subAgents ? [...input.subAgents] : [],
        reportedFirstCompletionToParent: Boolean(input.reportedFirstCompletionToParent),

        taskContext: input.taskContext,
        cronSchedule: input.cronSchedule ? { ...input.cronSchedule } : undefined,
        cronAtSchedule: input.cronAtSchedule ? { ...input.cronAtSchedule } : undefined,
        nextSummarizeAt: input.nextSummarizeAt ?? 0,

        contextUsage: cloneContextUsage(input.contextUsage),

        activeTimer: null,
        pendingInputQuestion: input.pendingInputQuestion ?? null,
        waitingForAgentIds: input.waitingForAgentIds ?? null,
        interruptedWaitTimer: input.interruptedWaitTimer ?? null,
        budgetStash: input.budgetStash ?? null,
        carriedSteers: input.carriedSteers ? [...input.carriedSteers] : [],
        // 1.0.83: the key of a thrown attempt lives in the owed retry (ownedRetry), which its dispatch takes; no other turn reuses one.
        thrownTurnKey: null,
        interruptedCronTimer: input.interruptedCronTimer ?? null,

        workspaceRevision: typeof input.workspaceRevision === "number" && input.workspaceRevision > 0 ? input.workspaceRevision : 0,
        workspaceStatus: input.workspaceStatus ? { ...input.workspaceStatus } : null,
        workspaceNotice: typeof input.workspaceNotice === "string" && input.workspaceNotice ? input.workspaceNotice : undefined,
        workspaceHeldNote: typeof input.workspaceHeldNote === "string" && input.workspaceHeldNote ? input.workspaceHeldNote : undefined,
        workspaceReleasePending: input.workspaceReleasePending === true,
        workspaceRetry: input.workspaceRetry
            ? { step: input.workspaceRetry.step ?? 0, failures: { ...(input.workspaceRetry.failures ?? { workerNodeId: "", count: 0 }) } }
            : null,
        workspaceRetryScheduleMs: Array.isArray(input.workspaceRetryScheduleMs) && input.workspaceRetryScheduleMs.length > 0
            ? [...input.workspaceRetryScheduleMs]
            : undefined,
        pendingChildDigest: clonePendingChildDigest(input.pendingChildDigest),
        returnedChildDigest: childDigestOf(input.returnedChildDigest),
        promptChildDigest: childDigestOf(input.promptChildDigest),
        queuedChildDigests: Object.fromEntries(Object.entries(input.queuedChildDigests ?? {}).flatMap(([key, value]) => {
            const digest = childDigestOf(value);
            return digest ? [[key, digest]] : [];
        })),
        deferredChildProbes: Array.isArray(input.deferredChildProbes)
            ? input.deferredChildProbes
                .filter((entry) => entry && typeof entry.sessionId === "string" && typeof entry.updateType === "string")
                .map((entry) => ({ ...entry }))
            : [],
        pendingShutdown: clonePendingShutdown(input.pendingShutdown),

        lastResponseVersion: 0,
        lastCommandVersion: 0,
        lastCommandId: undefined,

        cancelledMessageIds: new Set<string>(normalizeRecentClientMessageIds(input.cancelledMessageIds, CANCELLED_MESSAGE_ID_LIMIT)),
        emittedCancelledMessageIds: new Set<string>(),
        recentClientMessageIds: normalizeRecentClientMessageIds(input.recentClientMessageIds),

        legacyPendingMessage: undefined,

        orchestrationResult: null,

        // Multi-writer attribution: carried across continue-as-new so a
        // shared session keeps its attribution posture (fields absent on
        // legacy CAN inputs normalize to single-writer defaults).
        observedSenderKeys: Array.isArray((input as any).observedSenderKeys) ? [...(input as any).observedSenderKeys] : [],
        multiWriter: (input as any).multiWriter === true,
        sharedPreambleSent: (input as any).sharedPreambleSent === true,
        ownerDisplay: typeof (input as any).ownerDisplay === "string" ? (input as any).ownerDisplay : undefined,

        // Session regeneration (1.0.67): epoch 0 when absent — every
        // pre-regen chain migrates in as the legacy epoch, zero migration.
        transcriptEpoch: typeof input.transcriptEpoch === "number" && Number.isFinite(input.transcriptEpoch)
            ? input.transcriptEpoch
            : 0,
        epochStartPending: input.epochStartPending === true,
        epochBootstrap: typeof input.epochBootstrap === "string" && input.epochBootstrap ? input.epochBootstrap : undefined,
        regen: input.regen ? { ...input.regen } : null,
        epochStartIteration: typeof input.epochStartIteration === "number" ? input.epochStartIteration : 0,
        lastRegenAtMs: typeof input.lastRegenAtMs === "number" ? input.lastRegenAtMs : 0,
        pendingEpochCommit: input.pendingEpochCommit ? { ...input.pendingEpochCommit } : null,

        intake,
        intakeRetryInvocationId,
        ownedRetry,
        intakeArrivalPending: restoreIntakeArrivalPending((input as IntakeCarryingInput).intakeArrivalPending),
        workflowTurnFailure: restoreWorkflowTurnFailure((input as { workflowTurnFailure?: unknown }).workflowTurnFailure),
        workflowPromptLoss: restoreWorkflowPromptLoss((input as { workflowPromptLoss?: unknown }).workflowPromptLoss),

        pendingSignalWait: input.pendingSignalWait
            ? { ...input.pendingSignalWait, names: [...input.pendingSignalWait.names] }
            : null,
        signalWaitInterrupted: input.signalWaitInterrupted === true,
        recentSignalIds: normalizeRecentClientMessageIds(input.recentSignalIds, SIGNAL_DEDUP_LIMIT),
        lastSignalRaceOutcome: input.lastSignalRaceOutcome
            ? { ...input.lastSignalRaceOutcome, losers: { ...input.lastSignalRaceOutcome.losers } }
            : null,
    };
}

export function deriveOptions(input: OrchestrationInput): DurableSessionOptions {
    return {
        // Lifecycle protocol: the idle timer is the affinity HOLD WINDOW —
        // its fire releases the worker (GUID rotation), it no longer
        // dehydrates. 30 minutes, not 60 seconds. Legacy executions CAN in
        // with an explicit 60 (the old system default, threaded through
        // every historical CAN input) — treat that sentinel as unset so
        // migrated sessions actually get the hold window.
        // (dehydrateThreshold / checkpointInterval inputs are accepted but
        // meaningless here: turns commit inside the runTurn activity and
        // waits never dehydrate — the fields live on only for ≤1.0.56.)
        idleTimeout: input.idleTimeout == null || input.idleTimeout === 60
            ? 1_800
            : input.idleTimeout,
        inputGracePeriod: input.inputGracePeriod ?? 30,
        isSystem: input.isSystem ?? false,
        parentSessionId: input.parentSessionId
            ?? (input.parentOrchId ? input.parentOrchId.replace(/^session-/, "") : undefined),
        nestingLevel: input.nestingLevel ?? 0,
        baseSystemMessage: input.baseSystemMessage ?? input.config?.systemMessage,
    };
}
