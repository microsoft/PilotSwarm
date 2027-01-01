import type { Tool, SessionConfig } from "@github/copilot-sdk";
import type { SessionHooks as CopilotV2SessionHooks } from "@microsoft/copilot-sdk";
import type { CopilotSdkVersion } from "./copilot-sdk-version.js";
import type { FeatureOwner } from "./feature-flags.js";
import type { SessionStateStore } from "./session-store.js";
import type { ReasoningEffort, ContextTier } from "./model-providers.js";
import type { EmbeddingEndpointConfig } from "./facts-store.js";
import type { StorageConfig } from "./storage-config.js";
import type { ManagementOps } from "./web/generated-op-methods.js";
import type {
    ToolsSandboxProvider,
    WorkspaceSandboxDescribeRequest,
    WorkspaceSandboxDescribeResult,
    WorkspaceSandboxReleaseRequest,
    WorkspaceSandboxReleaseResult,
    WorkspaceSandboxRetainRequest,
    WorkspaceSandboxRetainResult,
} from "./tools-sandbox.js";

type ReadWorkflowParams = Parameters<ManagementOps["readWorkflow"]>[0];
/**
 * Workflow readWorkflow's options: the operation's declared parameters (protocol.js, through the generated
 * surface) other than the session id, which is the call's own argument. An absent or null option is left out; any
 * other value reaches the server's checks as it is.
 */
export type WorkflowReadOptions = { [K in Exclude<keyof ReadWorkflowParams, "sessionId">]?: ReadWorkflowParams[K] | null };

export const SESSION_STATE_MISSING_PREFIX = "SESSION_STATE_MISSING:";
/**
 * Workflow intake (runTurnV5): a run that ended before its request
 * was sent, with nothing sent: a Stop's abort, a forced settle or the
 * activity's cancellation while it awaited its admission, or an activity
 * cancelled before the run started.
 */
export const INTAKE_ENDED_BEFORE_SEND_MESSAGE = "The turn ended before its request was sent.";

/** Runtime implementation behind a session. Omitted persisted values are agent sessions. */
export type SessionKind = "agent" | "workflow";

// ─── Turn Result ─────────────────────────────────────────────────
// What ManagedSession.runTurn() returns to the orchestration.

export type CycleReportStatus = "quiet" | "material" | "blocked";

export interface CycleReport {
    status: CycleReportStatus;
    summary?: string;
    deltas?: string[];
}

export type TurnAction =
    | { type: "completed"; content: string; forceContinuePrompt?: string; events?: CapturedEvent[] }
    | { type: "wait"; seconds: number; reason: string; preserveWorkerAffinity?: boolean; material?: boolean; content?: string; events?: CapturedEvent[] }
    | { type: "signal_wait"; mode: import("./session-signals.js").SignalWaitMode; action: "wait" | "cancel"; names?: string[]; timeoutSeconds?: number; reason?: string; content?: string; events?: CapturedEvent[] }
    | { type: "cron"; action: "set"; intervalSeconds: number; reason: string; events?: CapturedEvent[] }
    | { type: "cron"; action: "cancel"; events?: CapturedEvent[] }
    | { type: "cron_at"; action: "set"; schedule: import("./cron-at.js").CronAtSchedule; events?: CapturedEvent[] }
    | { type: "cron_at"; action: "cancel"; events?: CapturedEvent[] }
    | { type: "input_required"; question: string; choices?: string[]; allowFreeform?: boolean; events?: CapturedEvent[] }
    | { type: "spawn_agent"; task: string; model?: string; reasoningEffort?: ReasoningEffort; contextTier?: ContextTier; systemMessage?: string | { mode: "append" | "replace"; content: string }; toolNames?: string[]; grant?: import("./tool-grant.js").CapabilityToolGrant; tools?: import("./tool-grant.js").ToolCeiling; agentName?: string; /** Historical spawn selector, retained only to deserialize frozen orchestration histories. New requests reject it. */ requiredTool?: string; title?: string; lockTitle?: boolean; contract?: Record<string, unknown>; content?: string; events?: CapturedEvent[]; /** Session workspaces: omitted inherits; null keeps default folders; "none" clears record and defaults. */ workspace?: SessionWorkspaceSelection; workspaceInherited?: boolean }
    | { type: "message_agent"; agentId: string; message: string; contractPatch?: Record<string, unknown>; events?: CapturedEvent[] }
    | { type: "check_agents"; events?: CapturedEvent[] }
    | { type: "wait_for_agents"; agentIds: string[]; events?: CapturedEvent[] }
    | { type: "list_sessions"; includeSystem?: boolean; ownerQuery?: string; ownerKind?: string; query?: string; sessionId?: string; agentId?: string; state?: string; parentSessionId?: string; groupId?: string; includeChildren?: boolean; updatedSince?: string; limit?: number; events?: CapturedEvent[] }
    | { type: "complete_agent"; agentId: string; result?: Record<string, unknown>; events?: CapturedEvent[] }
    | { type: "cancel_agent"; agentId: string; reason?: string; partialResult?: Record<string, unknown>; events?: CapturedEvent[] }
    | { type: "delete_agent"; agentId: string; reason?: string; events?: CapturedEvent[] }
    // Session workspaces (1.0.80): the agent's set_session_workspace, applied by
    // the orchestration after the turn. `workspace: null` clears.
    | { type: "set_workspace"; workspace: SessionWorkspace | null; path?: string | null; extraPaths?: Record<string, string>; events?: CapturedEvent[] }
    // Session workspaces (1.0.80): a change to the extra folders only. It does
    // not end the turn; the orchestration merges `extra` into the stored
    // record after the turn (a null entry removes that folder). `path` is the
    // working folder's path, `extraPaths` the new folders' paths.
    | { type: "set_workspace_extra"; extra: Record<string, SessionWorkspaceExtra | null>; path?: string | null; extraPaths?: Record<string, string>; events?: CapturedEvent[] };

type QueuedTurnActionCarrier = {
    queuedActions?: TurnAction[];
};

/**
 * Session lifecycle protocol (1.0.57+): the runTurn activity commits the
 * post-turn snapshot inside the activity and reports the new store version
 * on its result. Older orchestration versions ignore the field.
 */
type SnapshotCommitCarrier = {
    snapshotVersion?: number;
};

/**
 * Session workspaces (1.0.80): set on every result of a turn that got past
 * the workspace check. For a session with a workspace, the orchestration
 * clears held prompts and marks the workspace available only on such a
 * result. An error returned before the check (a failed budget query, a lock
 * timeout) delivered nothing and says nothing about the folder.
 */
type WorkspaceAttachCarrier = {
    workspaceAttached?: boolean;
};

/**
 * Session turn control (1.0.81, runTurnV4): steers accepted for this turn but
 * not delivered in it. The orchestration carries them into the next turn.
 */
type LateSteersCarrier = {
    lateSteers?: LateSteer[];
    /**
     * Queued messages that this turn's delivered converted steers replaced
     * (migration 0083). The orchestration drops them; they never run as
     * their own turn.
     */
    replacedClientMessageIds?: string[];
};

/**
 * Session turn control: the last steer of this turn that the saved
 * conversation provably holds. Saved with the turn only when not 0.
 */
type ControlCursorCarrier = {
    controlCursor?: { turn: number; cursor: number };
    /**
     * A continued workflow session's turn: the visit fence it read at turn start, saved with the result so a turn end from
     * the saved result fences with the same visit (review O-L1; savedTurnVisitFence).
     */
    turnVisitFence?: { turn: number; visit: string | null };
};

/**
 * Session turn control: set when the carried steers of the activity input
 * were used by this turn: folded into a prompt that reached the model run,
 * returned from an already-saved attempt, or disposed by a turn that ended
 * stopped (D6). Never set on a gate return, an error returned before the
 * model ran, a returned error that will be retried, or a throw.
 */
type CarriedSteersConsumedCarrier = {
    carriedSteersConsumed?: true;
};

/**
 * Workflow intake (1.0.83, runTurnV5; design workflow-durable-intake.md
 * 5.5, exposure protocol revision 2; durable intake is off unless the
 * deployment capability is on): the
 * dispatch witness of the attempt that carried an invocation, on every
 * result of that attempt. `sent` is true only once the model request that
 * included its items, after the store admitted them, was about to be issued
 * by the run whose result this is. A saved result that a later attempt
 * adopts keeps the witness it was saved with, or none, which the
 * orchestration reads as possibly sent. `exposed` (only with `sent: false`)
 * says the items were possibly seen by another request of the same attempt,
 * though not by the run whose result this is: added to an adopted witness of
 * the same invocation by an attempt that lost a racing commit after its own
 * request had included the items (the winner's response stands; review
 * W2-WIT4), or given to a run's result when an earlier run of the same
 * attempt (before a recovery) had included them (review of c1bda7a2, W1).
 * `refused` (only with `sent: false`) says the store refused the items to
 * the run whose result this is, which ran without them: `exposed`, they
 * were possibly seen under another attempt; `settled`, the invocation had
 * ended or an item was cancelled, which is never evidence of exposure.
 */
export interface IntakeDispatchWitness {
    invocationId: string;
    sent: boolean;
    exposed?: true;
    refused?: "exposed" | "settled";
}

type IntakeDispatchCarrier = {
    intakeDispatch?: IntakeDispatchWitness;
};

/**
 * Issue 513 (orchestration 1.0.88): the record of the session's opening prompt exists. Only an attempt of an opening
 * prompt (a bootstrap prompt with a sender) sets it, and only on a result after which that prompt gets another
 * attempt or is held: an error result and a gate's wait. It is true when a record step confirmed the record: an
 * earlier one (the input said so), this attempt's turn start, or, for an attempt that ended before its turn start, a
 * turn start of this turn index that the session row shows. An attempt that returned before any record step does not
 * set it.
 */
type PromptRecordedCarrier = {
    promptRecorded?: true;
};

export type TurnResult = TurnResultVariant & SnapshotCommitCarrier & WorkspaceAttachCarrier
    & LateSteersCarrier & ControlCursorCarrier & CarriedSteersConsumedCarrier & IntakeDispatchCarrier
    & PromptRecordedCarrier;

type TurnResultVariant =
    | ({ type: "completed"; content: string; forceContinuePrompt?: string; events?: CapturedEvent[]; cycleReport?: CycleReport; notRun?: true; ranBefore?: true } & QueuedTurnActionCarrier)
    // `budget` marks a wait the PROVIDER BUDGET gate created rather than one
    // the agent asked for. The difference matters exactly once: an
    // interrupted wait is normally re-armed after the turn that interrupted
    // it, but a budget pause must not be — that turn already re-asked the
    // gate and got a fresh answer, so re-arming would put a session that was
    // just released straight back to sleep.
    // `gate` (1.0.80+) names the gate that created the wait. Budget waits
    // keep `budget: true` as well, so frozen 1.0.79 still reads them. A
    // workspace wait carries the failure `code`, the `workerNodeId` that
    // failed, and the provider's `retryAfterMs`; the orchestration picks the
    // wait length, and `seconds` is only a fallback for older handlers.
    | ({ type: "wait"; seconds: number; reason: string; preserveWorkerAffinity?: boolean; material?: boolean; budget?: boolean; gate?: "budget" | "workspace"; code?: string; workerNodeId?: string; retryAfterMs?: number; content?: string; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "signal_wait"; mode: import("./session-signals.js").SignalWaitMode; action: "wait" | "cancel"; names?: string[]; timeoutSeconds?: number; reason?: string; content?: string; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "cron"; action: "set"; intervalSeconds: number; reason: string; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "cron"; action: "cancel"; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "cron_at"; action: "set"; schedule: import("./cron-at.js").CronAtSchedule; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "cron_at"; action: "cancel"; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "input_required"; question: string; choices?: string[]; allowFreeform?: boolean; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "spawn_agent"; task: string; model?: string; reasoningEffort?: ReasoningEffort; contextTier?: ContextTier; systemMessage?: string | { mode: "append" | "replace"; content: string }; toolNames?: string[]; grant?: import("./tool-grant.js").CapabilityToolGrant; tools?: import("./tool-grant.js").ToolCeiling; agentName?: string; /** Historical spawn selector, retained only to deserialize frozen orchestration histories. New requests reject it. */ requiredTool?: string; title?: string; lockTitle?: boolean; contract?: Record<string, unknown>; content?: string; events?: CapturedEvent[]; /** Session workspaces: omitted inherits; null keeps default folders; "none" clears record and defaults. */ workspace?: SessionWorkspaceSelection; workspaceInherited?: boolean } & QueuedTurnActionCarrier)
    | ({ type: "message_agent"; agentId: string; message: string; contractPatch?: Record<string, unknown>; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "check_agents"; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "wait_for_agents"; agentIds: string[]; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "list_sessions"; includeSystem?: boolean; ownerQuery?: string; ownerKind?: string; query?: string; sessionId?: string; agentId?: string; state?: string; parentSessionId?: string; groupId?: string; includeChildren?: boolean; updatedSince?: string; limit?: number; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "complete_agent"; agentId: string; result?: Record<string, unknown>; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "cancel_agent"; agentId: string; reason?: string; partialResult?: Record<string, unknown>; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "delete_agent"; agentId: string; reason?: string; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "set_workspace"; workspace: SessionWorkspace | null; path?: string | null; extraPaths?: Record<string, string>; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | ({ type: "set_workspace_extra"; extra: Record<string, SessionWorkspaceExtra | null>; path?: string | null; extraPaths?: Record<string, string>; events?: CapturedEvent[] } & QueuedTurnActionCarrier)
    | { type: "cancelled" }
    | { type: "stopped"; reason?: string; notRun?: true; ranBefore?: true; events?: CapturedEvent[] }
    // `transportLoss` (issue 329): the turn ended because its Copilot runtime connection was lost (the runtime
    // exited, or the SDK reported the connection gone when the turn's error was raised). Only ManagedSession sets it,
    // from typed evidence; the activity then drops the warm session and does not commit. The orchestration never
    // reads it: the message names the connection as closed, which selects the retry.
    // `notRun`: the turn ended before its model ran, for example because its sandbox gave no answer. An error like this saves nothing.
    // `ranBefore`: this attempt did not run, but an earlier run of the same attempt was lost, and it can have run a command.
    // `conversationLost`: the model ran, but the conversation that has the prompt is gone.
    | { type: "error"; message: string; retryable?: boolean; transportLoss?: true; notRun?: true; ranBefore?: true; conversationLost?: true; events?: CapturedEvent[] };

/** A raw event captured from CopilotSession.on() during a turn. */
export interface CapturedEvent {
    eventType: string;
    data: unknown;
}

// ─── Tool invocation ─────────────────────────────────────────────

/**
 * What PilotSwarm adds to the Copilot SDK's invocation (the handler's second argument) for a worker-registered tool.
 * The SDK's own fields (`sessionId`, `toolCallId`, `signal`, ...) are still there.
 */
export interface WorkflowScriptInvocation {
    readonly kind: "script";
    readonly workflowSessionId: string;
    readonly runId: string;
    readonly nodeExecutionId: string;
    readonly stateId: string;
    /** The attempt of a script in a sandbox session, from 1. The name of each of its sandbox calls holds it. */
    readonly attempt?: number;
}

export interface PilotSwarmToolInvocationContext {
    /** The calling PilotSwarm session (the SDK's `sessionId` is its internal session id). */
    durableSessionId: string;
    /**
     * Host-bound user identity for a delegated owner-bound tool call. The SDK overwrites any caller value.
     * Credential and target declarations stay on their separate tool surfaces.
     */
    readonly identity?: Readonly<{
        mode: "user";
        userFetch: import("./identity-user-fetch.js").IdentityUserFetch;
    }>;
    /**
     * Host-bound identity of this exact Workflow script call, never tool arguments.
     * Absent in agent steps, native tasks and test interceptions. Consumers must
     * still verify current run/node/owner/definition authority in the catalog.
     */
    workflowScriptInvocation?: WorkflowScriptInvocation;
    /** Tool-private facts of the calling session, when the worker has a facts store. */
    facts?: import("./tool-facts-accessor.js").ToolFactsAccessor;
    /**
     * Aborted when the turn that called the tool ends: its normal end, a Stop, an abort, a forced settle, or the loss
     * of its Copilot runtime. The SDK does not wait for a handler after that, and a turn whose runtime was lost is not
     * committed: the retry runs it again from the last committed turn, so the model may ask for the same call again.
     * A handler with external effects should check this signal before each effect; effects it completes before the
     * loss are delivered at least once.
     * For a live Workflow script, aborted on script stop, its monitored Copilot runtime's exit,
     * or this call's settlement or executor close. It does not abort the script or sibling calls.
     */
    turnSignal?: AbortSignal;
    /** Counts this call against the tool's per-turn calls and returns the count so far. */
    countTurnCall?: () => number;
}

// ─── Turn Options ────────────────────────────────────────────────

export interface TurnOptions {
    /** Host-derived required-call gate for the Workflow agent's current visit. */
    workflowRequiredTools?: string[];
    onDelta?: (delta: string) => void;
    onToolStart?: (name: string, args: any) => void;
    /** Called for every event as it fires during the turn. */
    onEvent?: (event: CapturedEvent) => void;
    /** Worker log line for problems seen during the turn (the runTurn activity trace). */
    trace?: (message: string) => void;
    /** Emit coalesced assistant.live_tick events for the ephemeral live plane. */
    liveTurn?: boolean;
    /** Orchestration turn index for this turn — used by stop-turn targeting. */
    turnIndex?: number;
    /** The lasting name of the turn, the same for all its attempts. Absent for a turn of an orchestration before 1.0.90. */
    turnName?: string;
    /** Turns that failed for good, or that worked on the held prompts of this one. Only for the list of what already ran. */
    earlierTurnNames?: string[];
    /** This attempt of the turn (turn control), as its start wrote it down. Absent without turn control. */
    turnAttempt?: string;
    /** The Workflow visit (node execution) that this turn works for. After its decision, the turn starts no command in the sandbox. */
    workflowStep?: string;
    /** Optional Copilot SDK v2 MessageOptions.source override. */
    messageSource?: "user" | "system" | `agent-${string}` | `automation-${string}`;
    /** Optional turn sender metadata used on SDK v2 to derive MessageOptions.source. */
    messageSender?: { kind?: string; sessionId?: string; agentId?: string; display?: string } | unknown;
    /**
     * Calls per tool name in this turn (the `decide` per-turn cap). The runTurn activity passes one map to every run it
     * makes, so a run on a recovered handle keeps counting the same turn; without one, the run counts on its own.
     */
    toolCallCounts?: Map<string, number>;
    /**
     * Session turn control (runTurnV4): the running turn's live control loop.
     * Enables the send gate; controls that arrive before the initial prompt
     * is sent are held, and a held Stop skips the send (plan P21).
     */
    turnControl?: import("./turn-control.js").TurnControlBinding;
    /**
     * Workflow intake (runTurnV5, only on a turn that carries an intake
     * invocation; durable intake is off unless the deployment capability is
     * on; exposure protocol revision 2, section 4): the carried items'
     * admission. After every check that ends
     * a run without a send (a missing required tool, a held Stop), the run
     * awaits `admit`, raced with its guards (the turn timeout, the inactivity
     * watchdog) and with a Stop, an abort or a forced settle, then checks
     * again, immediately before its initial send, that no Stop is held or
     * applied, it was not aborted, its send gate is not closed and the
     * activity may still send (`eligible`, false once the activity is
     * cancelled). On `include` it calls `included`, then sends its prompt,
     * which includes the items; on `omit` it sends `promptWithoutIntake`. A
     * run that ends before the answer, or whose admission fails, sends
     * nothing, and a late answer sends nothing either; `admit`'s signal is
     * aborted once the run no longer waits for it. A failure whose
     * `retryable` is false ends the run with a non-retryable error. A
     * corrective prompt of such a run (a required tool, a tool call written as
     * text) is sent only while the run was not aborted and the activity is
     * eligible. Absent on every other turn, whose sends are unchanged.
     */
    intakeAdmission?: {
        admit: (signal: AbortSignal) => Promise<"include" | "omit">;
        included: () => void;
        promptWithoutIntake: string;
        eligible?: () => boolean;
    };
    /**
     * Whether the turn's activity may still send: false once its cancellation (a lost lock or a terminal cancel) was
     * read. Read immediately before the initial prompt, before each corrective or reminder prompt and before each steer.
     * A run that may no longer send ends `cancelled` without a send; a corrective prompt or steer is not sent. Absent:
     * sends are unchanged.
     */
    mayStillSend?: () => boolean;
    /** Model summary text for the list_available_models tool. */
    modelSummary?: string;
    /**
     * Internal: startup/bootstrap turn. Its prompt is recorded as a message only when it is a session's opening prompt
     * (it carries a sender; issue 513); the runtime's own bootstrap prompts are not recorded.
     */
    bootstrap?: boolean;
    /**
     * F-C3: the turn of a ROOT session whose prompt is only the runtime's own words (the internal system-only prompt of a
     * child digest or a wake, with no person's words folded in). When the model answers it with nothing (the Copilot
     * CLI's "No response was returned", errorType query) and the turn made no tool call and sent no steer, the turn is
     * completed with empty content: no error, no retry, no session warning. Set by the runTurn activity only.
     */
    quietEmptyAnswer?: boolean;
    /**
     * With quietEmptyAnswer: what the quiet turn answered. "workflow_notice": a ROOT session's turn that answers only
     * workflow notices that say they need no answer (isQuietWorkflowNoticeTurn); its activity line says so. Absent: the
     * F-C3 system-only turn.
     */
    quietEmptyAnswerKind?: "workflow_notice";
    /**
     * PR 270: the turn of a Workflow agent state's own session. A session.error that is not benign ends the turn as an error
     * even when the model already gave text, so the turn's retries run and, when they are spent, the session reports the
     * failed turn to its Workflow (orchestration/workflow-turn-failure.ts) instead of ending "completed" in silence.
     * Set by the runTurn activity only.
     */
    sessionErrorEndsTurn?: boolean;
    /** Require a real execution event for this tool; correct once, then fail the turn if still absent. */
    requiredTool?: string;
    /**
     * Owner decision Q2 (workflow/agent-reminder.ts): the turn of a workflow agent state's own child. When the turn's
     * run settles naturally with nothing pending (after the tool-call-as-text and required-tool corrections: no control
     * tool ended the turn, no queued schedule set, complete_workflow_node not called, no question to another session or
     * the parent, no error, no Stop, interrupt or expired guard, and no steer in flight, unconfirmed or held),
     * ManagedSession asks `check` once, raced with the turn's guards and its Stop (a late answer is ignored);
     * `scheduleCancelled` says the turn queued a cron or cron_at cancel as its last schedule action. A `remind` answer was
     * already recorded by the store; the model then gets the reminder once, in this turn, with the same tool-call check
     * as its first answer, and the turn ends normally whatever it does. Set by the runTurn activity only.
     */
    stepReminder?: {
        check(input: { scheduleCancelled: boolean }): Promise<{ remind: true; n: number; max: number; stateId: string; cycle?: string;
            requiredTools?: string[]; missingTools?: string[] } | { remind: false; reason: string }>;
    };
    /** Internal: this turn was started by a recurring cron/cron_at timer fire. */
    cycleOrigin?: "cron" | "cron_at";
    /**
     * Ready-to-send image blobs for this turn, resolved from artifact refs by
     * the runTurn activity host (bytes fetched + vision-gated there). Passed
     * straight through to the Copilot session as blob attachments.
     */
    attachments?: Array<{ data: string; mimeType: string; displayName?: string }>;
    /** Worker-owned inline implementations for non-suspending control tools. */
    controlToolBridge?: {
        /**
         * Create a TOP-LEVEL session running an agent (the Agent Manager's
         * verification loop). Distinct from spawnAgent, which can only ever
         * produce a child of the calling session.
         */
        createAgentSession?(args: {
            agent_name: string;
            prompt?: string;
            title?: string;
            model?: string;
            reasoning_effort?: ReasoningEffort;
            test_of?: string;
            key?: string;
            toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
        }): Promise<string>;
        /**
         * Send a message to a session as its USER. Gated owner-or-admin in the
         * bridge implementation, against the live catalog.
         */
        messageAgentSession?(args: { session_id: string; message: string }): Promise<string>;
        /**
         * complete / cancel / delete a session. Owner-or-admin, and system
         * sessions are refused for every principal.
         */
        manageAgentSession?(args: { session_id: string; action: string; reason?: string }): Promise<string>;
        /**
         * Start a workflow session as a child of this session. Runs
         * inline in the turn; `call.toolCallId` names the run when no key is given.
         */
        spawnWorkflow?(
            args: import("./workflow/tool-spec.js").SpawnWorkflowToolArgs,
            call?: { toolCallId?: string; workspaceInherited?: boolean },
        ): Promise<string>;
        /** Workflow: change a draft/published child workflow this session created. Returns JSON. */
        updateWorkflow?(args: Record<string, unknown>): Promise<string>;
        /** Workflow: read a child workflow this session created. Returns JSON. */
        readWorkflow?(args: Record<string, unknown>): Promise<string>;
        /** Workflow: give a workflow run one typed input as this session. Returns JSON. */
        sendWorkflowInput?(args: Record<string, unknown>): Promise<string>;
        /**
         * Workflow request states: answer a workflow's request as this
         * session (respond_session_request). Present only on a 1.0.83 turn of
         * a worker that runs request states. Returns JSON.
         */
        respondSessionRequest?(args: Record<string, unknown>): Promise<string>;
        /**
         * Workflow agent states: finish the workflow state this session
         * runs with a typed result (complete_workflow_node). Present only for
         * an agent state's child on a turn of a worker that runs agent states
         *. Returns JSON.
         */
        completeWorkflowNode?(args: Record<string, unknown>): Promise<string>;
        /** Direct agent step only: list, read, stop, or cancel child Workflows owned by this step's Workflow. */
        childWorkflows?(args: Record<string, unknown>): Promise<string>;
        /**
         * Workflow agent states: this session is in an agent state's
         * subtree (its stored lineage), so ask_user is refused with guidance
         * instead of asking a person (R14). Set only on a turn of a worker
         * that runs agent states.
         */
        workflowAgentSubtree?: boolean;
        /** Direct agent child only: the deadline of this turn's captured Workflow visit, read before scheduling. */
        workflowScheduleDeadline?(): Promise<{ deadlineAt: string }>;
        /** Mint a per-session signal webhook capability endpoint (opt-in; raw token returned once). */
        createSignalWebhook?(args: {
            signal_name: string;
            label?: string;
            expires_in_seconds?: number;
            max_uses?: number;
            wake?: boolean;
        }): Promise<string>;
        /**
         * Workflow real-agent test runs (design 05 agent mode real): this
         * session is in the subtree of a test run's agent state, so each of
         * its framework tool calls (all but complete_workflow_node and
         * ask_user) is intercepted through this function instead of running,
         * and returns the answer the test gives it; MCP tools are refused
         * for the turn. Set only on a turn of a worker that runs agent states
         *.
         */
        workflowTestToolCall?(tool: string, args: Record<string, unknown>): Promise<unknown>;
        /**
         * Workflow: this turn is a workflow request turn (session
         * orchestration 1.0.83). Its workflow tools take request,
         * agent and parallel states and the stop and test operations, and
         * their descriptions say so; every other turn's are unchanged.
         */
        workflowMilestone?: boolean;
        /** Stage 2.1: workflow_definition (list, read, save, start) for this session's own definitions; JSON. */
        workflowDefinition?(args: Record<string, unknown>, call?: { toolCallId?: string; workspaceInherited?: boolean }): Promise<string>;
        spawnAgent(args: {
            agent_name?: string;
            task?: string;
            model?: string;
            reasoning_effort?: ReasoningEffort;
            context_tier?: ContextTier;
            system_message?: string;
            tool_names?: string[];
            grant?: import("./tool-grant.js").CapabilityToolGrant;
            tools?: import("./tool-grant.js").ToolCeiling;
            title?: string;
            lock_title?: boolean;
            contract?: Record<string, unknown>;
            /** Session workspaces: omitted inherits, null keeps defaults, "none" clears the record and defaults. */
            workspace?: SessionWorkspaceSelection;
            /** Internal: the tool omitted workspace and inherited the turn's current record/defaults. */
            workspaceInherited?: boolean;
        }): Promise<string>;
        setSessionModel(args: { model?: string; title?: string; reasoning_effort?: ReasoningEffort | null; context_tier?: ContextTier | null }): Promise<string>;
        /** Session regeneration: enqueue the durable regenerate cmd for THIS session (sender-stamped server-side). */
        regenerateContext?(args: { handoff?: string }): Promise<string>;
        /** Session regeneration: enqueue the durable regenerate cmd for a DIRECT child (requestedBy-stamped). */
        regenerateAgent?(args: { agent_id: string; handoff?: string }): Promise<string>;
        /**
         * `deliver: "now"` steers the child's running turn and, when it has
         * none that takes steers, queues the message for its next turn.
         * `call.toolCallId` makes the steer's request id, so a tool call that
         * runs again records nothing new.
         */
        messageAgent(
            args: { agent_id: string; message: string; contract_patch?: Record<string, unknown>; deliver?: import("./parent-turn-control.js").MessageAgentDelivery },
            call?: { toolCallId?: string },
        ): Promise<string>;
        checkAgents(args?: { full?: boolean }): Promise<string>;
        resolveWaitForAgents(agentIds?: string[]): Promise<string[]>;
        listSessions(args?: {
            include_system?: boolean;
            owner_query?: string;
            owner_kind?: string;
            query?: string;
            session_id?: string;
            agent_id?: string;
            state?: string;
            parent_session_id?: string;
            group_id?: string;
            include_children?: boolean;
            updated_since?: string;
            summary_updated_since?: string;
            limit?: number;
        }): Promise<string>;
        completeAgent(args: { agent_id: string; result?: Record<string, unknown> }): Promise<string>;
        cancelAgent(args: { agent_id: string; reason?: string; partial_result?: Record<string, unknown> }): Promise<string>;
        /** Stop a DIRECT child's current turn; the child stays alive. */
        stopAgentTurn?(args: { agent_id: string; reason?: string }, call?: { toolCallId?: string }): Promise<string>;
        deleteAgent(args: { agent_id: string; reason?: string }): Promise<string>;
        sendSessionMessage(args: { session_id: string; subject: string; body: string; reason?: string; expects_response?: boolean; expires_at?: string }): Promise<string>;
        /** Session workspaces: the attach and path check for set_session_workspace, on this worker. */
        /**
         * Session workspaces: attach and check on this worker. `extras`
         * names the extra folders to check; omitted, every extra folder in
         * the record. `skipWorkingFolder` checks the extra folders only.
         */
        checkWorkspace?(args: { workspace: SessionWorkspace; extras?: string[]; skipWorkingFolder?: boolean }): Promise<
            | { ok: true; path: string | null; extras: Array<{ name: string; path: string; readOnly?: boolean }> }
            | { ok: false; code: string; message: string }>;
        replySessionMessage(args: { request_id: string; session_id: string; body: string; verdict?: string }): Promise<string>;
    };
}

// ─── Session Workspaces ──────────────────────────────────────────
// See docs/proposals/session-workspaces.md. A workspace is the folder a
// session uses as its working directory. The application's provider makes it
// ready on whichever worker runs the next turn.

/**
 * A session's folders: the working folder (a root, one exported directory,
 * plus a folder inside it), and optional extra folders the session can use
 * next to it, by name.
 */
export interface SessionWorkspace {
    /** Record version. */
    schema: 1;
    /** A root name from the provider's `listRoots()`. */
    root: string;
    /** Relative to the root. Omitted means the root itself. */
    folder?: string;
    /**
     * Extra folders, by name (section 4.10). Each is attached before every
     * turn like the working folder and passed to the CLI as an additional
     * directory. Nothing is adopted from them. At most MAX_WORKSPACE_EXTRAS.
     */
    extra?: Record<string, SessionWorkspaceExtra>;
}

/** A child/Workflow workspace argument: a record, no record, or no record and no deployment defaults. */
export type SessionWorkspaceSelection = SessionWorkspace | null | "none";

/** One extra folder of a session's workspace. */
export interface SessionWorkspaceExtra {
    /** A root name from the provider's `listRoots()`. */
    root: string;
    /** Relative to the root. Omitted means the root itself. */
    folder?: string;
    /**
     * false: when the folder cannot be attached, the turn runs without it
     * and the model is told. Omitted (the default) or true: the prompt is
     * held, as for the working folder.
     */
    required?: boolean;
}

/** Which repo content a session adopts from its checkout. Omitted means none. */
export interface WorkspaceAdopt {
    agents: boolean;
    skills: boolean;
    instructions: boolean;
    /**
     * Also adopt from the attached folder itself when it is not inside a git
     * clone (a person's own folder, section 4.11). Without it, agents and
     * skills come only from a clone root.
     */
    folder?: boolean;
}

/** Who a session belongs to, for a provider's default folders (section 4.11). */
export interface WorkspaceDefaultsContext {
    sessionId: string;
    /** The session tree. */
    rootSessionId: string;
    /**
     * The session's owner. Null for a system session. A portal without
     * sign-in stamps { provider: "anonymous", subject: "anonymous" }; the
     * sub-agents of a system session run as { provider: "system", subject: "system" }.
     */
    owner: { provider: string; subject: string; email?: string | null; displayName?: string | null } | null;
    /** A platform-managed system session. */
    isSystem: boolean;
    /**
     * The sandbox profile the folders are for, read from its provider. Absent
     * for a Worker session. For `sandboxOs: "windows"`, name only folders a
     * Windows sandbox can use, and throw to refuse: an error with the code
     * WORKSPACE_FORBIDDEN is final, any other error can be retried. The
     * message can be shown to the person: put no path in it. The profile list
     * asks this too, for each Windows profile; no session has its sessionId.
     */
    target?: { providerId: string; profileId: string; profileRevision: string; sandboxOs: "linux" | "windows" };
}

/** One default folder: a folder of a root, and whether a turn waits for it. */
export interface WorkspaceDefaultFolder {
    root: string;
    folder?: string;
    /** Default false: a default folder that cannot attach is left out of the turn, and the model is told. */
    required?: boolean;
}

/**
 * The folders a deployment gives every session (section 4.11). PilotSwarm
 * applies them before each turn; they are never saved in the session's
 * record, and they do not count against MAX_WORKSPACE_EXTRAS.
 */
export interface WorkspaceDefaults {
    /**
     * The session's own folder. It is the working folder when the session's
     * record has none; otherwise an extra folder under `name`, unless the
     * record uses that name or the folder overlaps a folder of the record.
     * It is the one extra folder that may adopt (its attach result's adopt).
     */
    home?: WorkspaceDefaultFolder & { name: string };
    /** Extra folders every session gets, unless its record uses the name or a folder overlaps. */
    extra?: Record<string, WorkspaceDefaultFolder>;
}

/** One exported directory, mounted at the same path on every worker. */
export interface WorkspaceRoot {
    name: string;
    path: string;
}

export interface WorkspaceAttachRequest {
    sessionId: string;
    /** The session tree, for leases. */
    rootSessionId: string;
    /** The one folder to attach: `{ schema, root, folder }`, never with `extra`. */
    workspace: SessionWorkspace;
    revision: number;
    /** The worker's own ID (its pod name), not the Kubernetes node. */
    workerNodeId: string;
    /** Rises every turn. */
    turnIndex: number;
    /** The extra folder's name. Absent for the working folder. */
    attachment?: string;
    /**
     * Why PilotSwarm attaches. `turn`: a turn runs in the folder next.
     * `check`: a workspace change or a sub-agent's workspace is being
     * checked; the folder may be released right after, and no turn follows
     * yet. A provider can leave one-time work, such as a notice, to `turn`.
     */
    purpose?: "turn" | "check";
    /** Optional opaque named-sandbox workspace reference (inherited by WorkspaceReleaseRequest). */
    workspaceRef?: string;
    /** Authenticated session owner for managed/named checkout authorization. */
    owner?: SessionOwnerInfo | null;
    /** Optional ToolsSandbox selection kind for enforcing uncontrolled Worker exclusion. */
    toolsSandboxKind?: "null" | "dedicated" | "shared";
}

export type WorkspaceAttachResult =
    | {
        ok: true;
        path: string;
        /** Ignored for an extra folder: nothing is adopted from it. */
        adopt?: WorkspaceAdopt;
        /**
         * The folder is mounted read-only. PilotSwarm reports it in
         * get_session_workspace and in the answer that adds an extra folder;
         * the mount enforces it.
         */
        readOnly?: boolean;
        /**
         * Tool sandboxes can write this folder, for example the folder `.sandbox` in a person's home. A session on the Worker
         * then follows no file of it by itself: it adopts nothing, and its CLI reads no instructions, settings or git
         * repository there. What the agent decides to read or to run is not affected.
         */
        sandboxWritable?: boolean;
        /**
         * A note for the model about this folder, for example that it was
         * made again and earlier changes are gone. Only a `turn` attach
         * delivers it: PilotSwarm adds it to that turn's prompt and records it
         * in the session's history. Give it once; PilotSwarm keeps no memory
         * of it.
         */
        notice?: string;
    }
    | { ok: false; code: string; message: string; retryAfterMs?: number };

/** An extra folder attached for one turn (section 4.10). */
export interface WorkspaceExtraAttach {
    name: string;
    root: string;
    folder?: string;
    rootPath: string;
    /** The provider's path: what the CLI gets as an additional directory. */
    path: string;
    /** The same folder with every symlink resolved. */
    realPath: string;
    required: boolean;
    readOnly?: boolean;
}

/**
 * Application code that makes a workspace ready on a worker. PilotSwarm
 * calls `listRoots` and `ensureAttached` before every turn of a workspace
 * session, and `release` when the session leaves the worker.
 *
 * Rules: give the same workspace the same path on every worker; never make
 * synchronous file calls on the mount inside a method (use child processes);
 * an empty mount point is not proof of a mount.
 */
export interface WorkspaceProvider {
    /** `wanted` is the one root that the caller looks for. A provider can ignore it. A combined one uses it to wait for the right provider. */
    listRoots(wanted?: string): Promise<WorkspaceRoot[]>;
    ensureAttached(req: WorkspaceAttachRequest): Promise<WorkspaceAttachResult>;
    /** Best effort. */
    release?(req: WorkspaceReleaseRequest): Promise<void>;
    /**
     * The folders every session of this deployment gets (section 4.11).
     * Called before each turn with the session's owner; must be quick and
     * must not touch the mount. Null or omitted: no default folders.
     */
    defaultFolders?(ctx: WorkspaceDefaultsContext): WorkspaceDefaults | null | Promise<WorkspaceDefaults | null>;
    /** Retain an independent named-sandbox workspace reference. */
    retainForSandbox?(req: WorkspaceSandboxRetainRequest): Promise<WorkspaceSandboxRetainResult>;
    /** Describe authorized live folders for a managed ToolsSandbox acquisition. */
    describeForSandbox?(req: WorkspaceSandboxDescribeRequest): Promise<WorkspaceSandboxDescribeResult>;
    /** Release an independent named-sandbox workspace hold after compute removal. */
    releaseSandbox?(req: WorkspaceSandboxReleaseRequest): Promise<WorkspaceSandboxReleaseResult>;
    /**
     * More folders for the Workspace tab of a session with a sandbox, for people to look at. For example a
     * sandbox keeps its repositories on its own disk, and the provider has a copy of the saved branch.
     * The sandbox does not get these folders, and nobody can change them in the tab. Git in them runs on the
     * portal host, also while the sandbox is stopped. Must be quick: it is asked while the tab is open.
     */
    foldersToShow?(req: WorkspaceFoldersToShowRequest): Promise<WorkspaceFolderToShow[]>;
}

/** For whom WorkspaceProvider.foldersToShow is asked. */
export interface WorkspaceFoldersToShowRequest {
    sessionId: string;
    rootSessionId: string;
    owner: { provider: string; subject: string; displayName?: string | null; email?: string | null } | null;
    /** The provider of the session's sandbox. */
    providerId: string;
    signal: AbortSignal;
}

/** A folder that the Workspace tab shows read-only, beside the folders of the sandbox. */
export interface WorkspaceFolderToShow {
    /** Unique in the session: letters, digits, ".", "_" and "-", at most 64 characters. */
    name: string;
    root: string;
    /** Relative to the root, and never the root itself. */
    folder: string;
    /** A few words for the person, for example "saved by the agent". */
    note?: string;
    /** Why the folder cannot be opened now. The tab shows it in place of the files. */
    unavailable?: string;
}

/**
 * Why PilotSwarm releases a workspace on a worker (WorkspaceProvider.release):
 *
 *   ended        the session completed, was cancelled or was deleted
 *   moved        the session left this worker and stays open: its hold
 *                window ended, a long wait or cron timer started, a failed
 *                turn is retried, or the folder failed twice on this worker
 *   changed      the session's workspace was changed or cleared; the request
 *                names the old folder
 *   evicted      this worker dropped the idle session from memory; the
 *                session stays open
 *   shutdown     this worker is shutting down; the session stays open
 *   spawn_check  the quick check before spawn_agent creates a child; the
 *                child attaches for real at its first turn
 *   set_check    the check behind a change from outside the session, run
 *                on a worker the session is not on; the session attaches
 *                for real at its next turn
 */
export type WorkspaceReleaseReason = "ended" | "moved" | "changed" | "evicted" | "shutdown" | "spawn_check" | "set_check";

/** What WorkspaceProvider.release gets: the attach request, and why. */
export interface WorkspaceReleaseRequest extends WorkspaceAttachRequest {
    reason: WorkspaceReleaseReason;
}

/**
 * The deployment's default folders a turn used (section 4.11): the
 * `session.workspace_defaults` event data, less the revision. Recorded when
 * it changes, so the portal can show folders that are not in the record.
 */
export interface WorkspaceDefaultsRecord {
    /** The person's folder, when it is the working folder because the record has none. */
    workingFolder: { name?: string; root: string; folder?: string; required?: boolean } | null;
    /** Default extra folders; `home: true` marks the person's folder as an extra folder. */
    extra: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean }>;
    /**
     * Default folders the turn left out, and why. For example the person's
     * folder ("home") while an extra folder of the record is inside it: its
     * agents, skills and instructions are not loaded then. Absent when none.
     */
    skipped?: Array<{ name: string; reason: string }>;
}

/** View-only folder entry inside a managed sandbox workspace projection (never written back as a SessionWorkspace record). */
export interface SessionWorkspaceSandboxFolderView {
    root: string;
    folder?: string;
    required?: boolean;
    readOnly?: boolean;
    writableSubfolder?: string;
}

/** View-only managed sandbox folder projection used exclusively by workspaceFileFolders, the Workspace pane, and file-backed canvases. */
export interface SessionWorkspaceSandboxProjection {
    workspace: (Omit<SessionWorkspace, "extra"> & {
        readOnly?: boolean;
        writableSubfolder?: string;
        extra?: Record<string, SessionWorkspaceSandboxFolderView>;
    }) | null;
    path: string | null;
    extraPaths?: Record<string, string>;
    defaults: {
        workingFolder: { name?: string; root: string; folder?: string; required?: boolean; readOnly?: boolean; writableSubfolder?: string } | null;
        extra: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean; readOnly?: boolean; writableSubfolder?: string }>;
        skipped?: Array<{ name: string; reason: string }>;
    } | null;
    /** Folders that only the tab shows (WorkspaceProvider.foldersToShow). The sandbox does not have them. */
    shown?: WorkspaceFolderToShow[];
    /** Folders that are only in the sandbox (ToolsSandboxProfile.ownFolders). The tab reads them from there. */
    own?: Array<{ name: string; path: string; note: string; instance: string; unavailable?: string; asleep?: true }>;
    /** The files of the session's folders on these roots are in the sandbox (ToolsSandboxFiles.workspaceRoots). */
    filesInSandbox?: { roots: readonly string[]; note: string; instance: string; unavailable?: string; asleep?: true };
    /** Optional folders of the session that the sandbox runs without, because they are away, refused, or came back after its start. */
    missing?: Array<{ name: string; root: string; folder?: string; home?: true }>;
    status: "none" | "ready" | "unavailable";
    lastError: { code: string; message: string; workerNodeId?: string; at?: string } | null;
    /** Set when the folders are mounted in a Windows sandbox. */
    sandboxOs?: "windows";
    /** True when served from last-good fallback after a provider error; reads succeed while writes and commands are refused. */
    stale?: boolean;
    /** True when Git and declared canvas commands are unavailable. */
    commandsUnavailable?: boolean;
    /** Relative offset of the pane working folder inside the sandbox's mounted working folder (e.g. "packages/web"). */
    workingRelativePath?: string;
    /** Live sandbox compute state (view-only, overlaid fresh on cache hits). */
    computeState?: string;
}

/** What a session adopted from its checkout (section 4.6): the `session.workspace_adopted` event data, less the revision. */
export interface WorkspaceAdoptionReport {
    /** The repo's name: its clone folder's name, for example "tfenv". Absent outside a clone. */
    repo?: string;
    /** Adopted repo agent names, sorted. */
    agents: string[];
    /** Adopted repo skill names, sorted. */
    skills: string[];
    /** Repo content left out, and why. `source` names where it came from when that is not the repo. */
    skipped: Array<{ kind: "agent" | "skill" | "instruction"; file: string; name?: string; reason: string; source?: "personal" | "loaded" | "sandbox" }>;
    /** Section 4.11: agents and skills adopted from the person's own folder, sorted. */
    personal?: { agents: string[]; skills: string[] };
    /** Section 4.12: agents and skills loaded by path (load_agent, load_skill), sorted. */
    loaded?: { agents: string[]; skills: string[] };
    /** Agents and skills from the folder of the session's sandbox provider in the person's home (".sandbox/aks"), sorted. */
    sandbox?: { agents: string[]; skills: string[] };
}

/** One Workflow Start's durable base workspace and deployment-default folders. */
export interface WorkflowWorkspace {
    workspace: SessionWorkspace | null;
    defaults: WorkspaceDefaultsRecord | null;
    /** A parent's raw working directory when it has no managed workspace record. */
    workingDirectory?: string;
}

/** What getSessionWorkspace reports, read from the session's latest workspace events. */
export interface SessionWorkspaceView {
    workspace: SessionWorkspace | null;
    /** Rises by one on every set or clear. 0 = never set. */
    revision: number;
    /**
     * The revision the session's last turn ran under; null before the first
     * turn. `adopted` and `defaults` come from that turn. When it is lower
     * than `revision`, a change is waiting for the next turn, and they still
     * describe the folders before it.
     */
    turnRevision?: number | null;
    /** The attach path the last change reported, when known. */
    path: string | null;
    /** Extra folders' paths, by name, as changes reported them (section 4.10). */
    extraPaths?: Record<string, string>;
    /** `none` without a workspace; `unavailable` while prompts are held. */
    status: "none" | "ready" | "unavailable";
    lastError: { code: string; message: string; workerNodeId?: string; at?: string } | null;
    /** Prompts held since the workspace became unavailable. */
    heldPrompts: number;
    /** The repo content adopted at the last resume that changed it. */
    adopted: { agents: string[]; skills: string[]; skipped: unknown[] } | null;
    /**
     * The deployment's default folders the session used at its last turn
     * that changed them (section 4.11); null when it used none. They are not
     * in `workspace`: when `workingFolder` is set, the session has no record
     * and works in the person's own folder.
     */
    defaults?: WorkspaceDefaultsRecord | null;
    /**
     * View-only effective folder projection for managed ToolsSandbox sessions
     * (Dedicated or Shared). Keeps `workspace` as the session's own durable
     * record so Set dialogs, MCP `set_session_workspace`, and Workflow starts
     * never write sandbox-only `readOnly` flags or sandbox checkout paths back
     * into the session record. Absent for Worker sessions and non-owner reads.
     */
    sandboxProjection?: SessionWorkspaceSandboxProjection | null;
}

/** Error codes PilotSwarm raises for workspaces. Provider codes pass through unchanged. */
export const WORKSPACE_ERROR_CODES = {
    ROOT_UNKNOWN: "WORKSPACE_ROOT_UNKNOWN",
    PATH_INVALID: "WORKSPACE_PATH_INVALID",
    FOLDER_MISSING: "WORKSPACE_FOLDER_MISSING",
    CHECK_TIMEOUT: "WORKSPACE_CHECK_TIMEOUT",
    ATTACH_TIMEOUT: "WORKSPACE_ATTACH_TIMEOUT",
    ATTACH_FAILED: "WORKSPACE_ATTACH_FAILED",
    REVISION_CONFLICT: "WORKSPACE_REVISION_CONFLICT",
    BUSY: "WORKSPACE_BUSY",
    SESSION_NOT_STARTED: "WORKSPACE_SESSION_NOT_STARTED",
} as const;

/** Fixed error code for a refused lifecycle or sharing mutation on a system session. */
export const SYSTEM_SESSION_PROTECTED = "SYSTEM_SESSION_PROTECTED";

/** The stable 409 returned when deployment policy refuses system-tree sharing changes. */
export function systemSessionSharingError(): Error {
    return Object.assign(new Error("System session sharing is controlled by deployment policy and cannot be changed."), {
        code: SYSTEM_SESSION_PROTECTED,
        status: 409,
    });
}

/** PostgreSQL uses these messages for the two stored-procedure sharing guards. */
export function isSystemSessionSharingRefusal(error: unknown): boolean {
    const candidate = error as { code?: unknown; message?: unknown } | null;
    if (candidate?.code === SYSTEM_SESSION_PROTECTED) return true;
    if (candidate?.code !== "P0001") return false;
    const message = String(candidate?.message ?? "").trim();
    return message === "Cannot change visibility of a system session"
        || message === "Cannot share a system session";
}

/**
 * Error code for a refused removal of a system session: a live worker still
 * loads its agent and would create the session again.
 */
export const SYSTEM_AGENT_LOADED = "SYSTEM_AGENT_LOADED";

/**
 * The refusal for a lifecycle call on a system session. It is a 409 with a
 * fixed code, so the Web API returns the reason instead of a 500. The delete
 * message keeps the "Cannot delete system session" prefix that the SQL soft
 * delete raises.
 */
export function systemSessionProtectedError(action: "delete" | "cancel" | "complete" | "rename"): Error {
    const message = action === "rename"
        ? "System session titles are fixed. The title comes from the system agent definition."
        : `Cannot ${action} system session. Use restartSystemSession to restart it, or `
            + "restartSystemSession with startReplacement: false to remove it once no worker loads its agent.";
    return Object.assign(new Error(message), { code: SYSTEM_SESSION_PROTECTED, status: 409 });
}

// ─── Session Config ──────────────────────────────────────────────

/** Serializable config — travels through duroxide (no functions). */
export interface SerializableSessionConfig {
    model?: string;
    reasoningEffort?: ReasoningEffort | null;
    /** Context-window tier ("default" = smaller window; "long_context" = the model's long-context tier). */
    contextTier?: import("./model-providers.js").ContextTier | null;
    systemMessage?: string | { mode: "append" | "replace"; content: string };
    /** Internal: orchestration-generated system guidance for the next turn only. */
    turnSystemPrompt?: string;
    /**
     * Internal: set by orchestration ≥1.0.71. The turn's `turnSystemPrompt`
     * has ALREADY been appended to the prompt as a `<system_context>` block,
     * so session-manager must NOT also render it into the system message
     * (that is what broke the provider prefix cache on every wake-up), and
     * session-proxy strips the block before persisting `user.message`.
     * Absent on ≤1.0.70 turns, which keep the old system-message delivery.
     */
    systemContextInPrompt?: boolean;
    workingDirectory?: string;
    /**
     * The session's workspace (session workspaces, orchestration 1.0.80+).
     * Present only when set; every workspace behavior keys on its presence.
     * The attach path is per-turn data and is never written to config.
     */
    workspace?: SessionWorkspace;
    /**
     * Internal immutable provider-default snapshot. A Workflow Start and its agent nodes use this to keep the same
     * home/shared folders across turns; undefined means ordinary sessions resolve defaults on every turn.
     */
    workspaceDefaults?: WorkspaceDefaultsRecord | null;
    /** Runtime-only provider defaults resolved for this turn; not persisted as an immutable child selection. */
    resolvedWorkspaceDefaults?: WorkspaceDefaultsRecord | null;
    /**
     * Runtime-only: the optional home is the only folder of a session with its own sandbox, and it is away now. The sandbox runs
     * without folders, or goes on in a pod that has the home since its start (`inPod`).
     */
    workspaceHomeAway?: { code: string; message: string; inPod?: true };
    /** Wait threshold in seconds. Waits shorter than this sleep in-process. */
    waitThreshold?: number;
    /** Internal: bound definition lookup key. New static bindings retain namespace:name; published bindings use name plus packageId. */
    boundAgentName?: string;
    /** Internal: exact resolved package copy; prevents shared/private rebinding on another worker. */
    boundAgentPackageId?: string;
    /** Explicitly selected deployment definition; absent retains legacy owner-shadowing behavior. */
    boundAgentSource?: "deployment";
    /** Internal: explicit root-session tool additions; package-owned capabilities still follow the current definition. */
    namedAgentToolAdditions?: string[];
    /** Internal: how an unbound delegated child handles package-owned tool names. */
    detachedPackageToolPolicy?: "drop" | "reject";
    /** Internal: selects how framework, app, and agent prompts compose for this session. */
    promptLayering?: {
        kind: "app-agent" | "app-system-agent" | "pilotswarm-system-agent";
    };
    /** Internal: child contract supplied by the parent when this session was spawned. */
    childContract?: Record<string, unknown>;
    /**
     * Names of tools registered on the worker via `worker.registerTools()`.
     * Serializable — travels through duroxide. The worker resolves these
     * names to actual Tool objects from its registry at activity execution time.
     */
    toolNames?: string[];
    /** Host-captured capability grant for a 1.0.84 spawned child; absent preserves the legacy tool surface. */
    toolGrant?: import("./workflow/tool-policy.js").WorkflowToolBinding;
    /** Host-captured ceiling for this session and its whole subtree; an empty list removes every tool. */
    toolCeiling?: string[];
    /**
     * Internal: identity of the bound agent for namespace access control.
     * Set from the agent definition's `id` field. Used by fact tool handlers
     * to enforce knowledge pipeline namespace restrictions.
     */
    agentIdentity?: string;
    /**
     * Internal: when `true`, this session holds the app-assigned CRAWLER role
     * and receives privileged crawl-queue tools when a graph store is
     * configured. The role is derived from the bound agent's `crawler: true`
     * frontmatter (or legacy `harvester: true` alias), never trusted from user
     * input.
     */
    isCrawler?: boolean;
    /** @deprecated Use `isCrawler`; accepted as a compatibility alias. */
    isHarvester?: boolean;
}

/** Full config — includes non-serializable fields (tools, hooks). Stays in memory. */
export interface ManagedSessionConfig extends SerializableSessionConfig {
    /** Resolved at the turn boundary; never serialized into frozen orchestration inputs. */
    capabilityServices?: import("./capability-runtime.js").CapabilityServices;
    capabilityFingerprint?: string;
    baseAgentPolicy?: import("./base-agent-policy.js").BaseAgentPolicy;
    /** Metadata-only V2 capability index from this turn's catalog-owner snapshot. */
    baseV2CapabilityIndex?: string;
    /** Worker-local native delegation policy; never a durable session setting. */
    nativeSubagents?: "off" | "sync";
    /** Runtime-only: an identity session, whose turn handlers are cut to the identity tool allowlist. */
    identityRestricted?: boolean;
    /**
     * Runtime-only (3a-2): the frozen `policy.session` of the session's bound identity (declared, or the legacy contract
     * resolved at seal). Unset: the regular session, or today's restrictions when identityRestricted.
     */
    identitySessionPolicy?: import("./identity-registry.js").IdentitySessionPolicy;
    /**
     * Runtime-only: the trusted caller identity of this session's tool calls (its stored identity, resolved against the
     * sealed registry), or null when it cannot be established. Every tool call is checked against it first
     * (tool-identity-check.ts). Absent: the registry's default identity when that is the only registered identity.
     */
    resolveToolCallerIdentity?: () => Promise<string | null>;
    /**
     * Runtime-only (requirement 16): list_logical_identities for this session, resolved from persisted session state on
     * every call (the session's owner and bound identity), never from a viewer, a triggering user or the tool executor.
     */
    resolveLogicalIdentityCatalog?: () => Promise<import("./logical-identity-catalog.js").LogicalIdentityCatalog>;
    /** Runtime-only: the tools a session bound to an agent with a tool ceiling is offered; every other handler refuses. */
    agentToolCeilingAllowlist?: string[];
    /** Runtime-only: the signed-in user an owner-bound session acts as (display name and UPN only), for its session notice. */
    identityPrincipal?: { displayName?: string | null; email?: string | null };
    /** @internal owner-bound tree with display-only canvases on its own sessions: draw, update, read and show canvas. */
    identityTreeCanvas?: boolean;
    /** @internal owner-bound tree that runs its own Workflows: agent steps inherit owner-bound identities, and the tools a script step calls act as the owner. */
    identityTreeWorkflows?: boolean;
    /** @internal owner-bound tree whose facts, graph and skill-search tools run (the identity's policy.features.facts). Unset: off (identityTreeSettingFlags). */
    identityTreeFacts?: boolean;
    /** @internal Owner-bound tree whose canvases take page actions (the identity's policy.features.canvasActions). Unset: off. */
    identityTreeCanvasActions?: boolean;
    /** @internal owner-bound tree whose canvas_kv runs (the identity's policy.features.canvasKv). Unset: off. */
    identityTreeCanvasKv?: boolean;
    /** @internal owner-bound tree whose publish_canvas_app and find_canvas_app run (the identity's policy.features.canvasApps). Unset: off. */
    identityTreeCanvasApps?: boolean;
    /** Runtime-only exact native child capability map. */
    nativeTaskAccess?: import("./native-task-policy.js").NativeTaskAccess;
    /** Runtime-only, for a session with a sandbox: the native tasks that the sandbox admits, with their tools. */
    sandboxNativeTasks?: ReadonlyMap<string, ReadonlySet<string>>;
    /**
     * SESSION-TOOL-BIND: this turn's view of the session's per-session tool binding (SessionManager.setConfig); the
     * identity guard rechecks it on every call. Set by the session manager, never by a caller.
     */
    sessionToolBinding?: import("./tool-identity-check.js").SessionToolBindingView | null;
    /** Memory-only owner policy; never serialize or reconfigure cleanup mid-turn. */
    nativeFeatureAllowed?: () => boolean;
    /** Internal feature tool declaration fingerprint; never a durable setting. */
    featureToolFingerprint?: string;
    /** Internal runtime-only Copilot tool selectors to exclude for this session. */
    excludedTools?: string[];
    /** Runtime-only: whether this session retains at least one tool able to read files on the worker disk. */
    canReadWorkerDisk?: boolean;
    /** Internal hash of resolved provider endpoint/credential; never serialized or exposed. */
    providerFingerprint?: string;
    /** Internal exact model admitted for this turn; a later CMS change aborts before execution. */
    admittedModel?: string;
    /** Runtime-only: current catalog lifetime id of this session (`sessions.lifetime_id`). */
    sessionLifetimeId?: string | null;
    /**
     * Session workspaces: this session gets set_session_workspace and
     * get_session_workspace (it has a workspace, or its agent lists the tool).
     * Runtime-only.
     */
    workspaceTools?: boolean;
    /**
     * Session workspaces: the orchestration running this turn is older than
     * 1.0.80 and would drop a workspace change, so the workspace tools are
     * not declared. Set by the runTurn activity. Runtime-only.
     */
    workspaceToolsBlocked?: boolean;
    /**
     * Session workspaces: the session had a workspace and it was cleared.
     * The CLI still gets an explicit working folder and no repo hooks: a
     * resume without a folder falls back to the checkout the CLI session was
     * created in. Set by the runTurn activity. Runtime-only.
     */
    workspaceCleared?: boolean;
    /**
     * Workflow:
     * this turn is a workflow request turn (session orchestration 1.0.83), so a session
     * created or resumed for it gets the permission handler that refuses MCP
     * tools while the session runs under a real-agent test
     * (workflowTestPermission). Every other session's handler is the one it
     * was given, unchanged. Set by the runTurn activity. Runtime-only.
     */
    workflowMilestoneTurn?: boolean;
    /** Runtime-only: this turn uses the 1.0.84 spawn grant and ceiling schema. */
    toolCompositionTurn?: boolean;
    /** Runtime-only: this turn runs on orchestration 1.0.89+ (runTurnV7) and supports signal control tools. */
    signalsTurn?: boolean;
    /**
     * Workflow: this
     * turn's session is an agent state's own child (its stored lineage), so it
     * is declared complete_workflow_node, whose handler the turn's bridge
     * gives. With workflowMilestoneTurn, the session is also declared the
     * workflow tools' milestone descriptions and respond_session_request.
     * Set by the runTurn activity. Runtime-only.
     */
    workflowAgentChild?: boolean;
    /** Current bound-copy startup contract, enforced on the Workflow child's first turn, including older Starts. */
    workflowStartupRequiredTool?: string;
    /**
     * Workflow Simplified A1 (spec 14; E4): this turn's session is inside a
     * Workflow (an agent node's session or one of its sub-agents, by its stored
     * lineage), so it is declared no definition tools (spawn_workflow,
     * update_workflow); its handlers and the turn's bridge refuse them too.
     * Set by the runTurn activity. Runtime-only.
     */
    workflowInsideWorkflow?: boolean;
    /**
     * Workflows on demand (owner 2026-11-08T16:55Z): a reason found by the runTurn activity to turn Workflows on in this
     * session: `lasting` (a Workflow message or request arrived, a person saved a definition, the session coordinates a
     * package's Workflow), which also saves the session's flag. A trigger that could not be read is no trigger (review AS-07):
     * the session stays off. Runtime-only.
     */
    workflowContextTrigger?: "lasting";
    /** Workflows on demand: whether the session owns a Workflow Definition or a Workflow (read only while they are off). Runtime-only. */
    workflowContextOwnsCheck?: () => Promise<boolean>;
    /** Workflows on demand: this turn's Workflow context, as the session manager decided it (on, off or none). Runtime-only. */
    workflowContext?: import("./workflow/guidance.js").WorkflowContextMode;
    /**
     * Workflow Simplified FU-17: this turn's session is in the subtree of an
     * agent state that limits its tools (`tools: none` or a list): the only
     * tools the session is offered (an agent state's own session also keeps
     * complete_workflow_node). Set by the runTurn activity from the state's
     * run revision. Runtime-only.
     */
    workflowToolLimit?: string[];
    /**
     * Session workspaces: this turn's attach result, set by the runTurn
     * activity after the attach and the path check pass. Runtime-only;
     * never serialized, never stored across turns.
     */
    workspaceAttach?: {
        root: string;
        rootPath: string;
        /** The provider's path: the CLI's working directory for this turn. */
        path: string;
        realPath: string;
        adopt?: WorkspaceAdopt;
        /** The repo agents and skills the path check read, when adopt asks for them. */
        repo?: import("./workspace-check.js").RepoScan;
        /** What a later release on this worker sends the provider. */
        revision?: number;
        rootSessionId?: string;
        turnIndex?: number;
        /** The affinity key the turn ran under; a release sent under an older key skips a newer attach. */
        affinityKey?: string;
        readOnly?: boolean;
        /** Tool sandboxes can write the working folder; see WorkspaceAttachResult. */
        sandboxWritable?: boolean;
        /** The extra folders attached for this turn (section 4.10), sorted by name. */
        extras?: WorkspaceExtraAttach[];
        /** Optional extra folders that could not be attached; the turn runs without them. */
        extrasUnavailable?: Array<{ name: string; root: string; folder?: string; code: string; message: string }>;
        /** Section 4.11: the working folder is the deployment's default home folder (a person's own folder). */
        homeIsWorkingFolder?: boolean;
        /** Section 4.11: the names of the extra folders that came from the deployment's defaults. */
        defaultExtras?: string[];
        /** The full resolved provider defaults, independent of overlap with the session record. */
        capturedDefaults?: WorkspaceDefaultsRecord;
        /** The default home folder's extra name, even when that folder adopts nothing. */
        defaultHomeExtra?: string;
        /** The default home folder's required flag, when it is the working folder. */
        homeRequired?: boolean;
        /** Section 4.11: the default home folder as an extra folder, and what it adopts. */
        home?: { name: string; path: string; adopt: WorkspaceAdopt; repo?: import("./workspace-check.js").RepoScan; strictNoFollow?: boolean };
        /** True when this attach was prepared with strict symlink-confined O_NOFOLLOW adoption. */
        strictNoFollow?: boolean;
        /** True when this attach was projected from a Shared sandbox's pinned folder set via describeWorkspaceForSandbox. */
        managedSandboxPinned?: boolean;
        /** Canonical sandbox folder name of the attached working folder (e.g. "work" or "home"). */
        workingFolderName?: string;
        /** root-relative folder of the attached working folder (used when releasing Shared sandbox leases). */
        workingFolder?: string;
    };
    /**
     * Session workspaces: what this handle adopted from the checkout, set by
     * SessionManager when it builds the CLI config. Runtime-only.
     */
    workspaceAdoption?: WorkspaceAdoptionReport;
    tools?: Array<Tool<any> & {
        isTerminal?: boolean;
        idempotent?: boolean;
        exposure?: "automatic" | "explicit";
        onlyOverridesBuiltInTool?: boolean;
        sandboxExecutionClass?: "read" | "write";
    }>;
    /**
     * Runtime-only cached immutable ToolsSandbox kind for this session lifetime.
     * Absent unless resolved; keeps Worker (`{ kind: "null" }`) hot paths free
     * of extra binding reads.
     */
    toolsSandboxKind?: "null" | "dedicated" | "shared";
    /**
     * Runtime-only managed ToolsSandbox dispatch context attached by SessionManager
     * for `{ kind: "dedicated" | "shared" }` sessions. Always absent for `{ kind: "null" }`
     * so Worker sessions keep their exact direct path with zero overhead.
     */
    /** d4m6: Single authoritative managed-session predicate set unconditionally from Boolean(managedRoutingTable). */
    isManagedToolsSandbox?: boolean;
    /**
     * Whether this session is offered ToolsSandbox declarations (owner/admin tools and
     * `create_agent_session`'s `toolsSandbox` parameter). True ONLY when the worker's provider
     * registry holds >= 1 managed provider OR this session's own sandbox kind is dedicated/shared.
     */
    offerToolsSandboxTools?: boolean;
    toolsSandboxManaged?: {
        sessionId: string;
        bindingKind: "dedicated" | "shared";
        sandboxId: string;
        lifetimeId: string;
        sandboxOs?: "linux" | "windows";
        transcriptEpoch?: number;
        routingFingerprint: string;
        catalog: import("./tools-sandbox.js").ToolsSandboxCatalog;
        workspace?: import("./tools-sandbox.js").ToolsSandboxWorkspace | null;
        reconcileBeforeTurn: (signal?: AbortSignal, giveUp?: () => boolean, turnId?: string) => Promise<import("./tools-sandbox-journal.js").ReconcileOutstandingCallsResult>;
        /** The newest sandbox calls that the attempts of these turns recorded, or all of them with this tool. */
        callsOfTurns?: (turnIds: readonly string[], toolName?: string) => Promise<import("./tools-sandbox-journal.js").ManagedToolCallsOfTurn>;
        /**
         * Ends the calls and the background commands of a turn, in all its attempts: after a Stop, the time limit of the turn or
         * the report of a Workflow step. Those of other turns go on. `left`: the calls whose end is not proven.
         *
         * `mayAct`: this worker still has the session. A turn that knows no channel takes it once.
         */
        endCommandsOfTurn?: (turn: { turnId: string; signal?: AbortSignal; mayAct: () => boolean })
            => Promise<{ left: readonly string[] }>;
        /**
         * What a change to these folders meets in the session's own sandbox: the background commands that hold it back, and
         * whether the sandbox restarts. A change back to the folders that the pod has does neither.
         */
        checkNewFolders?: (next: SessionWorkspace | null) => Promise<{ running: string[]; restarts: boolean }>;
        /**
         * Copies the folder of a skill from the worker's disk into the sandbox (tools-sandbox-skill-files.ts).
         * Answers the note for the agent, or null when the skill has no files of its own.
         */
        copySkillFiles?: (
            skill: { name: string; dir: string },
            invocation: { toolCallId?: string; turnIndex?: number; turnSignal?: AbortSignal; nativeTaskName?: string },
        ) => Promise<string | null>;
        /** Whether a sandbox call made with this turn's signal still runs (the inactivity watchdog asks). */
        hasRunningCall?: (turnSignal: AbortSignal) => boolean;
        /** The sandbox commands that this turn waits for answer now and go on in the background: a person's message came. */
        moveWaitingCallsToBackground?: (turnSignal: AbortSignal) => Promise<void>;
        artifacts?: {
            bindingKind: "dedicated" | "shared";
            sandboxOs?: "linux" | "windows";
            workspace?: import("./tools-sandbox.js").ToolsSandboxWorkspace | null;
            folderRoots?: Record<string, string>;
            folderMountRoots?: Record<string, string>;
            authorizedRoots: string[];
            mountRoots?: Record<string, string>;
            resolveCheckoutForPath: (resolvedPath: string) => string | null;
            /** The files that only the sandbox has. Absent: this host has them all. */
            sandboxFiles?: import("./tools-sandbox-session-files.js").SandboxSessionFiles;
            /** Runs the commands that write such a file, with the shell tool of this caller. Null when the caller has none. */
            shellForFile?: (invocation: { toolCallId?: string; nativeTaskName?: string }) => ((command: string) => Promise<string>) | null;
            writerLeases: import("./tools-sandbox-journal.js").ToolsSandboxWriterLeaseStore;
            journal?: import("./tools-sandbox-journal.js").ManagedToolCallJournalStore;
            authority?: import("./tools-sandbox-journal.js").ToolsSandboxAuthorityStore;
            holder: {
                sandboxId: string;
                sessionId: string;
                lifetimeId: string;
                role: "agent" | "control";
                ownerId?: string;
                allocationId?: string | null;
                startId?: string | null;
            };
        };
    };
    hooks?: SessionConfig["hooks"] & Partial<Pick<CopilotV2SessionHooks, "onPostToolUseFailure" | "onSubagentStart" | "onSubagentStop" | "onAgentStop">>;
    /** Explicit per-session Copilot SDK version pin (highest precedence; leave unset to follow env/flag). */
    copilotSdkVersion?: CopilotSdkVersion;
    /** Resolved active Copilot SDK version for the current turn (runtime-only, set by SessionManager). */
    activeCopilotSdkVersion?: CopilotSdkVersion;
    /** Optional session owner used for feature-flag resolution when no CMS catalog row is present. */
    sessionOwner?: FeatureOwner | null;
    /** Ignore PILOTSWARM_COPILOT_SDK_V2 env override when resolving copilot.sdk_v2 for this session (tests). */
    ignoreCopilotSdkEnvOverride?: boolean;
    /** Optional tool names exposed exclusively to native subagents via Tool.exposure = "explicit" on SDK v2. */
    subagentOnlyTools?: string[];
    /** Optional max characters for native subagent responses on SDK v2 before onSubagentStop truncates. */
    maxNativeSubagentResponseChars?: number;
    /** Bare SDK model name before v2 provider/model canonicalization (used to normalize subagent.* events). */
    sdkModelName?: string;
    /** Canonical v2 SDK model name (<provider>/<model>) when running on BYOK. */
    canonicalSdkModel?: string;
    /**
    * Wall-clock cap on a single turn, in milliseconds. 0 = no cap;
    * undefined = the worker deployment setting or 20-minute SDK default.
     */
    turnTimeoutMs?: number;
    /**
     * Inactivity watchdog, in milliseconds: settle the turn as a retryable
     * transport-loss error when the Copilot CLI subprocess emits no events
     * for this long. A dead subprocess never fires session.idle, so without
     * this a mid-turn crash leaves the durable runTurn activity in-flight
     * forever (zombie turn). 0 = disabled; undefined =
     * DEFAULT_TURN_INACTIVITY_TIMEOUT_MS (5 minutes).
     */
    turnInactivityTimeoutMs?: number;
    /**
     * Review RT-F1: how long a model run aborted after a turn-control admission failure may take to settle (its idle,
     * and any steer send in flight) before it is reported unsettled and its warm session dropped. Undefined =
     * CONTROL_FAILURE_QUIESCE_MS (5 s).
     */
    controlFailureQuiesceMs?: number;
}

// ─── Session Status ──────────────────────────────────────────────

export type PilotSwarmSessionStatus =
    | "pending"
    | "running"
    | "idle"
    | "waiting"
    | "input_required"
    | "completed"
    | "cancelled"
    | "failed"
    | "error";

export interface SessionCompactionSnapshot {
    state: "idle" | "running" | "succeeded" | "failed";
    startedAt?: number;
    completedAt?: number;
    error?: string;
    preCompactionTokens?: number;
    postCompactionTokens?: number;
    preCompactionMessagesLength?: number;
    messagesRemoved?: number;
    tokensRemoved?: number;
    systemTokens?: number;
    conversationTokens?: number;
    toolDefinitionsTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
}

export interface SessionContextUsage {
    tokenLimit: number;
    currentTokens: number;
    utilization: number;
    messagesLength: number;
    systemTokens?: number;
    conversationTokens?: number;
    toolDefinitionsTokens?: number;
    isInitial?: boolean;
    lastInputTokens?: number;
    lastOutputTokens?: number;
    lastCacheReadTokens?: number;
    lastCacheWriteTokens?: number;
    updatedAt?: number;
    compaction?: SessionCompactionSnapshot;
}

export interface SessionOwnerInfo {
    provider: string;
    subject: string;
    email?: string | null;
    displayName?: string | null;
}

export interface SessionSummaryState {
    schemaVersion: number;
    updatedAt: string;
    intent: string;
    summary: string;
    state: Record<string, unknown>;
    openQuestions: Array<Record<string, unknown>>;
    blockers: string[];
    nextActions: string[];
    domain?: Record<string, unknown>;
    links: Array<Record<string, unknown>>;
    structureChangeLog: Array<Record<string, unknown>>;
}

export interface ChildSessionContract {
    contractId?: string;
    parentSessionId: string;
    childSessionId: string;
    validationMode?: "advisory" | "strict";
    purpose?: string;
    expectedFacts?: Array<Record<string, unknown>>;
    expectedArtifacts?: Array<Record<string, unknown>>;
    successCriteria?: string[];
    blockerPolicy?: "allow-blocked-result" | "require-success";
    deadlineAt?: string;
    maxPollCount?: number;
    maxWallClockMs?: number;
    metadata?: Record<string, unknown>;
    /**
     * Autonomous parent wake policy for child updates. Defaults to
     * `"material_change"` when omitted. See child-notifications.ts.
     *
    * - `any`             - wake parent for any child update
    * - `material_change` - wake parent for material changes only
    * - `completion`      - wake parent only on terminal/blocked/error
     *
     * `wakeOn` does not affect explicit parent reads such as `check_agents`
     * or `wait_for_agents`.
     */
    wakeOn?: import("./child-notifications.js").ChildWakePolicy;
}

export type ChildSessionVerdict = "success" | "partial" | "blocked" | "failed" | "cancelled" | "timed_out";

export interface ChildSessionResult {
    sessionId: string;
    parentSessionId?: string;
    contractRevision?: number;
    verdict: ChildSessionVerdict;
    summary: string;
    factsWritten?: Array<Record<string, unknown>>;
    artifactsWritten?: Array<Record<string, unknown>>;
    blockers?: string[];
    nextActions?: string[];
    contractViolations?: Array<Record<string, unknown>>;
    completedAt: string;
    finalAssistantMessageSeq?: number;
    metadata?: Record<string, unknown>;
}

// ─── Session Info ────────────────────────────────────────────────

export interface PilotSwarmSessionInfo {
    sessionId: string;
    /** Runtime implementation. Existing sessions default to "agent". */
    sessionKind: SessionKind;
    status: PilotSwarmSessionStatus;
    /** LLM model used for this session. */
    model?: string;
    /** LLM-generated 3-5 word summary of the session. */
    title?: string;
    createdAt: Date;
    updatedAt: Date;
    pendingQuestion?: { question: string; choices?: string[]; allowFreeform?: boolean; iteration?: number };
    waitingUntil?: Date;
    waitReason?: string;
    cronActive?: boolean;
    cronInterval?: number;
    cronReason?: string;
    /** "interval" for legacy cron(seconds), "wall-clock" for cron_at. v1.0.53+. */
    cronKind?: "interval" | "wall-clock";
    /** Next scheduled fire (UTC ms) for active wall-clock cron_at schedules. */
    cronNextFireAt?: number;
    /** IANA timezone for active wall-clock cron_at schedules. */
    cronTimezone?: string;
    /** Optional cap on total fires for cron_at schedules. */
    cronMaxFires?: number;
    /** Number of fires completed for cron_at schedules. */
    cronFiresCompleted?: number;
    result?: string;
    /** Internal opt-in status metadata; absent preserves the legacy response shape. */
    resultSource?: "response" | "orchestration";
    error?: string;
    iterations: number;
    /** If this is a sub-agent session, the parent session's ID. */
    parentSessionId?: string;
    /** Whether this is a system session (e.g. Sweeper Agent). Cannot be deleted. */
    isSystem?: boolean;
    /** Agent definition ID (e.g. "sweeper"). Links session to its agent config. */
    agentId?: string;
    /** Splash banner (terminal markup) from the agent definition. */
    splash?: string;
    /** Narrow-viewport splash variant, used when the main splash art is wider than the pane. */
    splashMobile?: string;
    /**
     * The viewer's private group placement for this session's tree root.
     * Placement is viewer-scoped, so this is only populated when the listing
     * carries a placement viewer (worker-side listings have none).
     */
    viewerGroupId?: string;
    /** Short live summary for discovery/session lists. */
    shortSummary?: string;
    /** Structured live summary state. */
    summaryState?: SessionSummaryState;
    /** Last time summaryState/shortSummary was updated. */
    summaryUpdatedAt?: Date;
    /** Authenticated user associated with this session when available. */
    owner?: SessionOwnerInfo;
    /** Latest known context-window usage snapshot for this session. */
    contextUsage?: SessionContextUsage;
    /** Root of this session's spawn tree (worker-side listings). */
    rootSessionId?: string;
    /** Identity sessions: "user" = bound to its owner's identity; reachable only from its own tree. */
    identityMode?: "default" | "user";
}

export interface CronSchedule {
    intervalSeconds: number;
    reason: string;
}

// ─── Orchestration Input ─────────────────────────────────────────

/** Regeneration pipeline state (session regen, orch 1.0.67+). */
export interface RegenState {
    /** Lifecycle command id — scopes every storage object the attempt produces. */
    attemptId: string;
    stage: "requested" | "archived" | "distilling" | "distilled" | "flipping";
    requestedAtMs: number;
    trigger: "operator" | "tool" | "parent" | "policy";
    /** Server-stamped requester (sender key for tool, parent session id for parent). */
    requestedBy?: string;
    /** Quoted, length-capped handoff text (untrusted distiller input). */
    handoff?: string;
    /**
     * Distilling instructions (≤4000): HOW to distill, from the user or the
     * requesting agent. Untrusted-fenced in the distiller prompt; embedded as
     * requesterInstructions in deterministic packages.
     */
    instructions?: string;
    /** "llm" (default — service-session distiller) or "deterministic". */
    distillMode?: "llm" | "deterministic";
    /** Requester's model OVERRIDE (input to spawn + deterministic fallback); never mutated. */
    distillerModel?: string;
    /** Model the distiller actually RESOLVED to (telemetry / boundary); set at spawn. */
    distillerModelResolved?: string;
    /** Service session performing the LLM distillation (stage "distilling"). */
    distillerSessionId?: string;
    /** ms when the distiller session was spawned — bounds the poll deadline. */
    distillStartedAtMs?: number;
    /** Optional replacement model applied to the reborn session at the flip. */
    model?: string;
    archiveArtifactId?: string;
    packageArtifactId?: string;
    /** Rendered bootstrap prompt produced by the distill stage. */
    bootstrap?: string;
}

/** Post-flip boundary record carried through the regenerate continue-as-new. */
export interface PendingEpochCommit {
    fromEpoch: number;
    toEpoch: number;
    attemptId: string;
    trigger: string;
    /** ms when the attempt was accepted — feeds last_regen_stats.totalMs. */
    requestedAtMs?: number;
    archiveArtifactId?: string;
    packageArtifactId?: string;
    turnsArchived?: number;
    compactionsArchived?: number;
    archiveMs?: number;
    distillMs?: number;
    /** How the package was produced: "llm" (service-session distiller) or "deterministic". */
    distillMode?: string;
    /** Model label the distiller ran on (or "(deterministic)"/fallback labels). */
    distillerModel?: string;
    /** The distiller service session, when an LLM distillation ran. */
    distillerSessionId?: string;
}

export interface OrchestrationInput {
    sessionId: string;
    config: SerializableSessionConfig;
    /**
     * Version of the orchestration handler that produced this input snapshot.
     * New starts set this to the latest version; continue-as-new handoffs stamp
     * the source version before targeting the shared latest handler.
     */
    sourceOrchestrationVersion?: string;
    // Carried across continueAsNew
    iteration?: number;
    /** Transcript epoch (session regeneration, 1.0.67+). 0/absent = original SDK session. */
    transcriptEpoch?: number;
    /** One-shot: the next turn is the first of a fresh epoch (dispatches as runTurn2). */
    epochStartPending?: boolean;
    /** In-flight regeneration pipeline state, carried across non-flip CANs. */
    regen?: RegenState;
    /** Post-flip boundary record; consumed by the new execution's first drain. */
    pendingEpochCommit?: PendingEpochCommit;
    /** state.iteration at the current epoch's start — min-age gate baseline. */
    epochStartIteration?: number;
    /** Epoch-ms of the last completed flip — the agent-initiated cooldown baseline. */
    lastRegenAtMs?: number;
    responseVersion?: number;
    commandVersion?: number;
    affinityKey?: string;
    /** Internal: preserve the current worker affinity across the next hydration attempt. */
    preserveAffinityOnHydrate?: boolean;
    needsHydration?: boolean;
    blobEnabled?: boolean;
    prompt?: string;
    /** Image attachment refs riding a carried prompt across continue-as-new (1.0.65+). */
    attachments?: PromptAttachmentRef[];
    /** 1.0.81: the client message ids of a carried prompt (the retry of a failed turn), so its receipt matches the sender's outbox. */
    clientMessageIds?: string[];
    /** 1.0.81: who sent the carried prompt (the retry of a failed turn). */
    sender?: import("./message-sender.js").MessageSender;
    /** Internal: require the next prompt turn to use a specific tool if available. */
    requiredTool?: string;
    /** Internal: system guidance carried alongside the next prompt without becoming user text. */
    systemPrompt?: string;
    /** Internal: one-shot current-model guidance attached to the next real prompt after a model switch. */
    runtimeModelNotice?: string;
    /** Internal: non-retryable turn error kept visible until the next user prompt. */
    blockedError?: { message: string; authFailure?: boolean };
    /** Internal: pending prompt is a bootstrap message, not a user-authored prompt. */
    bootstrapPrompt?: boolean;
    /** Internal: the pending prompt was produced by a recurring cron/cron_at timer fire. */
    cycleOrigin?: "cron" | "cron_at";
    // Thresholds
    /** Seconds above which wait/cron timers proactively dehydrate. Default: 29. */
    dehydrateThreshold?: number;
    idleTimeout?: number;
    inputGracePeriod?: number;
    /**
     * Session lifecycle protocol (1.0.57+): last committed snapshot-store
     * version, recorded from each runTurn result and threaded through
     * continue-as-new. 0 = no commit recorded yet.
     */
    snapshotVersion?: number;
    /** Timestamp (ms) when the next title summarization should fire. 0 = not yet scheduled. */
    nextSummarizeAt?: number;
    /** How many consecutive retries have been attempted for the current prompt. */
    retryCount?: number;
    /** The user's original task-defining prompt, preserved to survive LLM truncation. */
    taskContext?: string;
    /** Original system message before task context injection (avoids double-appending). */
    baseSystemMessage?: string | { mode: "append" | "replace"; content: string };
    /** Seconds between periodic checkpoints (blob upload without losing session pin). -1 = disabled. */
    checkpointInterval?: number;
    /** Custom message prepended to the user prompt on rehydration (after worker death). */
    rehydrationMessage?: string;
    /** Safety net: true if the previous turn was a forgotten-timer nudge. Prevents infinite nudge loops. */
    forgottenTimerNudged?: boolean;
    /** Active recurring schedule set by the cron tool. */
    cronSchedule?: CronSchedule;
    /** Active wall-clock recurring schedule set by the cron_at tool. */
    cronAtSchedule?: import("./cron-at.js").CronAtSchedule;
    /** Latest known context-window usage snapshot captured from session events. */
    contextUsage?: SessionContextUsage;
    /** Most recently accepted client message ids, oldest to newest (max 20). */
    recentClientMessageIds?: string[];
    /**
     * 1.0.81: cancelled or converted client message ids whose prompt has not
     * been dropped yet, oldest to newest (max 200). Carried so a cancel or a
     * conversion still drops its prompt after continue-as-new.
     */
    cancelledMessageIds?: string[];

    // ─── Multi-writer attribution (security model) ───────────
    /** Distinct sender identity keys observed on sender-carrying messages. */
    observedSenderKeys?: string[];
    /** True once a non-owner sender (or a second distinct sender) appeared. */
    multiWriter?: boolean;
    /** Whether the [SHARED SESSION] preamble has been issued to the agent. */
    sharedPreambleSent?: boolean;
    /** Owner display name learned from an owner-relation sender. */
    ownerDisplay?: string;

    // ─── Flat event loop state (v1.0.32+) ───────────────────
    /** Timer state carried across continueAsNew for the flat event loop. */
    activeTimerState?: {
        remainingMs: number;
        reason: string;
        // 1.0.80 also writes "workspace_retry" here (through a cast): the union
        // stays as it was because frozen handlers type-check against it.
        type: "wait" | "cron" | "idle" | "agent-poll" | "input-grace";
        originalDurationMs?: number;
        shouldRehydrate?: boolean;
        /** 1.0.80: the gate behind a wait timer, carried so it survives continue-as-new. */
        gate?: "budget" | "workspace" | "first_message";
        waitPlan?: { shouldDehydrate: boolean; resetAffinityOnDehydrate: boolean; preserveAffinityOnHydrate: boolean };
        content?: string;
        question?: string;
        choices?: string[];
        allowFreeform?: boolean;
        agentIds?: string[];
    };
    /** Agent IDs being waited on (for wait_for_agents across CAN). v1.0.32+. */
    waitingForAgentIds?: string[];
    /** Pending input_required question context (for answer routing after CAN). v1.0.32+. */
    pendingInputQuestion?: { question: string; choices?: string[]; allowFreeform?: boolean; iteration?: number };
    /**
     * Prompts the budget gate refused before their turn could run, carried
     * across continue-as-new so a queued message survives a paused session's
     * epoch boundary. Each was durably recorded as a user.message at stash
     * time; the next turn that actually runs replays them. v1.0.70+.
     */
    budgetStash?: Array<{ prompt: string; clientMessageIds?: string[]; requiredTool?: string; attachments?: PromptAttachmentRef[]; sender?: import("./message-sender.js").MessageSender; olderCarry?: boolean }>;
    /**
     * 1.0.91 (identity model step A, Security round 6): written by every 1.0.91 continue-as-new. Its pending prompt and
     * held prompts were carried with every follow-up kept apart from a queued session or Workflow message. An input
     * without it comes from an older execution, which merged follow-ups into such a message: that message cannot be
     * split, so it is quarantined (never released) and one generic wake runs in its place.
     */
    queuedMessagesSeparated?: boolean;
    /** 1.0.91: the pending prompt is still an older execution's (not yet consumed); see queuedMessagesSeparated. */
    pendingPromptOlderCarry?: boolean;
    /**
     * Session turn control (1.0.81+): steers accepted too late for their turn,
     * carried into the next turn that uses them. Already recorded; never
     * recorded again.
     */
    carriedSteers?: LateSteer[];
    /**
     * 1.0.81+: the snapshot turnKey of a runTurn attempt that threw. The retry
     * of that same turn sends it again, so when the attempt had already
     * committed its snapshot the worker's preamble adopts the saved result
     * instead of running and committing the turn a second time. Carried only
     * by the retry's continue-as-new; never reused for a new prompt or after
     * a give-up.
     */
    thrownTurnKey?: string;
    // ─── Session workspaces (1.0.80) ─────────────────────────
    /** Rises by one on every workspace set or clear. Absent = 0. */
    workspaceRevision?: number;
    /** `unavailable` while a workspace wait holds prompts. */
    workspaceStatus?: { state: "ready" | "unavailable"; code?: string };
    /** The changed-cwd note for the next turn of any kind that gets past the workspace check. */
    workspaceNotice?: string;
    /** The notes of turns the workspace check refused, for the next turn that gets past it. */
    workspaceHeldNote?: string;
    /** 1.0.90: the name of the turn that a gate refused. */
    heldTurnName?: string;
    /** 1.0.90: the turns that can have run a command for the held prompts and note. */
    earlierTurnNames?: string[];
    /** A cleared workspace is still owed a release on the worker that holds the session. */
    workspaceReleasePending?: boolean;
    /** Retry state behind a held workspace wait. */
    workspaceRetry?: { step: number; failures: { workerNodeId: string; count: number } };
    /** Test only: the workspace retry schedule in milliseconds. */
    workspaceRetryScheduleMs?: number[];
    /** Saved interrupted wait timer. The orchestration auto-resumes after the LLM responds. v1.0.32+. */
    interruptedWaitTimer?: {
        remainingSec: number;
        reason: string;
        shouldRehydrate: boolean;
        waitPlan?: { shouldDehydrate: boolean; resetAffinityOnDehydrate: boolean; preserveAffinityOnHydrate: boolean };
        budget?: boolean;
        gate?: "budget" | "workspace";
    };
    /** Saved interrupted cron timer. The orchestration auto-resumes the remaining time unless cron is explicitly reset. */
    interruptedCronTimer?: {
        remainingMs: number;
        reason: string;
        originalDurationMs?: number;
        shouldRehydrate?: boolean;
    };
    /** Buffered child updates waiting to be coalesced into a single parent turn. */
    pendingChildDigest?: {
        startedAtMs: number;
        ready?: boolean;
        updates: Array<{
            sessionId: string;
            updateType: string;
            content?: string;
            state?: "running" | "idle" | "completed" | "failed" | "cancelled";
            next?: string;
            summary?: string;
            cycleOrigin?: "cron" | "cron_at";
            cycleStatus?: CycleReportStatus;
            verdict?: ChildSessionVerdict;
            observedAtMs: number;
        }>;
    };
    /**
     * 1.0.82: child updates whose status lookup was put off because user work
     * was queued (the lookup would have delayed it). Settled from the listing
     * of children taken after the next turn. One entry per child, latest
     * update type.
     */
    deferredChildProbes?: Array<{
        sessionId: string;
        updateType: string;
        expectingReport?: boolean;
    }>;
    /** Graceful shutdown state carried across continueAsNew while child sessions drain. */
    pendingShutdown?: {
        mode: "done" | "cancel" | "delete";
        reason: string;
        startedAtMs: number;
        deadlineAtMs: number;
        targetAgentIds: string[];
        commandId?: string;
        /** Runtime-stamped parent that requested cleanup; never inferred from the reason. */
        requestedBy?: string;
    };

    // ─── Durable signals (1.0.89+) ───────────────────────────
    /** Active `wait_for_signal` or `wait_for_any` park carried across continue-as-new. */
    pendingSignalWait?: import("./session-signals.js").PendingSignalWait;
    /** True while a `wait_for_signal` park is suspended for an interrupting turn. */
    signalWaitInterrupted?: boolean;
    /** Recently accepted signal IDs for idempotency deduplication (max 128). */
    recentSignalIds?: string[];
    /** Most recent `wait_for_any` race outcome for observability. */
    lastSignalRaceOutcome?: import("./session-signals.js").SignalRaceOutcome;

    // ─── Sub-agent state ─────────────────────────────────────
    /** Tracked sub-agents spawned by this orchestration. Carried across continueAsNew. */
    subAgents?: SubAgentEntry[];
    /**
     * Child-side flag: this session has already delivered its first
     * completion report to its parent. The first final answer of a spawned
     * child always notifies the parent regardless of the wake policy — a
     * task child that finishes silently strands the parent (observed live:
     * a 72-minute hole ended only by a human poke). Carried across
     * continueAsNew.
     */
    reportedFirstCompletionToParent?: boolean;
    /** 1.0.90: a system agent whose first message has not worked yet. */
    firstMessageOwed?: boolean;
    failureTold?: true;
    /** Durable queue of additional tool actions emitted in the same LLM turn. */
    pendingToolActions?: TurnAction[];
    /** One already-dequeued inbound message to replay first after continueAsNew. */
    pendingMessage?: unknown;
    /** If this is a sub-agent, the parent session ID (for sending updates back via SDK). */
    parentSessionId?: string;
    /** @deprecated Use parentSessionId. Kept for backward compat with frozen orchestration versions. */
    parentOrchId?: string;
    /** Current nesting level (0 = root, 1 = child, 2 = grandchild). Used to enforce max depth. */
    nestingLevel?: number;
    /** Whether this is a system session (e.g. Sweeper Agent). System sessions skip title summarization. */
    isSystem?: boolean;
    /** Agent definition ID bound to this session (e.g. "supervisor"). Used for policy validation. */
    agentId?: string;
    /** Session creation policy (loaded from session-policy.json). */
    sessionPolicy?: SessionPolicy;
    /** Names of all loaded non-system agents. Used by orchestration to validate policy. */
    allowedAgentNames?: string[];
}

/** A sub-agent entry tracked in the parent orchestration's state. */
export interface SubAgentEntry {
    /** The child orchestration ID (e.g. "session-<guid>"). */
    orchId: string;
    /** The session ID portion. */
    sessionId: string;
    /** Short description of the task assigned to this sub-agent. */
    task: string;
    /** Last known status of the sub-agent. */
    status: "running" | "waiting" | "completed" | "failed" | "cancelled" | "idle" | "input_required";
    /** Final result content (set when status becomes completed). */
    result?: string;
    /**
     * True from spawn until the child's first substantive report reaches the
     * parent (completion update, failure, or observed quiescence). Lets the
     * orchestration surface "all children went quiet while a report was still
     * expected" instead of waiting for a human to poke.
     */
    expectsReport?: boolean;
    /** Named agent ID (e.g. "sweeper", "resourcemgr") for dedup guards. */
    agentId?: string;
    /** Last known child contract for autonomous parent wake policy decisions. */
    contract?: Record<string, unknown>;
}

// ─── Session Policy ──────────────────────────────────────────────

/**
 * App-level session creation policy. Loaded from `session-policy.json`
 * in a plugin directory. Controls which sessions can be created and deleted.
 */
export interface SessionPolicy {
    version: 1;
    creation?: {
        /** "allowlist" = only loaded non-system agents; "open" = current behavior. Default: "open". */
        mode?: "allowlist" | "open";
        /** Whether generic (blank, no agent) sessions are allowed. Default: true. */
        allowGeneric?: boolean;
        /** Preferred named agent for app UIs; hosts may use it as a picker/default selection hint. */
        defaultAgent?: string;
        /** PilotSwarm-bundled optional named agents to make available in this app. */
        bundledAgents?: string[];
    };
    deletion?: {
        /** Whether system sessions are protected from deletion. Default: true. */
        protectSystem?: boolean;
    };
}

// ─── Client Options ──────────────────────────────────────────────

// ─── Worker Options ──────────────────────────────────────────────

export interface PilotSwarmWorkerOptions {
    store: string;
    /**
     * Script states in workflow sessions. On unless turned off here
     * (`enabled: false`) or with `PILOTSWARM_WORKFLOW_SCRIPTS=0` (or false,
     * no, off): a workflow's scripts run as child processes on the worker's
     * Node with its permission model (file access limited to the script's own
     * folder, no child processes) and without the worker's environment. A
     * worker with them off still runs the controller and fails each new
     * workflow that has script states at its start, with a clear message.
     */
    workflowScripts?: {
        enabled?: boolean;
    };
    /**
     * Which Workflow step kinds every session may run, whatever its identity,
     * in the PILOTSWARM_WORKFLOW_STEP_KINDS format (`default=agent,script`;
     * step-kind-policy.ts). Overrides that variable; null is no limit. Whether
     * Owner-bound trees run Workflows at all follows the identity's policy.features.workflows.
     * A malformed value (or a retired mode name) stops the worker at start.
     */
    workflowStepKinds?: string | null;
    /**
     * @deprecated Retired: what a session may use is declared per identity (registerIdentity policy.features). Any value
     * stops the worker at construction (USER_SESSION_SETTINGS_RETIRED).
     */
    userSessionSettings?: never;
    /**
     * The visibleTo list of each built-in tool (PilotSwarm's own tools and the Copilot CLI built-ins in
     * COPILOT_CLI_BUILTIN_TOOL_NAMES), by built-in name. A built-in always runs as the default identity; a present key
     * replaces its whole visibleTo list with registered identity ids ([] admits nobody, the default identity included), an
     * absent key keeps ["default"]. Example: `{ bash: ["default", "reader"], web_fetch: [] }`.
     *
     * Validated at construction, right after the identity registry is sealed: a key that is not a built-in (deployment
     * tools and MCP servers use declareToolIdentity()), a value that is not an array, or an unregistered or repeated id
     * stops the worker before it serves. Every PilotSwarm built-in counts, including the tools it defines only at start()
     * or per session (PILOTSWARM_BUILTIN_TOOL_NAMES). Dispatch refuses a caller outside the list (TOOL_CALLER_DENIED).
     */
    toolScopeOverrides?: import("./identity-registry.js").ToolScopeOverrides;
    /**
     * @internal Test-only tuning. Every worker serves the full Workflow engine (the Workflow controller and session orchestration
     * 1.0.83's intake and request turns; workflow/milestone-worker.ts), so nothing here turns it on or off.
     * `intakeAdmissionRetryDelaysMs` replaces the in-place waits of the intake admission's transient retries
     * (intake-admission.ts).
     */
    testOptions?: { intakeAdmissionRetryDelaysMs?: readonly number[] };
    /**
     * Fact key prefixes reserved for tools, in addition to the built-in
     * `tools/`. No agent can read, write, delete or search under them; a
     * worker-registered tool reaches them through `invocation.facts`.
     */
    reservedFactPrefixes?: string[];
    /** GitHub token. Required unless a custom `provider` is specified. */
    githubToken?: string;
    logLevel?: "none" | "error" | "warning" | "info" | "debug" | "all";
    waitThreshold?: number;
    maxSessionsPerRuntime?: number;
    sessionIdleTimeoutMs?: number;
    /**
     * Duroxide work-item (activity) lock timeout (ms). Governs how fast a
     * crashed worker's in-flight activities are re-dispatched elsewhere.
     * Default 10 000; fault-injection tests shrink it so kill/recovery cycles
     * run in seconds. Env: `PILOTSWARM_WORKER_LOCK_TIMEOUT_MS`.
     *
     * Every lock below works the same way. A running item renews its lock
     * `renewal buffer` ms before the lock expires, so the buffer is the
     * longest stall (a blocked event loop, a paused database) the item
     * survives without losing its lock. Locks of 15 s or more use the buffer;
     * shorter locks renew at half their timeout, rounded up to whole seconds
     * (at least 1 s), and ignore it (duroxide 0.1.32); the PostgreSQL
     * provider extends a lock by whole seconds (duroxide-pg 0.1.38). So a
     * lock under 2 s, or one that is not a whole number of seconds, cannot be
     * renewed reliably: an activity that runs longer loses it, is stopped and
     * runs again until it is given up. Use whole seconds of at least 2.
     */
    workerLockTimeoutMs?: number;
    /**
     * Activity lock renewal buffer (ms). Default: 75% of a lock timeout of
     * 15 s or more, otherwise unset. Env: `PILOTSWARM_WORKER_LOCK_RENEWAL_BUFFER_MS`.
     */
    workerLockRenewalBufferMs?: number;
    /**
     * Orchestration lock timeout (ms): how long an orchestration turn may hold
     * its instance before another worker can take it. Default 60 000.
     * Env: `PILOTSWARM_ORCHESTRATOR_LOCK_TIMEOUT_MS`.
     */
    orchestratorLockTimeoutMs?: number;
    /**
     * Orchestration lock renewal buffer (ms). Default: 75% of the timeout
     * (45 000 for the default timeout). Env: `PILOTSWARM_ORCHESTRATOR_LOCK_RENEWAL_BUFFER_MS`.
     */
    orchestratorLockRenewalBufferMs?: number;
    /**
     * Duroxide session lock timeout (ms), the reclaim floor for session-pinned
     * work. Default: duroxide's. Env: `PILOTSWARM_SESSION_LOCK_TIMEOUT_MS`.
     */
    sessionLockTimeoutMs?: number;
    /**
     * Session lock renewal buffer (ms). Default: 75% of a configured session
     * lock timeout of 15 s or more, otherwise duroxide's.
     * Env: `PILOTSWARM_SESSION_LOCK_RENEWAL_BUFFER_MS`.
     */
    sessionLockRenewalBufferMs?: number;
    workerNodeId?: string;
    /**
     * Dynamically install registry agent packages
     * (docs/proposals/agent-packages.md). When set, the worker materializes
     * every enabled package's active version into `cacheDir` before plugin
     * loading completes, and re-converges on registry-epoch changes without
     * a restart. Off by default — zero behavior change unless opted in.
     */
    agentPackages?: {
        /** Unpack cache. Default: <sessionStateDir>/../agent-packages */
        cacheDir?: string;
        /**
         * Registry heartbeat interval (ms) — the worker-registry beat that
         * also converges agent packages. Default 20 000; 0 disables the
         * timer (manual refreshAgentPackages only).
         */
        refreshIntervalMs?: number;
    };
    /**
     * Worker-registry pool (docs/proposals/worker-registry.md): directive
     * targeting + operator grouping. Default "default".
     */
    workerPool?: string;
    /** Worker-registry owner principal — user-owned workers (laptops). */
    workerOwner?: { provider: string; subject: string } | null;
    /** Azure Blob Storage connection string for the built-in blob-backed session store. */
    blobConnectionString?: string;
    /** Blob container name for the built-in blob-backed session store. */
    blobContainer?: string;
    /**
     * Account-level URL (`https://<account>.blob.core.windows.net`) used
     * when Blob managed identity is enabled. Ignored otherwise.
     */
    blobAccountUrl?: string;
    /**
     * Blob-only auth override. Defaults to `useManagedIdentity` for
     * compatibility. Set true with useManagedIdentity=false to keep
     * Blob workload identity while using a password-authenticated database.
     */
    blobUseManagedIdentity?: boolean;
    /**
     * Opt into database managed identity and, unless overridden by
     * `blobUseManagedIdentity`, Azure Blob Storage. For Blob, when enabled,
     * `blobAccountUrl` is required and `blobConnectionString` is ignored;
     * the worker uses `DefaultAzureCredential` (workload identity in AKS,
     * `az login` / env-var creds locally). SAS URL generation will throw
     * `NotSupportedInManagedIdentityMode` — callers must proxy artifact
     * downloads through the worker.
     *
     * Also routes CMS + facts pools through the AAD pg-pool factory:
     * tokens are minted via `DefaultAzureCredential` and pg invokes the
     * `password` callback on every new physical connection. The duroxide
     * orchestration store goes through duroxide-node's native Entra path
     * (`PostgresProvider.connectWithSchemaAndEntra`, available since
     * duroxide-node 0.1.25), which resolves credentials in Rust via its
     * own chain (WorkloadIdentity → ManagedIdentity → DeveloperTools).
     */
    useManagedIdentity?: boolean;
    /**
     * Override URL used by CMS + facts pools. Defaults to `store`. When
     * `useManagedIdentity` is `true` this should be the passwordless URL
     * whose `user@` segment is the AAD principal name registered as a
     * Postgres administrator.
     */
    cmsFactsDatabaseUrl?: string;
    /**
     * AAD principal name (UAMI display name / SP appId / user UPN) used
     * as the Postgres role when authenticating via token. Defaults to
     * the `user` field parsed from `cmsFactsDatabaseUrl`. Only consulted
     * when `useManagedIdentity` is `true`.
     */
    aadDbUser?: string;
    /**
     * Same-worker native Copilot delegation. Always on: unset, "off" and
     * "sync" all mean "sync" (an explicit "off" logs one warning per process).
     * Default: PILOTSWARM_NATIVE_SUBAGENTS, then sync.
     */
    nativeSubagents?: "off" | "sync";

    /**
     * Session workspaces: the application's provider. Takes precedence over
     * `workspaceRoots`. Can also be set later with `setWorkspaceProvider()`.
     */
    workspaceProvider?: WorkspaceProvider;
    /**
     * Session workspaces without an application provider: fixed roots served
     * by the built-in provider (`path` = root path + folder, adopts nothing).
     */
    workspaceRoots?: WorkspaceRoot[];
    /**
     * Optional host-supplied ToolsSandboxProvider implementations to register
     * at worker startup. Providers can also be registered later with
     * `worker.registerToolsSandboxProvider()`.
     */
    toolsSandboxProviders?: readonly ToolsSandboxProvider[];
    /** Optional startup-registered host ToolsSandbox extensions (providers + AdminContributions). */
    hostExtensions?: import("./tools-sandbox.js").ToolsSandboxHostExtensions;
    /** Optional startup-registered host AdminContribution declarations. */
    adminContributions?: readonly import("./tools-sandbox.js").AdminContribution[];

    /** Optional session state store. When set, enables durable session dehydration without Azure Blob Storage. */
    sessionStore?: SessionStateStore;

    /**
     * Wall-clock cap on a single LLM turn, in milliseconds. If a turn takes
     * longer than this it is aborted and settled as a retryable error.
    * 0 = no cap; undefined = PILOTSWARM_TURN_TIMEOUT_MS or the 20-minute default.
     */
    turnTimeoutMs?: number;

    /**
     * Inactivity watchdog for a single LLM turn, in milliseconds. If the
     * Copilot CLI subprocess emits no events for this long mid-turn, the turn
     * is settled as a retryable transport-loss error instead of hanging
     * forever on a dead subprocess. 0 = disabled; undefined = 5-minute default.
     */
    turnInactivityTimeoutMs?: number;

    /**
     * How long a pooled Copilot runtime (one `copilot` process per credential,
     * transport and workspace root) may sit with no warm session and no
     * short-lived user (a model list, a session delete) before the worker
     * stops it, in milliseconds. The next session for that key starts a fresh
     * runtime and resumes from its saved state. 0 = never stop idle runtimes;
     * undefined = PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS or 30 seconds.
     */
    copilotClientIdleStopMs?: number;

    /**
     * The Linux `oom_score_adj` (a whole number from -999 to 1000) for each
     * Copilot runtime process the worker starts. Processes the runtime starts
     * after the write, including its tools, inherit it. 1000 makes a runtime,
     * which is replaced, the OOM killer's likelier victim than the worker. It
     * is a preference, not a guarantee; see the configuration reference for
     * its limits. A value below the worker's own score is not written; when
     * the worker cannot read its own score, only 0 or more is written. The
     * worker's own score never changes. undefined =
     * PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ or none; null = none, without
     * reading the env var. Ignored elsewhere than Linux and without a runtime
     * process.
     */
    copilotRuntimeOomScoreAdj?: number | null;

    /**
     * Base directory for local session state files.
     * Default: `~/.copilot/session-state`.
     */
    sessionStateDir?: string;

    /**
     * Optional trace callback for startup diagnostics.
     * If not provided, trace messages are discarded.
     */
    traceWriter?: (msg: string) => void;

    /**
     * Resolved storage config. When supplied, this is the source of truth for
     * runtime storage and duroxide storage; legacy flat storage fields are used
     * only as compatibility inputs when this is omitted.
     */
    storageConfig?: StorageConfig;

    /**
     * Custom LLM provider (BYOK — Bring Your Own Key).
     * When specified, uses this API endpoint instead of the GitHub Copilot API.
     * Eliminates the need for a GitHub token.
     *
     * Supports OpenAI-compatible, Azure OpenAI, and Anthropic endpoints.
     */
    provider?: {
        /** Provider type. Defaults to "openai" for generic OpenAI-compatible APIs. */
        type?: "openai" | "azure" | "anthropic";
        /** API endpoint URL (e.g. https://my-resource.openai.azure.com/openai/deployments/gpt-4.1-mini) */
        baseUrl: string;
        /** API key. Optional for local providers like Ollama. */
        apiKey?: string;
        /** Azure-specific options. */
        azure?: { apiVersion?: string };
    };

    /**
     * PostgreSQL schema name for duroxide orchestration tables.
    * Default: `"ps_duroxide"`. Change this to run multiple independent
     * deployments on the same database.
     */
    duroxideSchema?: string;

    /**
     * PostgreSQL schema name for the session catalog (CMS) tables.
     * Default: `"copilot_sessions"`. Change this to isolate session
     * data across deployments sharing the same database.
     */
    cmsSchema?: string;

    /**
     * PostgreSQL schema name for the built-in facts tables.
     * Default: `"pilotswarm_facts"`. Change this to isolate durable
     * fact storage across deployments sharing the same database.
     */
    factsSchema?: string;

    // ─── EnhancedFactStore + GraphStore (optional, enhancedfactstore 07 P3) ──

    /**
     * Connection URL for an EnhancedFactStore provider (multi-signal search +
     * durable embedder), e.g. a HorizonDB cluster with pgvector/pg_textsearch/
     * pg_durable. When set (or `factsProvider: "horizon"`), the worker constructs
     * the enhanced provider instead of the default `PgFactStore`.
     * Resolution: `enhancedFactsDatabaseUrl ?? cmsFactsDatabaseUrl ?? store`.
     * Unset ⇒ today's behaviour (plain `PgFactStore`).
     */
    enhancedFactsDatabaseUrl?: string;
    /**
     * Explicit facts-store provider selector. Default inferred: `"horizon"` iff
     * `enhancedFactsDatabaseUrl` is set, else `"pg"`. Selecting `"horizon"`
    * dynamically imports `pilotswarm-horizon-store`; a missing package is a
     * clear startup error only when horizon is explicitly selected.
     */
    factsProvider?: "pg" | "horizon";
    /**
     * Schema for the enhanced facts store. Default: `"horizon_facts"`.
     */
    enhancedFactsSchema?: string;
    /**
     * Embedding endpoint for the enhanced provider's durable in-DB embedder.
     * Sourced from env (`HORIZON_EMBED_*`). When omitted, semantic search returns
     * nothing for un-embedded facts (lexical still works).
     */
    horizonEmbed?: EmbeddingEndpointConfig;

    /**
     * OPT-IN graph store target (Apache AGE). When set, the worker constructs a
     * separate `GraphStore` provider (`HorizonDBGraphStore`) and graph tools light
     * up (`!!graphStore`). May be the SAME URL as `enhancedFactsDatabaseUrl` (one
     * HorizonDB) or a distinct database. Unset ⇒ no graph store, no graph tools —
     * never selected implicitly.
     */
    graphDatabaseUrl?: string;
    /**
     * Schema/graph name for the graph store. Default: `"horizon_graph"`.
     * Apache AGE creates a Postgres schema named after the graph, so on a shared
     * database this MUST differ from the facts schema — the worker fails fast if
     * `graphSchema` collides with the facts schema on the same `graphDatabaseUrl`.
     */
    graphSchema?: string;
    /**
     * Graph-owned relational schema for namespace registry discovery metadata.
     * Default (provider): `${graphSchema}_registry`. Must differ from
     * `graphSchema`, because Apache AGE owns a Postgres schema named after the
     * graph. Env: `HORIZON_GRAPH_REGISTRY_SCHEMA`.
     */
    graphRegistrySchema?: string;
    /**
     * TTL (ms) for graph namespace list caching inside the graph provider.
     * Default 60000; set 0 to disable caching. Env:
     * `HORIZON_NAMESPACE_CACHE_TTL_MS`.
     */
    graphNamespaceCacheTtlMs?: number;

    // ─── Building Blocks ─────────────────────────────────────
    // Workers own the building blocks. Clients are thin proxies.

    /**
     * Inline app-level default instructions layered beneath the embedded
     * PilotSwarm framework base prompt.
     */
    systemMessage?: string;

    /**
     * Plugin directories to load at startup.
     * Each directory can contain:
     *   - `skills/` subdirectories with `SKILL.md` files
     *   - `agents/` directory with `.agent.md` files
     *   - `.mcp.json` file with MCP server configs
     *   - `plugin.json` manifest (optional metadata)
     *
     * The worker reads these at startup. Skills pass through the SDK's
     * `skillDirectories` session config field. Agents are PilotSwarm agents:
     * the worker binds sessions to them and starts them with its own tools.
     * They are not passed to the SDK's `customAgents`.
     * `.mcp.json` servers form the deployment MCP CATALOG: a session
     * receives a server only via its bound agent's `mcpServers:` /
     * `inheritDefaultMcpServers:` frontmatter (or a base-agent opt-in) —
     * the catalog is never applied to every session wholesale.
     */
    pluginDirs?: string[];

    /**
     * Additional skill directories (beyond plugins).
     * Each directory should contain subdirectories with `SKILL.md` files.
     * These are passed directly to the SDK's `skillDirectories` config.
     */
    skillDirectories?: string[];

    /**
     * Additional custom agents (beyond plugins).
     * Loaded like plugin agents; not passed to the SDK's `customAgents`.
     */
    customAgents?: Array<{
        name: string;
        description?: string;
        prompt: string;
        tools?: string[] | null;
        skills?: string[];
        nativeTaskTools?: import("./native-task-policy.js").NativeTaskTools;
        schemaVersion?: number;
    }>;

    /**
     * Additional MCP server configs (beyond plugins). These keep their
     * legacy every-session semantics: they join the deployment catalog AND
     * are applied to every session. Prefer plugin `.mcp.json` entries with
     * per-agent frontmatter declarations (or the `"default": true` tag) for
     * scoped grants.
     */
    mcpServers?: Record<string, any>;

    /**
     * Path to a `model_providers.json` file.
     * Defines multiple LLM providers (GitHub Copilot, Azure OpenAI, OpenAI, Anthropic)
     * each with their own endpoints, API keys, and available models.
     *
     * If not specified, auto-discovers `.model_providers.json` in cwd or /app/.
     * Falls back to legacy env vars (LLM_ENDPOINT, GITHUB_TOKEN) if no file found.
     */
    modelProvidersPath?: string;

    /**
     * Disable SDK-bundled management agents (pilotswarm, resourcemgr, sweeper).
     * Default: false. Set to true for headless/minimal deployments.
     */
    disableManagementAgents?: boolean;
}

// ─── Client Options ──────────────────────────────────────────────

/**
 * Direct-mode client options (`{ store }`): the client connects straight to
 * the datastore. This mode is for trusted server-side embedding (the portal
 * host, workers) and internal testing. Applications and remote callers use
 * web mode instead — `new PilotSwarmClient({ apiUrl })` — which requires no
 * database or storage credentials (see `PilotSwarmWebOptions`).
 */
export interface PilotSwarmClientOptions {
    /** PostgreSQL connection string. PilotSwarm requires PostgreSQL for CMS and facts. */
    store: string;
    /** Provider type catalog used to resolve and stamp exact session models. */
    modelProvidersPath?: string;
    /**
     * Client-created sessions are always started with durable session state enabled.
     * Durability is backed by the worker's configured session store (blob or local filesystem).
     */
    waitThreshold?: number;
    dehydrateThreshold?: number;
    dehydrateOnInputRequired?: number;
    /** Seconds to keep an idle top-level session warm before dehydrating. Default: 60. */
    dehydrateOnIdle?: number;

    /**
     * Optional trace callback for startup diagnostics.
     * If not provided, trace messages are discarded.
     */
    traceWriter?: (msg: string) => void;
    /** Optional startup-registered host ToolsSandbox extensions (providers). */
    hostExtensions?: import("./tools-sandbox.js").ToolsSandboxHostExtensions;
    /** Optional startup-registered ToolsSandbox providers. */
    toolsSandboxProviders?: readonly import("./tools-sandbox.js").ToolsSandboxProvider[];
    /** Optional WorkspaceProvider for resolving and pinning default folders on managed session creation. */
    workspaceProvider?: WorkspaceProvider;

    /**
     * Resolved storage config. Must match the worker. When supplied, this is
     * the source of truth for CMS/facts and duroxide storage.
     */
    storageConfig?: StorageConfig;

    /** Seconds between periodic checkpoints (blob upload without losing session pin). -1 = disabled. */
    checkpointInterval?: number;

    /** Custom message prepended to the user prompt on rehydration (after worker death). */
    rehydrationMessage?: string;

    /**
     * PostgreSQL schema name for duroxide orchestration tables.
    * Default: `"ps_duroxide"`. Must match the worker's `duroxideSchema`.
     */
    duroxideSchema?: string;

    /**
     * PostgreSQL schema name for the session catalog (CMS) tables.
     * Default: `"copilot_sessions"`. Must match the worker's `cmsSchema`.
     */
    cmsSchema?: string;

    /**
     * PostgreSQL schema name for the built-in facts tables.
     * Default: `"pilotswarm_facts"`. Must match the worker's `factsSchema`.
     */
    factsSchema?: string;

    /**
     * EnhancedFactStore connection URL (enhancedfactstore 07 P3). Must match the
     * worker's `enhancedFactsDatabaseUrl` so the client's facts cleanup targets
     * the same store. Unset ⇒ facts live on `cmsFactsDatabaseUrl ?? store`.
     */
    enhancedFactsDatabaseUrl?: string;
    /** Facts provider selector — must match the worker. Inferred from
     * `enhancedFactsDatabaseUrl` when omitted. */
    factsProvider?: "pg" | "horizon";
    /** Enhanced facts schema — must match the worker's `enhancedFactsSchema`. */
    enhancedFactsSchema?: string;

    /**
     * Session creation policy. Typically set by the worker and forwarded
     * to co-located clients. Controls which sessions can be created.
     */
    sessionPolicy?: SessionPolicy;

    /**
     * Names of loaded non-system agents. Set by the worker and forwarded
     * to co-located clients for client-side policy validation.
     */
    allowedAgentNames?: string[];

    /**
     * Use AAD/Managed Identity for Postgres auth (CMS + facts) and Azure
     * Storage. When `true`, `cmsFactsDatabaseUrl` (or `store`) must be a
     * passwordless URL — the auth token is minted at connect time via
     * `DefaultAzureCredential` (see `pg-pool-factory.ts`). When `false` or
     * unset, the password embedded in `store` is used (legacy path —
     * `scripts/deploy-aks.sh` and local development). Mirrors the same
     * field on `PilotSwarmWorkerOptions`.
     */
    useManagedIdentity?: boolean;

    /**
     * Optional separate URL for CMS + facts pools. When unset, `store` is
     * reused. When `useManagedIdentity` is `true` this should be the
     * passwordless URL (e.g. `postgresql://<aad-user>@<host>/<db>?sslmode=require`).
     */
    cmsFactsDatabaseUrl?: string;

    /**
     * Override the AAD principal name used as the Postgres `user` when
     * minting tokens. Defaults to the `user` field parsed from the URL.
     * Only consulted when `useManagedIdentity` is `true`.
     */
    aadDbUser?: string;
}

// ─── User Input ──────────────────────────────────────────────────

export interface UserInputRequest {
    question: string;
    choices?: string[];
    allowFreeform?: boolean;
}

export interface UserInputResponse {
    answer: string;
    wasFreeform: boolean;
}

export type UserInputHandler = (
    request: UserInputRequest,
    invocation: { sessionId: string }
) => Promise<UserInputResponse> | UserInputResponse;

// ─── Command Messages ────────────────────────────────────────────

export interface CommandMessage {
    type: "cmd";
    cmd: string;
    args?: Record<string, unknown>;
    id: string;
    /**
     * Server-stamped sender identity (session regeneration owner-gate).
     * Stamped by the worker-side control bridge from the runTurn activity
     * input's authoritative sender — NEVER an LLM- or client-supplied value.
     */
    sender?: Record<string, unknown>;
    /** Parent-initiated commands: the requesting parent's session id. */
    requestedBy?: string;
}

export interface CommandResponse {
    id: string;
    cmd: string;
    result?: unknown;
    error?: string;
}

// ─── KV-Backed Response Channel ────────────────────────────────

export const RESPONSE_VERSION_KEY = "meta.responseVersion";
export const COMMAND_VERSION_KEY = "meta.commandVersion";
export const RESPONSE_LATEST_KEY = "response.latest";

export function commandResponseKey(cmdId: string): string {
    return `command.response.${cmdId}`;
}

// ─── Stop Turn ───────────────────────────────────────────────────

/**
 * Turn-scoped stop queue name. The session orchestration races the in-flight
 * `runTurn` activity against a dequeue on this queue; scoping the queue name
 * to the turn index makes stale stop events structurally unable to kill a
 * later turn (a race loser is dropped and cannot be un-dropped).
 */
export function stopTurnQueueName(turnIndex: number): string {
    return `stopTurn.${turnIndex}`;
}

/** Payload enqueued on the turn-scoped stop queue by stopSessionTurn(). */
export interface StopTurnEventPayload {
    /** Command id used for the KV command-response channel. */
    id: string;
    reason?: string;
    requestedAt?: number;
}

/** Result of the worker-local abortTurn activity. */
export interface AbortTurnResult {
    outcome: "stopped" | "stop_forced" | "no_active_turn";
    turnIndex?: number;
    detail?: string;
}

/** Client-facing result of stopSessionTurn(). */
export interface StopTurnResult {
    /**
     * `too_late`: the Stop was accepted after the turn's model run finished
     * (turn-control path only). `stop_forced`: legacy path only.
     * `timeout` with `controlSeq`: the Stop was accepted and is still open,
     * for example during a thrown-error retry backoff; it applies when the
     * retry starts.
     */
    outcome: "stopped" | "stop_forced" | "no_active_turn" | "timeout" | "too_late";
    turnIndex?: number;
    detail?: string;
    /** Turn-control path: the position of the accepted `user.stop` event. */
    controlSeq?: number;
}

// ─── Session turn control (Stop and Steer through the CMS) ──────

export type TurnControlKind = "steer" | "stop";

/** One open control of a turn, in position order. */
export interface TurnControl {
    /** The control's `session_events.seq`. */
    seq: number;
    kind: TurnControlKind;
    /** The steer text, or the Stop reason. */
    text: string;
    /** When the control was accepted (database clock, ISO 8601). */
    createdAt: string;
}

export type TurnControlOutcome = "delivered" | "carried" | "not_delivered" | "stopped" | "too_late";

/** A steer accepted for a turn but not delivered in it. */
export interface LateSteer {
    seq: number;
    text: string;
}

export type TurnControlRefusal =
    | "no_turn"
    | "legacy_turn"
    | "not_found"
    | "too_many"
    | "request_id_reused"
    | "steering_disabled"
    /** The queued message a Steer would replace already reached a turn (migration 0083). */
    | "already_received";

/** Answer of the control-add procedure. A retry with the same request id gets the first answer and `repeat`. */
export type TurnControlAddResult =
    | { seq: number; turn: number; repeat?: true }
    | { refused: TurnControlRefusal };

/** Answer of turn start (T3). */
export type TurnStartResult =
    | { stale: true }
    | {
        /** A stopped outcome was already recorded. Open Stops remain in controls. */
        stopped: boolean;
        controls: TurnControl[];
    };

/** One running turn of the worker's batched look. */
export interface TurnLookInput {
    sessionId: string;
    turn: number;
    /** Controls at or below this position were already applied. */
    after: number;
}

export interface TurnLookRow {
    sessionId: string;
    turn: number;
    controls: TurnControl[];
}

/** How the turn ended, as turn end (T8) needs it. */
export type TurnEndKind = "stopped" | "error" | "other";

/** Answer of turn end (T8). Recomputed on every call. */
export interface TurnEndResult {
    stopped: boolean;
    late: LateSteer[];
    /** Queued messages replaced by this turn's delivered converted steers. */
    replaced: string[];
}

/** Options of turn end (worker T8). */
export interface TurnEndOptions {
    /**
     * A continued workflow session's turn (review RT-D2): its turn visit, exactly the one live admission uses (the read turn
     * visit's node execution, inherited included; null when it names none). An open Stop that names another visit gets
     * too_late, under the session row's lock and in the same transaction as the end. Absent for every other turn.
     */
    visitFence?: { visit: string | null };
    /** The name of the turn in the sandbox of its session: this write also orders the end of its commands. */
    sandboxTurnId?: string;
    /** `epoch.turn` of this turn, as at the start of its call ids. */
    sandboxTurnNumber?: string;
    /** This attempt, if it started the turn. Absent for one that only ends a turn that an earlier attempt saved. */
    attemptId?: string;
}

/** A prompt record that turn start writes in its own transaction (migration 0083). */
export interface TurnStartRecord {
    eventType: "user.message" | "system.message";
    data: Record<string, unknown>;
}

/** Why carried steers left the session's pending state. */
export type CarriedSteersCloseReason = "ran" | "stopped" | "gave_up" | "terminal";

/**
 * The caller of a Stop or Steer. The Web API overwrites it from the
 * authenticated context; client-supplied values are ignored there. In direct
 * mode (a trusted subsystem) it is optional: without a viewer the steering
 * flag resolves at cluster scope; without a sender the actor is null.
 */
export interface TurnControlCaller {
    sender?: import("./message-sender.js").MessageSender;
    viewer?: import("./feature-store.js").FeatureViewer;
}

export interface SteerTurnOptions {
    text: string;
    /** Required. Reuse it only to retry after a transport failure. */
    requestId: string;
    /**
     * Convert a queued message: the client message id of the queued message
     * this steer replaces. Refused `already_received` once that message
     * reached a turn. It must be one of the `clientMessageIds` given when the
     * message was sent; a message sent without client message ids cannot be
     * converted (the steer is accepted but the message also runs).
     */
    replacesClientMessageId?: string;
    caller?: TurnControlCaller;
    /** Identity sessions: the owner or same-tree session authorizing this control. */
    identityAccess?: import("./identity-sessions.js").IdentityAccess;
}

export type SteerTurnResult =
    | { outcome: "accepted"; steerId: number; turn: number; repeat?: true }
    | { outcome: TurnControlRefusal };

export interface StopTurnOptions {
    reason?: string;
    timeoutMs?: number;
    /** Pass one to make retries after a transport failure safe. */
    requestId?: string;
    caller?: TurnControlCaller;
    /** Identity sessions: the owner or same-tree session authorizing this control. */
    identityAccess?: import("./identity-sessions.js").IdentityAccess;
}

/** `user.steer` event data. */
export interface UserSteerEventData {
    turn: number;
    text: string;
    requestId: string;
    actor: import("./message-sender.js").MessageSender | null;
    /** The queued message this steer replaces (a converted queued message, migration 0083). Never set on a Stop. */
    replacesClientMessageId?: string;
}

/** `user.stop` event data. `text` is the reason. */
export type UserStopEventData = Omit<UserSteerEventData, "replacesClientMessageId">;

/** `session.control_outcome` event data. */
export interface ControlOutcomeEventData {
    seq: number;
    turn: number;
    outcome: TurnControlOutcome;
}

/** `session.steer_confirmed` event data (not a transcript item). */
export interface SteerConfirmedEventData {
    seq: number;
    turn: number;
    messageId: string;
}

/** `session.carried_steers_closed` event data. */
export interface CarriedSteersClosedEventData {
    seqs: number[];
    turnIndex: number;
    reason: CarriedSteersCloseReason;
}

export interface SessionResponsePayload {
    schemaVersion: 1;
    version: number;
    iteration: number;
    type: "completed" | "wait" | "input_required" | "error";
    content?: string;
    question?: string;
    choices?: string[];
    allowFreeform?: boolean;
    waitReason?: string;
    waitSeconds?: number;
    waitStartedAt?: number;
    emittedAt: number;
    model?: string;
}

export interface SessionCommandResponse extends CommandResponse {
    schemaVersion: 1;
    version: number;
    emittedAt: number;
}

export interface SessionStatusSignal {
    status: PilotSwarmSessionStatus;
    iteration: number;
    pendingQuestion?: string;
    questionIteration?: number;
    choices?: string[];
    allowFreeform?: boolean;
    responseVersion?: number;
    commandVersion?: number;
    commandId?: string;
    cmdProcessing?: string;
    waitReason?: string;
    waitKind?: "timer" | "signal" | "race" | "cron" | "input" | "agents";
    waitSeconds?: number;
    waitStartedAt?: number;
    signalWait?: import("./session-signals.js").PendingSignalWait | null;
    cronActive?: boolean;
    cronInterval?: number;
    cronReason?: string;
    cronKind?: "interval" | "wall-clock";
    cronNextFireAt?: number;
    cronTimezone?: string;
    cronMaxFires?: number;
    cronFiresCompleted?: number;
    error?: string;
    retriesExhausted?: boolean;
    contextUsage?: SessionContextUsage;
}

// ─── Image prompt attachments (docs/proposals/image-attachments-in-chat.md) ──

/**
 * What clients pass to sendMessage/send: a reference to an image artifact
 * already uploaded to THIS session. Everything else (content type, size) is
 * resolved server-side from artifact metadata — client declarations are not
 * trusted.
 */
export interface SendAttachmentInput {
    filename: string;
}

/**
 * The server-resolved attachment reference that rides the durable messages
 * queue and the user.message session event. Bytes never travel here — the
 * runTurn activity fetches them from the artifact store at turn time.
 */
export interface PromptAttachmentRef {
    filename: string;
    contentType: string;
    sizeBytes: number;
}

/** Raster types a model can be shown. SVG (script surface) is deliberately absent. */
export const IMAGE_ATTACHMENT_CONTENT_TYPES: ReadonlySet<string> = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
]);

/** Per-attachment decoded-bytes cap — below typical provider vision budgets. */
export const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
/** Max image attachments per message/turn. */
export const ATTACHMENTS_MAX_COUNT = 4;
/** Total decoded-bytes cap across one message/turn. */
export const ATTACHMENTS_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * Normalize an untrusted attachments array (queue payloads, API bodies) into
 * well-formed refs. Drops malformed entries rather than throwing — payload
 * hygiene for replayed histories; hard validation happens at the API edge.
 */
export function sanitizePromptAttachmentRefs(raw: unknown): PromptAttachmentRef[] {
    if (!Array.isArray(raw)) return [];
    const out: PromptAttachmentRef[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        const filename = typeof (entry as any).filename === "string" ? (entry as any).filename.trim() : "";
        const contentType = typeof (entry as any).contentType === "string" ? (entry as any).contentType.trim().toLowerCase() : "";
        const sizeBytes = Number((entry as any).sizeBytes);
        if (!filename || !contentType || !Number.isFinite(sizeBytes) || sizeBytes <= 0) continue;
        out.push({ filename, contentType, sizeBytes });
        if (out.length >= ATTACHMENTS_MAX_COUNT) break;
    }
    return out;
}
