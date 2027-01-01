import { COMPOSITION_TURN_ACTIVITY_NAMES, HANDOFF_ACTIVITY_NAMES, SIGNALS_TURN_ACTIVITY_NAMES, TURN_CONTROL_ACTIVITY_NAMES, WORKFLOW_INTAKE_TURN_ACTIVITY_NAMES, routeHandoffActivity, routedActivityName, registerHandoffActivity, registerSignalsTurnActivity, registerTurnControlActivity, registerWorkflowIntakeTurnActivity, registerToolCompositionTurnActivity, routeSignalsActivity, routeToolCompositionActivity, routeTurnControlActivity, routeWorkflowRequestActivity, routeWorkspaceActivity, type ActivityRoutingContract } from "./activity-routing.js";
import { agentSender, normalizeMessageSender, sessionIdOfInstance } from "./message-sender.js";
import { spawnAgentAdmission, spawnAgentCreationBudget, WORKFLOW_CHILD_BUDGET_MAX } from "./child-budget.js";
import { sessionSummaryTitlePrompt, sessionTitleChangedForRecord } from "./session-title.js";
import { buildCopilotV2SessionModelConfig, createCopilotClient, sendCopilotPrompt, stopCopilotClient, textOnlyCopilotSessionOptions } from "./copilot-client.js";
import { resolveCopilotSdkVersion } from "./copilot-sdk-version.js";
import type { ResponseSchema } from "@microsoft/copilot-sdk";
import { isCopilotTransportLossMessage, transportLossMessage } from "./copilot-runtime-monitor.js";
import { assertControlBridgeOpen } from "./control-bridge-fence.js";
import {
    AgentPlacementError,
    BoundAgentPackageUnavailableError,
    cancelBackgroundTasksWithin,
    isSessionLockAcquireTimeoutError,
    PackageToolBindingError,
    STOP_TASK_CANCEL_DEADLINE_MS,
    WORKSPACE_RELEASE_DEADLINE_MS,
    type SessionManager,
} from "./session-manager.js";
import { findCanvasApp } from "./canvas-app-catalog.js";
import { createCanvasOperations } from "./canvas-operations.js";
import type { SessionStateStore } from "./session-store.js";
import { resolveEffectiveSpawnOwner, type SessionCatalog, type SessionRow } from "./cms.js";
import { checkSessionInteraction, filterIdentityVisibleSessions, IdentitySessionError, identityLineageLookupRefusal, identityParentMissing, identityParentUnavailable, parentReadWithin } from "./identity-sessions.js";
import { recordSessionEndRequested } from "./session-end-mark.js";
import { admissionToWait, PROVIDER_BUDGET_WAKE_PROMPT, PROVIDER_REMOVED_MODEL_SOURCE } from "./provider-budgets.js";
import { applySessionWorkspaceSelection, capturedWorkspaceDefaultsRecord, checkWorkspaceForSpawn, defaultsRecordOf, orchestrationSupportsWorkspaces, prepareWorkspace, prepareWorkspaceExtras, readDefaultsRecord, sameDefaultsRecord, workflowWorkspaceDefaultsSnapshot, WORKSPACE_PARTIAL_CHANGES_NOTE, workspaceOpenedKey } from "./workspace.js";
import { attachSessionFolders, foldersOfSession, heldFolderOf, sandboxOfSession, type SessionFolders } from "./session-folders.js";
import { changedExtraNames, sameWorkingFolder } from "./workspace-check.js";
import { adoptionNote, sameAdoption } from "./workspace-repo-agents.js";
import { WORKSPACE_FILES_CHANGED_EVENT, WORKSPACE_FILES_CHANGING_EVENT, WORKSPACE_FILES_NOTED_EVENT, readWorkspaceFileChanges, workspaceFileChangesNote, workspaceFileChangesToTell } from "./workspace-files.js";
import { appendSystemContextBlock, splitSystemContextBlock } from "./prompt-system-context.js";
import { buildCheckAgentsReport, CHECK_AGENTS_MEMO_EVENT, type CheckAgentsMemo } from "./check-agents-report.js";
// One predicate, every surface: the portal, the viewer spine and the control
// bridge all decide "is this principal an admin?" the same way.
import { evaluateRoleObservation } from "../api/src/session-authz.js";
import { loadAdminScope } from "../api/src/admin-scope.js";
import { parseAgentFqn } from "./agent-fqn.js";
import { decideSessionControl } from "./agent-manager-tools.js";
import type { StorageConfig } from "./storage-config.js";
import { SESSION_STATE_MISSING_PREFIX, INTAKE_ENDED_BEFORE_SEND_MESSAGE, sanitizePromptAttachmentRefs, IMAGE_ATTACHMENT_CONTENT_TYPES, ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX_TOTAL_BYTES, type AbortTurnResult, type PilotSwarmSessionInfo, type PromptAttachmentRef, type ManagedSessionConfig, type SerializableSessionConfig, type TurnResult, type TurnOptions, type OrchestrationInput, type LateSteer, type TurnEndKind, type TurnStartRecord, type TurnControl } from "./types.js";
import type { ArtifactStore } from "./session-store.js";
import type { ManagedSession } from "./managed-session.js";
import type { AgentConfig } from "./agent-loader.js";
import { systemAgentUUID, systemChildAgentUUID } from "./agent-loader.js";
import { PilotSwarmClient } from "./client.js";
import {
    extractSessionOrchestrationVersion,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
} from "./orchestration-version.js";
import { buildStoredSessionTitle, getNamedAgentTitlePrefix, PilotSwarmManagementClient, type SessionOrchestrationStats } from "./management-client.js";
import {
    decideQueuedRelease, replyInternalSessionMessage, sendInternalSessionMessage, type QueuedReleaseItem,
    SESSION_MESSAGE_REFUSALS, type SessionMessageRefusal,
} from "./session-messages.js";
import { loadKnowledgeIndexFromFactStore } from "./knowledge-index.js";
import { mergePromptSections } from "./prompt-layering.js";
import { approvePermissionForSession } from "./permissions.js";
import { formatSessionTimestamp, sessionTimestampMillis } from "./session-list-timestamps.js";
import { formatSessionOwnerLabel, getSessionOwnerKind, matchesSessionOwnerFilters } from "./session-owner-utils.js";
import { cmsRetryBestEffort, cmsRetryCritical, isTransientCmsError } from "./cms-retry.js";
import { formatToolsSandboxError, isToolsSandboxCodedError } from "./tools-sandbox-tools.js";
import { isToolsSandboxError, isToolsSandboxProviderError, ToolsSandboxError } from "./tools-sandbox.js";
import { normalizeWorkspaceSandboxOwner, refuseManagedHomeSubFolder, refuseUnusableSandboxFolders, workspaceFolderRefs } from "./tools-sandbox-workspace.js";
import {
    archiveName,
    artifactExists,
    assembleRegenClosure,
    buildMapReduceSeedPrompt,
    deterministicPackage,
    DISTILLER_SYSTEM_MESSAGE,
    admitDistillerModel,
    regenRequestAllowsModel,
    type RegenRequestedMode,
    regenTranscriptDisclosure,
    sessionIdentityMode,
    distillInputName,
    distillOutputName,
    packageName,
    parseDistillerResponse,
    renderBootstrap,
    runRegenArchive,
    runRegenDistill,
} from "./regen-worker.js";
import { distillerSessionIdFor, REGEN_DISTILLER_SERVICE_KIND } from "./distiller-tools.js";
import { computeCronAtNextFire, type CronAtSchedule } from "./cron-at.js";
import { SpanStatusCode, trace as otelTrace } from "@opentelemetry/api";
import { measureLifecycle, runtimeMetrics, type RuntimeMetricUsage } from "./runtime-metrics.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { attemptStoreRecovery, runTurnCommit, runTurnPreamble, savedControlCursor, savedTurnVisitFence, type TurnLifecycleContext } from "./session-lifecycle.js";
import { readTurnCommitFile, supportsVersionedSnapshots, writeTurnSentinel } from "./snapshot-protocol.js";
import { LiveTurnControl } from "./turn-control.js";
import { workflowVisitOfStopRequestId, type WorkflowAgentMemoryLossReason, type WorkflowLineage, type WorkflowStore, type WorkflowTurnVisit } from "./workflow/store.js";
import { enqueueGuardedSessionEvent, resolveSystemWorkflowMarkerReader } from "./workflow/system-workflow-policy.js";
import { CapabilityGrantError } from "./tool-grant.js";
import type { WorkflowAgentToolContext } from "./workflow/tool-policy.js";
import { WORKFLOW_AGENT_TURN_FAILURE_ACTIVITY } from "./workflow/agent-turn-failure.js";
import { workflowAgentSessionContinues } from "./workflow/agent-ids.js";
import { CARRIED_STEERS_WAKE_PROMPT } from "./turn-control-contract.js";
import { parentControlRequestId, steerChildTurn, stopChildTurn, type MessageAgentDelivery } from "./parent-turn-control.js";
import { faultPoint, faultPointAsync } from "./fault-injection.js";
import { LatestValuePublisher, type LiveTurnPayload } from "./live-turn.js";
import { STREAMING_EVENT_TYPES, keepOrchestrationTurnEvents, turnResultSizeWarning } from "./turn-result-events.js";
import { MODEL_EVENT_TYPES_RECORDED_WHEN_LOGGING, modelEventLoggingEnabled } from "./model-event-logging.js";
import type { NativeTasksPayload } from "./native-task-observer.js";
import { spawnWorkflowFromTool } from "./workflow/spawn.js";
import { WORKFLOW_STEP_KIND_NOT_ALLOWED, workflowStepKindRefusal } from "./workflow/step-kind-policy.js";
import { WorkflowStoreError } from "./workflow/store-primitives.js";
import { childWorkflowsFromTool, readWorkflowFromTool, sendWorkflowInputFromTool, updateWorkflowFromTool, workflowToolErrorPayload, type WorkflowToolHost } from "./workflow/tools.js";
import { WORKFLOW_UPDATE_DATA_LINE, isWorkflowRuntimeSender, parseWorkflowUpdateHeader, workflowRuntimeSender } from "./workflow/parent-messages.js";
import { respondSessionRequestFromTool, WorkflowResponseWakeDispatcher, workflowRespondFailure } from "./workflow/request-service.js";
import { completeWorkflowNodeFromTool, WORKFLOW_AGENT_CYCLE_MEMORY_WORDS, WORKFLOW_AGENT_REPLY_SETTLE, workflowAgentCycleMemoryLostPrompt,
    workflowCompletionFailure } from "./workflow/agent-node-service.js";
import { keepWorkflowBaseInstructions, sdkSystemPromptEchoContent, workflowBaseInstructionsRef, workflowBaseInstructionsText } from "./workflow/base-instructions.js";
import { publishedScheduleActive } from "./workflow/agent-reminder.js";
import { createWorkflowAgentResolver } from "./workflow/agent-resolver.js";
import { workflowTestModeFromEnv } from "./workflow/test-mode-switch.js";
import { workflowDefinitionFromTool } from "./workflow/definition-tool.js";
import { createPackageWorkflowSource, manifestAgentWorkflows } from "./workflow/session-packages.js";
import { requireWorkflowScriptsInYaml } from "./workflow/scripts-gate.js";
import { createWorkflowSandboxScripts } from "./workflow/sandbox-scripts.js";
import { authorizeWorkflowTestNotice, workflowTestAgentScope, workflowTestAgentToolCall } from "./workflow/test-agent-tools.js";
import { SESSION_MAX_NESTING_LEVEL, sessionInsideWorkflow, spawnNesting, spawnNestingRefusal, spawnNestingRefusalReason, workflowDefinitionToolsRefused } from "./workflow/input-policy.js";
import { applyOperatorCommandToWorkflow, applySessionCommandToWorkflow, processOwnerReadmission } from "./workflow/service.js";
import {
    isSystemWorkflowManagerSession,
    normalizeSystemMarker,
    systemWorkflowMarkerForDefinitionName,
} from "./workflow/system-workflow-policy.js";
import { composeIntakePrompt, intakeExposedWitness, parseIntakeTurnField, type IntakeTurnField } from "./workflow/intake.js";
import { admitWorkflowIntake, WorkflowIntakeAdmissionError } from "./workflow/intake-admission.js";
import type { SpawnWorkflowToolArgs } from "./workflow/tool-spec.js";
import { sessionIdentityFeatures } from "./identity-features.js";
import { isWorkflowTestBench } from "./workflow/test-bench.js";

export const SYSTEM_AGENT_IDS = new Set(["pilotswarm", "sweeper", "resourcemgr", "facts-manager", "sandbox-manager"]);

/** How long summarizeSession's one-shot (runtime start, session create and title prompt together) may take before it uses the fallback title. */
export const SUMMARIZE_SESSION_TIMEOUT_MS = 60_000;

/** Strict JSON Schema + parser for structured SDK v2 session title generation. */
export const SummaryTitleSchema: ResponseSchema<{ title: string }> = {
    _output: undefined as unknown as { title: string },
    toJSONSchema() {
        return {
            type: "object",
            additionalProperties: false,
            properties: {
                title: { type: "string" },
            },
            required: ["title"],
        };
    },
    parse(value: unknown): { title: string } {
        if (!value || typeof value !== "object" || typeof (value as any).title !== "string" || !(value as any).title.trim()) {
            throw new Error("Structured title response missing non-empty title string");
        }
        return { title: (value as any).title.trim() };
    },
};

const TURN_EVENT_BATCH_WINDOW_MS = 12;
const TURN_EVENT_BATCH_MAX_SIZE = 32;
const TURN_EVENT_BATCH_MAX_SLICE_SIZE = 128;
const TURN_EVENT_BATCH_FLUSH_TIMEOUT_MS = 10_000;
const TURN_EVENT_IMMEDIATE_FLUSH_TYPES = new Set([
    "session.wait_started",
    "session.input_required_started",
    "session.turn_completed",
    "session.error",
    "assistant.turn_end",
]);

function snapshotEventData(data: unknown): unknown {
    if (data === null || data === undefined || typeof data !== "object") return data;
    try {
        return structuredClone(data);
    } catch {
        try {
            return JSON.parse(JSON.stringify(data));
        } catch {
            return data;
        }
    }
}

export interface TurnEventBatcherOptions {
    windowMs?: number;
    maxBatchSize?: number;
    maxWriteSliceSize?: number;
    flushTimeoutMs?: number;
    isTransientError?: (err: unknown) => boolean;
    writeBatch: (events: { eventType: string; data: unknown }[]) => Promise<unknown>;
    writeSingle?: (event: { eventType: string; data: unknown }) => Promise<unknown>;
    onError?: (err: unknown, events: { eventType: string; data: unknown }[]) => void;
    onFlushPromise?: (promise: Promise<unknown>) => void;
}

/**
 * Per-turn coalescing batcher for durable `session_events` writes.
 *
 * Snapshots event payloads on `enqueue`, groups rapid non-terminal turn events
 * within `windowMs` (default 12 ms), and drives a single-pump writer loop so
 * events arriving while a DB write or retry is in flight accumulate into one
 * bounded follow-up slice (up to `maxWriteSliceSize`, default 128) instead of
 * multiplying serial retry windows. On non-transient batch failure with
 * `slice.length > 1`, replays the slice event-by-event so one invalid payload
 * cannot drop valid neighbors; on transient exhaustion, drops and reports the
 * slice once instead of serializing 128 single timeouts. Call `await flush()`
 * before recovery-path direct writes and `await close()` before
 * `completeTurnWriteback` so no late straggler re-arms a timer or lands after
 * `session.turn_completed`.
 */
export class TurnEventBatcher {
    private readonly windowMs: number;
    private readonly maxBatchSize: number;
    private readonly maxWriteSliceSize: number;
    private readonly flushTimeoutMs: number;
    private readonly isTransientError: (err: unknown) => boolean;
    private readonly writeBatch: (events: { eventType: string; data: unknown }[]) => Promise<unknown>;
    private readonly writeSingle?: (event: { eventType: string; data: unknown }) => Promise<unknown>;
    private readonly onError?: (err: unknown, events: { eventType: string; data: unknown }[]) => void;
    private readonly onFlushPromise?: (promise: Promise<unknown>) => void;
    private pendingBuffer: { eventType: string; data: unknown }[] = [];
    private timer: ReturnType<typeof setTimeout> | null = null;
    private pumpPromise: Promise<void> | null = null;
    private flushRequested = false;
    private immediatePending = false;
    private closed = false;

    constructor(options: TurnEventBatcherOptions) {
        this.windowMs = Math.max(0, options.windowMs ?? TURN_EVENT_BATCH_WINDOW_MS);
        this.maxBatchSize = Math.max(1, options.maxBatchSize ?? TURN_EVENT_BATCH_MAX_SIZE);
        this.maxWriteSliceSize = Math.max(
            this.maxBatchSize,
            options.maxWriteSliceSize ?? TURN_EVENT_BATCH_MAX_SLICE_SIZE,
        );
        this.flushTimeoutMs = Math.max(1, options.flushTimeoutMs ?? TURN_EVENT_BATCH_FLUSH_TIMEOUT_MS);
        this.isTransientError = options.isTransientError ?? isTransientCmsError;
        this.writeBatch = options.writeBatch;
        this.writeSingle = options.writeSingle;
        this.onError = options.onError;
        this.onFlushPromise = options.onFlushPromise;
    }

    enqueue(event: { eventType: string; data: unknown }): void {
        const snapshot = {
            eventType: event.eventType,
            data: snapshotEventData(event.data),
        };
        if (this.closed) {
            this.onError?.(new Error("TurnEventBatcher is closed; late event dropped"), [snapshot]);
            return;
        }
        this.pendingBuffer.push(snapshot);
        const isImmediate = TURN_EVENT_IMMEDIATE_FLUSH_TYPES.has(snapshot.eventType);
        if (isImmediate) {
            this.immediatePending = true;
        }
        if (this.pumpPromise) {
            // Single-pump invariant: accumulate in pendingBuffer while the active write runs.
            return;
        }
        if (this.pendingBuffer.length >= this.maxBatchSize || isImmediate) {
            this._startPump();
            return;
        }
        this._armTimer();
    }

    private _armTimer(): void {
        if (this.timer || this.closed) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (!this.closed && this.pendingBuffer.length > 0 && !this.pumpPromise) {
                this._startPump();
            }
        }, this.windowMs);
        (this.timer as any).unref?.();
    }

    private _startPump(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.pumpPromise || this.pendingBuffer.length === 0) return;

        const run = (async () => {
            try {
                while (this.pendingBuffer.length > 0) {
                    const slice = this.pendingBuffer.splice(0, this.maxWriteSliceSize);
                    this.immediatePending = false;
                    await this._writeSliceWithFallback(slice);
                    if (this.pendingBuffer.length === 0) break;
                    if (
                        this.flushRequested
                        || this.closed
                        || this.immediatePending
                        || this.pendingBuffer.length >= this.maxBatchSize
                    ) {
                        continue;
                    }
                    this._armTimer();
                    break;
                }
            } finally {
                this.pumpPromise = null;
            }
        })();
        this.pumpPromise = run;
        this.onFlushPromise?.(run);
    }

    private async _writeSliceWithFallback(slice: { eventType: string; data: unknown }[]): Promise<void> {
        try {
            await this.writeBatch(slice);
        } catch (batchErr) {
            // Only replay event-by-event for non-transient errors (e.g. invalid
            // payload/constraint). On transient outage exhaustion, report once
            // and drop the slice instead of serializing up to 128 timeouts.
            if (slice.length <= 1 || this.isTransientError(batchErr)) {
                this.onError?.(batchErr, slice);
                return;
            }
            for (const ev of slice) {
                try {
                    if (this.writeSingle) {
                        await this.writeSingle(ev);
                    } else {
                        await this.writeBatch([ev]);
                    }
                } catch (singleErr) {
                    this.onError?.(singleErr, [ev]);
                }
            }
        }
    }

    async flush(timeoutMs: number = this.flushTimeoutMs): Promise<void> {
        this.flushRequested = true;
        const deadline = Date.now() + Math.max(1, timeoutMs);
        try {
            while (this.pendingBuffer.length > 0 || this.pumpPromise) {
                if (!this.pumpPromise && this.pendingBuffer.length > 0) {
                    this._startPump();
                }
                const activePump = this.pumpPromise;
                if (!activePump) break;
                const remainingMs = deadline - Date.now();
                if (remainingMs <= 0) {
                    this.onError?.(
                        new Error(`TurnEventBatcher flush timed out after ${timeoutMs}ms`),
                        this.pendingBuffer.slice(),
                    );
                    break;
                }
                let timedOut = false;
                let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
                try {
                    await Promise.race([
                        activePump,
                        new Promise<void>((resolve) => {
                            timeoutHandle = setTimeout(() => {
                                timedOut = true;
                                resolve();
                            }, remainingMs);
                            (timeoutHandle as any).unref?.();
                        }),
                    ]);
                } finally {
                    if (timeoutHandle) clearTimeout(timeoutHandle);
                }
                if (timedOut) {
                    this.onError?.(
                        new Error(`TurnEventBatcher flush timed out after ${timeoutMs}ms`),
                        this.pendingBuffer.slice(),
                    );
                    break;
                }
            }
        } finally {
            this.flushRequested = false;
        }
    }

    async close(timeoutMs: number = this.flushTimeoutMs): Promise<void> {
        this.closed = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        await this.flush(timeoutMs);
    }

    dispose(): void {
        this.closed = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}

/** The trimmed agent definition both resolution paths hand to their callers. */
export interface ResolvedAgentDefinition {
    name: string;
    prompt: string;
    tools?: string[];
    initialPrompt?: string;
    initialRequiredTool?: string;
    title?: string;
    system?: boolean;
    id?: string;
    parent?: string;
    splash?: string;
    splashMobile?: string;
    namespace?: string;
    promptLayerKind?: "app-agent" | "app-system-agent" | "pilotswarm-system-agent";
    creatable?: boolean;
    /** The agent runs only as a top-level session (front matter rootOnly). */
    rootOnly?: boolean;
    /** Present when the definition came from an agent package. */
    packageId?: string;
    packageScope?: "shared" | "user";
}

export type RequiredToolAgentResolution =
    | { status: "resolved"; agent: ResolvedAgentDefinition; candidates: string[] }
    | { status: "not_found"; candidates: string[] }
    | { status: "ambiguous"; candidates: string[] };

/** Same lineage principal for inline and durable agent selection (and a workflow publication's named agents, agent-resolver.ts). */
export async function resolveCallerAgentOwnerKey(catalog: Pick<SessionCatalog, "getSession"> | null | undefined, sessionId?: string): Promise<string | null> {
    const owner = catalog && sessionId
        ? await resolveEffectiveSpawnOwner((id) => catalog.getSession(id), sessionId).catch(() => null)
        : null;
    return owner?.provider && owner?.subject ? `${owner.provider}\u0001${owner.subject}` : null;
}

/**
 * The loaded agents a name may resolve to: every one but an exact earlier
 * package revision installed for pinned sessions (workflow package pins,
 * R18; agent-package-pins.ts), which answers only a binding to its own id.
 */
export function unpinnedAgents<T>(agents?: T[]): T[] | undefined {
    return agents?.filter((agent) => !(agent as any)?.pinnedRevision);
}

/**
 * THE agent-name resolver: FQN parsing, fuzzy matching, package privacy, and
 * owner shadowing in one place.
 *
 * This used to exist twice — the resolveAgentConfig activity had the full
 * rule set while the control bridge's inline copy had none of it, so
 * `spawn_agent`/`create_agent_session` could bind another user's private
 * agent, could not address `__shared:<name>`, and ignored the caller's own
 * shadowing copy. A security rule with two implementations has one that is
 * wrong; this is now the only one.
 *
 * `getCallerOwnerKey` is awaited lazily — only when a user-scope package
 * agent is actually in play — and must resolve to the caller's owner key
 * (`provider\u0001subject`) or null. Fail closed: null means no private
 * agents match.
 */
export async function resolveAgentDefinitionForCaller(opts: {
    agentName: string;
    userAgents?: any[];
    systemAgents?: any[];
    getCallerOwnerKey: () => Promise<string | null>;
}): Promise<ResolvedAgentDefinition | null> {
    const agents: Array<any> = [
        ...(opts.userAgents ?? []).map(a => ({ ...a, system: false, creatable: true })),
        ...(opts.systemAgents ?? []).map(a => ({ ...a, creatable: false })),
    ];
    const normalize = (value?: string) => (value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

    // Parse the reference. `a:b` has meant `namespace:agent` since long
    // before FQNs existed, so the parser reports that shape as AMBIGUOUS
    // and we keep the namespace reading first — an existing binding must
    // not change meaning because per-user namespaces shipped.
    const fqn = parseAgentFqn(opts.agentName);
    let lookupNamespace: string | undefined;
    let rawName = opts.agentName;
    /** `__shared:` explicitly asks past the caller's own copy. */
    let sharedOnly = false;
    if (fqn.kind === "shared") {
        rawName = fqn.name;
        sharedOnly = true;
    } else if (fqn.kind === "bare") {
        rawName = fqn.name;
    } else if (fqn.kind === "ambiguous" || fqn.kind === "owner") {
        rawName = fqn.name;
        lookupNamespace = fqn.namespaceRef ?? fqn.ownerRef;
    } else {
        // Invalid (reserved prefix, bad semver, malformed). Fall back to
        // the raw string so a legitimately odd agent name still resolves
        // the way it always did; a reserved name simply will not match.
        rawName = opts.agentName;
    }

    const lookup = normalize(rawName);
    // Also try without trailing "agent" suffix for fuzzy matching
    // (LLM often says "Sweeper agent" which normalizes to "sweeperagent", but id is "sweeper")
    const lookupBase = lookup.replace(/agent$/, "");

    let callerKeyResolved = false;
    let callerKey: string | null = null;
    const callerOwnerKeyOnce = async (): Promise<string | null> => {
        if (!callerKeyResolved) {
            callerKeyResolved = true;
            try {
                callerKey = await opts.getCallerOwnerKey();
            } catch {
                // Fail closed: an unresolvable caller gets no private agents.
                callerKey = null;
            }
        }
        return callerKey;
    };
    const ownerKeyOf = (owner?: { provider?: string; subject?: string } | null) =>
        owner?.provider && owner?.subject ? `${owner.provider}\u0001${owner.subject}` : null;
    const visibleToCaller = async (agent: any): Promise<boolean> => {
        const agentOwnerKey = ownerKeyOf(agent?.packageOwner);
        if (agent?.packageScope !== "user") return true;
        if (!agentOwnerKey) return false;
        const key = await callerOwnerKeyOnce();
        return key !== null && key === agentOwnerKey;
    };

    const candidatesFor = (a: any) => [a.name, a.id, a.title].map(normalize).filter(Boolean);
    const nameMatches = (a: any) => {
        const candidates = candidatesFor(a);
        return candidates.includes(lookup) || (lookupBase && candidates.includes(lookupBase));
    };

    let matches = agents.filter(a => {
        if (lookupNamespace && normalize(a.namespace) !== normalize(lookupNamespace)) return false;
        return nameMatches(a);
    });

    // An ambiguous `a:b` that matched nothing as `namespace:agent` gets its
    // second reading — `owner:package` — rather than just failing. Order,
    // not guesswork: the old meaning always wins when it resolves.
    if (matches.length === 0 && fqn.kind === "ambiguous") {
        matches = agents.filter(nameMatches);
    }

    if (sharedOnly) {
        // `__shared:x` means the deployment's copy, explicitly. This is the
        // one thing bare-name precedence otherwise takes away: without it,
        // a user with their own copy could never reach the shared one.
        matches = matches.filter(a => a.packageScope !== "user");
    } else {
        // SHADOWING, at the agent level: the caller's own copy comes first,
        // then everything public. Same rule the registry resolver applies,
        // so "run X" and "show me X" cannot disagree about which X.
        const key = matches.some(a => a.packageScope === "user") ? await callerOwnerKeyOnce() : null;
        matches = [
            ...matches.filter(a => a.packageScope === "user" && ownerKeyOf(a.packageOwner) === key && key !== null),
            ...matches.filter(a => !(a.packageScope === "user" && ownerKeyOf(a.packageOwner) === key && key !== null)),
        ];
    }

    let agent: any = undefined;
    for (const candidate of matches) {
        if (await visibleToCaller(candidate)) { agent = candidate; break; }
    }
    if (!agent) return null;
    return {
        name: agent.name,
        prompt: agent.prompt,
        tools: agent.tools ?? undefined,
        initialPrompt: agent.initialPrompt ?? undefined,
        initialRequiredTool: agent.initialRequiredTool ?? undefined,
        title: agent.title ?? undefined,
        system: agent.system ?? undefined,
        id: agent.id ?? undefined,
        parent: agent.parent ?? undefined,
        splash: agent.splash ?? undefined,
        splashMobile: agent.splashMobile ?? undefined,
        namespace: agent.namespace ?? undefined,
        promptLayerKind: agent.promptLayerKind ?? undefined,
        creatable: agent.creatable ?? !agent.system,
        packageId: agent.packageId ?? undefined,
        packageScope: agent.packageScope ?? undefined,
        ...(agent.rootOnly === true ? { rootOnly: true } : {}),
    };
}

/** Legacy activity compatibility for frozen orchestrations. Not a spawn_agent selector. */
export async function resolveAgentDefinitionForRequiredToolForCaller(opts: {
    requiredTool: string;
    userAgents?: any[];
    systemAgents?: any[];
    getCallerOwnerKey: () => Promise<string | null>;
}): Promise<RequiredToolAgentResolution> {
    const requiredTool = String(opts.requiredTool || "").trim();
    if (!requiredTool) return { status: "not_found", candidates: [] };

    const declaresTool = (agent: any) =>
        agent?.tools?.includes(requiredTool)
        || agent?.copies?.some((copy: any) => copy?.tools?.includes(requiredTool));
    const logicalNames = [...new Set(
        (opts.userAgents ?? [])
            .filter(declaresTool)
            .map((agent: any) => String(agent?.name || "").trim())
            .filter(Boolean),
    )].sort((left, right) => left.localeCompare(right));

    const resolved = new Map<string, ResolvedAgentDefinition>();
    for (const agentName of logicalNames) {
        const agent = await resolveAgentDefinitionForCaller({
            agentName,
            userAgents: opts.userAgents,
            systemAgents: opts.systemAgents,
            getCallerOwnerKey: opts.getCallerOwnerKey,
        });
        if (!agent || agent.creatable === false || !agent.tools?.includes(requiredTool)) continue;
        resolved.set(agent.name, agent);
    }

    const candidates = [...resolved.keys()].sort((left, right) => left.localeCompare(right));
    if (candidates.length === 0) return { status: "not_found", candidates: [] };
    if (candidates.length > 1) return { status: "ambiguous", candidates };
    return { status: "resolved", agent: resolved.get(candidates[0])!, candidates };
}

// The canvas helpers (filenames, slot normalization, revision derivation)
// live in canvas-support.ts, shared with the app catalog. Re-exported so
// existing importers keep their path.
export { CANVAS_ARTIFACT_FILENAME, canvasArtifactFilename } from "./canvas-support.js";

/**
 * Session turn control: fold carried steers (in place of the carried-steers
 * wake prompt, or before the prompt) and steers accepted before turn start
 * (after the prompt) into a turn prompt. A trailing system-context block
 * stays last. The turn's own prompt and its in-attempt recovery re-runs use
 * the same fold, so a re-run from the start still holds every steer that
 * turn end will label delivered or ran.
 */
function foldTurnControlText(prompt: string, carriedText: string, steerText: string): string {
    if (!carriedText && !steerText) return prompt;
    const split = splitSystemContextBlock(prompt);
    let body = split.prompt;
    if (carriedText) {
        body = body.includes(CARRIED_STEERS_WAKE_PROMPT)
            ? body.replace(CARRIED_STEERS_WAKE_PROMPT, carriedText)
            : `${carriedText}\n\n${body}`;
    }
    if (steerText) body = `${body}\n\n${steerText}`;
    return appendSystemContextBlock(body, split.note);
}

const SESSION_RECOVERY_NOTICE =
    "[SYSTEM: The runtime recovered this session after the live Copilot session was lost on a worker. " +
    "Some very recent in-memory state may have been lost. Re-read the visible conversation and continue carefully from the latest durable state.]";
const LOSSY_SESSION_REPLAY_NOTICE =
    "[SYSTEM: The runtime is replaying this turn after a worker restart lost the live Copilot session state before it could be durably dehydrated. " +
    "Some recent in-memory work may be missing, and the previous turn may have partially executed. " +
    "Re-read the visible conversation and durable facts, avoid blindly repeating destructive actions, and if the correct next step is unclear, stop and ask the user how to proceed.]";
const CORRUPTED_TRANSCRIPT_REPLAY_NOTICE =
    "[SYSTEM: The runtime recreated this session after the live Copilot transcript became inconsistent. " +
    "Some recent in-memory work may be missing, and the previous turn may have partially executed. " +
    "Re-read the visible conversation and continue carefully from the latest durable state.]";
const REHYDRATED_SESSION_NOTICE =
    "[SYSTEM: This session was rehydrated on a different worker from its durable snapshot. " +
    "The conversation history is fully preserved. Continue seamlessly.]";
/** A runTurn attempt whose model run returned after its worker began shutting down: its turn result is not saved. */
const TURN_CUT_BY_SHUTDOWN_MESSAGE =
    "The worker began shutting down while this turn ran, so this attempt's result was not saved.";

function normalizeJsonObject(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
}

function buildContractJson(contract: unknown, parentSessionId: string, childSessionId: string): Record<string, unknown> | null {
    const normalized = normalizeJsonObject(contract);
    if (!normalized) return null;
    const current = {
        ...normalized,
        contractId: typeof normalized.contractId === "string" && normalized.contractId ? normalized.contractId : randomUUID(),
        parentSessionId,
        childSessionId,
    };
    return {
        current,
        revisions: [{
            revision: 1,
            updatedAt: new Date().toISOString(),
            updatedBySessionId: parentSessionId,
            reason: "spawn_agent contract",
            contract: current,
        }],
    };
}

function appendContractPatchJson(existing: Record<string, unknown> | null, patch: unknown, parentSessionId: string, childSessionId: string): Record<string, unknown> | null {
    const normalizedPatch = normalizeJsonObject(patch);
    if (!normalizedPatch) return null;
    const currentExisting = normalizeJsonObject(existing?.current) ?? {};
    const revisions = Array.isArray(existing?.revisions) ? [...existing.revisions] : [];
    const nextRevision = revisions.length + 1;
    const current = {
        ...currentExisting,
        ...normalizedPatch,
        contractId: typeof currentExisting.contractId === "string" && currentExisting.contractId ? currentExisting.contractId : randomUUID(),
        parentSessionId,
        childSessionId,
    };
    revisions.push({
        revision: nextRevision,
        updatedAt: new Date().toISOString(),
        updatedBySessionId: parentSessionId,
        reason: "message_agent contract patch",
        contract: current,
    });
    return { current, revisions };
}

function collectReferenceValues(result: Record<string, unknown>, fields: string[], objectField: "key" | "path"): Set<string> {
    const values = new Set<string>();
    for (const field of fields) {
        const items = Array.isArray(result[field]) ? result[field] as unknown[] : [];
        for (const item of items) {
            if (typeof item === "string" && item.trim()) {
                values.add(item.trim());
            } else if (item && typeof item === "object") {
                const value = (item as Record<string, unknown>)[objectField];
                if (typeof value === "string" && value.trim()) values.add(value.trim());
            }
        }
    }
    return values;
}

/** @internal Exported for contract normalization tests. */
export function collectContractViolations(contractJson: Record<string, unknown> | null, result: Record<string, unknown> | null, missingResultCode?: string): Array<Record<string, unknown>> {
    const contract = normalizeJsonObject(contractJson?.current);
    if (!contract) return [];
    if (!result) {
        return missingResultCode ? [{ code: missingResultCode, message: "Contracted child closed without a structured result." }] : [];
    }

    const factKeys = collectReferenceValues(result, ["factsWritten", "factKeys", "facts", "evidenceFactKeys"], "key");
    const artifactPaths = collectReferenceValues(result, ["artifactsWritten", "artifactPaths", "artifacts", "artifactPointers"], "path");
    const genericFactOutputs = collectReferenceValues(result, ["outputs", "outputReferences"], "key");
    const genericArtifactOutputs = collectReferenceValues(result, ["outputs", "outputReferences"], "path");
    const violations: Array<Record<string, unknown>> = [];

    for (const expected of Array.isArray(contract.expectedFacts) ? contract.expectedFacts : []) {
        const key = (expected as any)?.key;
        if ((expected as any)?.required === false || typeof key !== "string") continue;
        if (!factKeys.has(key) && !genericFactOutputs.has(key) && !genericArtifactOutputs.has(key)) {
            violations.push({ code: "missing_fact_reference", message: `Required fact was not referenced in the result: ${key}`, expected });
        }
    }

    for (const expected of Array.isArray(contract.expectedArtifacts) ? contract.expectedArtifacts : []) {
        const path = (expected as any)?.path;
        if ((expected as any)?.required === false || typeof path !== "string") continue;
        if (!artifactPaths.has(path) && !genericArtifactOutputs.has(path) && !genericFactOutputs.has(path)) {
            violations.push({ code: "missing_artifact_reference", message: `Required artifact was not referenced in the result: ${path}`, expected });
        }
    }

    return violations;
}

const DIRECT_CHILD_READ_CONCURRENCY = 8;

type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
    const cap = Math.max(1, limit);
    let active = 0;
    const queue: Array<() => void> = [];
    const acquire = (): Promise<void> => {
        if (active < cap) {
            active++;
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            queue.push(() => {
                active++;
                resolve();
            });
        });
    };
    const release = () => {
        active--;
        const next = queue.shift();
        if (next) next();
    };
    return async <T>(fn: () => Promise<T>): Promise<T> => {
        await acquire();
        try {
            return await fn();
        } finally {
            release();
        }
    };
}

type RawDirectChildEntry =
    | { fromCatalog: true; row: SessionRow }
    | { fromCatalog: false; info: PilotSwarmSessionInfo };

interface DirectChildSessionEntry {
    orchId: string;
    sessionId: string;
    title: string | undefined;
    status: string;
    iterations: number;
    parentSessionId: string | undefined;
    isSystem: boolean;
    agentId: string | undefined;
    sessionKind: string;
    result: string | undefined;
    resultSource?: string;
    contract: Record<string, unknown> | undefined;
    contractStatus: string | undefined;
    verdict: string | undefined;
    contractViolations: unknown[] | undefined;
    error: string | undefined;
}

function getClientCatalog(sdkClient: PilotSwarmClient): SessionCatalog | null {
    return typeof (sdkClient as any)._getCatalog === "function"
        ? ((sdkClient as any)._getCatalog() ?? null)
        : null;
}

async function loadDirectChildRows(
    sdkClient: PilotSwarmClient,
    parentSessionId: string,
): Promise<RawDirectChildEntry[]> {
    const clientCatalog = getClientCatalog(sdkClient);
    if (clientCatalog && typeof clientCatalog.listChildSessions === "function") {
        const rows = await clientCatalog.listChildSessions(parentSessionId);
        return rows
            .filter((row) => !row.deletedAt && !isWorkflowTestBench(row))
            .map((row) => ({ fromCatalog: true as const, row }));
    }
    if (clientCatalog && typeof clientCatalog.listSessions === "function") {
        const rows = await clientCatalog.listSessions();
        return rows
            .filter((row) => !row.deletedAt && !isWorkflowTestBench(row) && row.parentSessionId === parentSessionId)
            .map((row) => ({ fromCatalog: true as const, row }));
    }
    const sessions = await sdkClient.listSessions();
    return sessions
        .filter((s) => s.parentSessionId === parentSessionId)
        .map((info) => ({ fromCatalog: false as const, info }));
}

function directChildEntryFromRow(row: SessionRow): DirectChildSessionEntry {
    return {
        orchId: `session-${row.sessionId}`,
        sessionId: row.sessionId,
        title: row.title ?? undefined,
        status: row.state ?? "pending",
        iterations: row.currentIteration ?? 0,
        parentSessionId: row.parentSessionId ?? undefined,
        isSystem: row.isSystem ?? false,
        agentId: row.agentId ?? undefined,
        sessionKind: row.sessionKind ?? "agent",
        result: undefined,
        contract: undefined,
        contractStatus: undefined,
        verdict: undefined,
        contractViolations: undefined,
        error: row.lastError ?? undefined,
    };
}

async function enrichDirectChildEntry(
    sdkClient: PilotSwarmClient,
    entry: RawDirectChildEntry,
    catalog: SessionCatalog | null | undefined,
    includeResultSource: boolean,
    includeOutcome: boolean,
): Promise<DirectChildSessionEntry> {
    const sessionId = entry.fromCatalog ? entry.row.sessionId : entry.info.sessionId;
    const info = await sdkClient._getSessionInfo(
        sessionId,
        includeResultSource ? { includeResultSource: true } : undefined,
    );
    const outcome = includeOutcome && catalog && typeof catalog.getChildOutcome === "function"
        ? await catalog.getChildOutcome(sessionId).catch(() => null)
        : null;
    const title = entry.fromCatalog ? (entry.row.title ?? undefined) : entry.info.title;
    const iterations = entry.fromCatalog ? entry.row.currentIteration : entry.info.iterations;
    const parentSessionId = entry.fromCatalog ? (entry.row.parentSessionId ?? undefined) : entry.info.parentSessionId;
    const rowIsSystem = entry.fromCatalog ? (entry.row.isSystem || undefined) : entry.info.isSystem;
    const agentId = entry.fromCatalog ? (entry.row.agentId ?? undefined) : entry.info.agentId;
    const sessionKind = entry.fromCatalog ? entry.row.sessionKind : (entry.info as any).sessionKind;
    const outcomeResult = normalizeJsonObject(outcome?.resultJson?.current);
    const contractCurrent = normalizeJsonObject(outcome?.contractJson?.current);
    return {
        orchId: `session-${sessionId}`,
        sessionId,
        title: info.title ?? title,
        status: info.status,
        iterations: info.iterations ?? iterations ?? 0,
        parentSessionId,
        isSystem: rowIsSystem ?? info.isSystem ?? false,
        agentId: agentId ?? info.agentId,
        sessionKind: sessionKind ?? info.sessionKind ?? "agent",
        result: outcome?.summary ?? (typeof outcomeResult?.summary === "string" ? outcomeResult.summary : info.result),
        ...(includeResultSource ? {
            resultSource: outcome?.summary != null || typeof outcomeResult?.summary === "string"
                ? "child_outcome" : info.resultSource,
        } : {}),
        contract: contractCurrent ?? undefined,
        contractStatus: outcome?.contractJson ? "contracted" : undefined,
        verdict: outcome?.verdict ?? undefined,
        contractViolations: Array.isArray(outcomeResult?.contractViolations) ? outcomeResult.contractViolations : undefined,
        error: info.error,
    };
}

async function loadDirectChildSessionsWithClient(
    sdkClient: PilotSwarmClient,
    parentSessionId: string,
    catalog: SessionCatalog | null | undefined,
    includeResultSource: boolean,
    limitRun: ConcurrencyLimiter,
    loadRows: () => Promise<RawDirectChildEntry[]> = () => loadDirectChildRows(sdkClient, parentSessionId),
): Promise<DirectChildSessionEntry[]> {
    const directChildren = await loadRows();
    if (directChildren.length === 0) return [];
    return await Promise.all(directChildren.map((entry) => limitRun(() =>
        enrichDirectChildEntry(sdkClient, entry, catalog, includeResultSource, true),
    )));
}

export function buildResultJson(resultInput: unknown, child: { sessionId: string; parentSessionId?: string }, contractJson: Record<string, unknown> | null, existingResultJson: Record<string, unknown> | null, fallbackVerdict: string, missingResultCode?: string): { resultJson: Record<string, unknown>; verdict: string; summary: string; violations: Array<Record<string, unknown>>; strictBlocked: boolean } {
    const normalized = normalizeJsonObject(resultInput);
    const completedAt = new Date().toISOString();
    const baseResult: Record<string, any> = normalized
        ? { ...normalized }
        : {
            verdict: fallbackVerdict,
            summary: fallbackVerdict === "cancelled" ? "Sub-agent was cancelled without a structured partial result." : "Sub-agent was closed without a structured result.",
        };
    const result: Record<string, any> = {
        ...baseResult,
        kind: "agent",
        sessionId: child.sessionId,
        parentSessionId: child.parentSessionId,
        verdict: typeof baseResult.verdict === "string" ? baseResult.verdict : fallbackVerdict,
        summary: typeof baseResult.summary === "string" ? baseResult.summary : "Structured result recorded.",
        completedAt: typeof baseResult.completedAt === "string" ? baseResult.completedAt : completedAt,
    };
    const violations = collectContractViolations(contractJson, normalized ? result : null, normalized ? undefined : missingResultCode);
    if (violations.length > 0) {
        result.contractViolations = [...(Array.isArray(result.contractViolations) ? result.contractViolations : []), ...violations];
    }
    const contract = normalizeJsonObject(contractJson?.current);
    const strictBlocked = contract?.validationMode === "strict" && violations.length > 0;
    const existingRevisions = Array.isArray(existingResultJson?.revisions)
        ? existingResultJson.revisions
        : [];
    const nextRevision = existingRevisions.length + 1;
    return {
        resultJson: {
            current: result,
            revisions: [
                ...existingRevisions,
                { revision: nextRevision, submittedAt: completedAt, submittedBySessionId: child.parentSessionId, result },
            ],
        },
        verdict: String(result.verdict),
        summary: String(result.summary),
        violations,
        strictBlocked,
    };
}

function normalizePromptText(text?: string): string {
    return String(text || "").replace(/\r\n/g, "\n").trim();
}

function decorateRehydrationSystemPrompt(text?: string, workerNodeId?: string): string | undefined {
    if (!text || !workerNodeId) return text;

    const rehydrationPrefix = "The session was dehydrated and has been rehydrated on a new worker";
    if (!text.startsWith(`${rehydrationPrefix}.`)) return text;
    if (text.startsWith(`${rehydrationPrefix} (${workerNodeId}).`)) return text;

    return text.replace(
        `${rehydrationPrefix}.`,
        `${rehydrationPrefix} (${workerNodeId}).`,
    );
}

/**
 * The sender a workflow's message is recorded with (batch 7, w-4): kind "workflow", the workflow's name (or its session),
 * and the header's type and ids; null for any other text. Provenance comes from the queued message's server-stamped
 * sender, never from the text (adversarial review SF-2): only a message the runtime queued with its own sender for the
 * header's type (WORKFLOW_RUNTIME_SENDERS) is a workflow's. A person's or an agent's text that starts with the same
 * header stays their message, with their sender.
 */
export function workflowUpdateSender(text: unknown, stampedSender: unknown): Record<string, unknown> | null {
    const header = parseWorkflowUpdateHeader(typeof text === "string" ? normalizePromptText(text) : text);
    if (!header || !isWorkflowRuntimeSender(stampedSender, header.type)) return null;
    // `workflow=<name>@<version>`: the version has no "@" (a semantic version), so the name is everything before the last one.
    const workflow = header.fields.workflow ?? "";
    const name = workflow.includes("@") ? workflow.slice(0, workflow.lastIndexOf("@")) : workflow || null;
    return {
        kind: "workflow",
        display: name || (header.fields.from ? `workflow ${header.fields.from.slice(0, 8)}` : "workflow"),
        workflow: { type: header.type, sessionId: header.fields.from ?? null, runId: header.fields.run ?? null },
    };
}

/**
 * The prompt every session orchestration version gives a system-only turn: a child digest or a wake whose instructions
 * are all system context (INTERNAL_SYSTEM_TURN_PROMPT in each version's state.ts; the same text in all of them).
 */
export const SYSTEM_ONLY_TURN_PROMPT = "Internal orchestration wake-up. The user did not send a new message. Continue with the latest system instructions.";

/**
 * F-C3: whether a turn carries only the runtime's own words: a ROOT session's system-only turn (SYSTEM_ONLY_TURN_PROMPT,
 * a bootstrap turn) with no person's words folded in (held prompts, carried or open steers, workflow intake items), no
 * attachments and no required tool. Its empty answer is completed quietly (TurnOptions.quietEmptyAnswer). A child
 * session never is: its empty completion would be reported to its parent.
 */
export function isQuietSystemOnlyTurn(input: {
    prompt?: string; bootstrap?: boolean; parentSessionId?: string; requiredTool?: string; systemContextInPrompt?: boolean;
    stashedPrompts?: unknown; foldedText?: boolean; intake?: boolean; attachments?: number;
}): boolean {
    const bare = input.systemContextInPrompt ? splitSystemContextBlock(input.prompt ?? "").prompt : (input.prompt ?? "");
    return !input.parentSessionId
        && input.bootstrap === true
        && bare.trim() === SYSTEM_ONLY_TURN_PROMPT
        && !input.requiredTool
        && !(Array.isArray(input.stashedPrompts) && input.stashedPrompts.length > 0)
        && input.foldedText !== true
        && input.intake !== true
        && (input.attachments ?? 0) === 0;
}

/**
 * Issue 513: whether a bootstrap turn's prompt is a session's opening prompt, which the turn records as a message.
 *
 * A bootstrap prompt that somebody sent carries that sender: an agent definition's kickoff, a manager's opening
 * message, a spawn's task, a Workflow session's kickoff, a regeneration distiller's seed. The bootstrap prompts the
 * runtime makes for itself are nobody's words and stay out of the transcript: they carry no sender ("Continue on
 * <model>.", a regeneration's grounding prompt), or they are the system-only turn's prompt (a wake-up after a budget
 * or workspace hold, a turn that carries only a system note).
 *
 * Orchestration 1.0.88 keeps the bootstrap flag on every attempt of a prompt: a retry, and the fresh attempt after a
 * lossy handoff. A later attempt that 1.0.87 or older built has no flag. It is an ordinary prompt for the worker,
 * which reads no transcript to tell (the known limit in docs/botdocs/issue-513/design-spec.md).
 */
export function isSessionOpeningPrompt(input: { bootstrap?: boolean; sender?: unknown }, promptForRecord: string): boolean {
    if (input.bootstrap !== true) return false;
    if (normalizeMessageSender(input.sender) === undefined) return false;
    const bare = promptForRecord.trim();
    return bare.length > 0 && bare !== SYSTEM_ONLY_TURN_PROMPT;
}

/** Issue 513: whether this attempt's prompt is the session's opening prompt. The record step and a gate's return ask the same. */
function isOpeningPromptAttempt(input: { prompt: string; bootstrap?: boolean; sender?: unknown; config?: { systemContextInPrompt?: boolean } }): boolean {
    const bare = input.config?.systemContextInPrompt ? splitSystemContextBlock(input.prompt).prompt : input.prompt;
    return !/^The \d+ second wait is now complete\./i.test(bare) && bare !== CARRIED_STEERS_WAKE_PROMPT
        && isSessionOpeningPrompt(input, bare);
}

/**
 * The workflow notices that say they need no answer: a send state's message (WORKFLOW_UPDATE type `message`, "Use it as
 * the user asked; it needs no answer"). The run's end asks for a report and a request for an answer, so neither is one.
 */
const NO_ANSWER_WORKFLOW_UPDATE_TYPES: ReadonlySet<string> = new Set(["message"]);

/**
 * Review SDK3-F1: the notice type when `text` is exactly ONE workflow notice that needs no answer, as the runtime renders
 * it (workflowUpdateMessage): four lines, the header (type `message`), one plain sentence, the data line and the JSON on
 * one line that parses. Null for anything else: another type, a malformed notice, or a notice with anything before or
 * after it (a merged batch of queued messages joins their texts with blank lines). Fails closed.
 */
export function workflowSingleNoAnswerNotice(text: unknown): string | null {
    if (typeof text !== "string") return null;
    const lines = normalizePromptText(text).split("\n");
    if (lines.length !== 4) return null;
    const header = parseWorkflowUpdateHeader(lines[0]);
    if (!header || !NO_ANSWER_WORKFLOW_UPDATE_TYPES.has(header.type)) return null;
    if (!/^\[WORKFLOW_UPDATE(?: [a-z_]+=[^\s\]]+)+\]$/.test(lines[0])) return null;
    if (!lines[1].trim() || /[[\]<>]/.test(lines[1]) || lines[2] !== WORKFLOW_UPDATE_DATA_LINE) return null;
    try { JSON.parse(lines[3]); } catch { return null; }
    return header.type;
}

/**
 * Owner "No response" dump (2026-11-06): whether a turn answers only workflow notices that say they need no answer, in
 * a ROOT session, with no person's words folded in (held prompts, carried or open steers), no attachments and no
 * required tool. Two ways such a notice arrives:
 * - queued (the legacy delivery): the turn's prompt is exactly one such notice, and its server-stamped sender is the
 *   runtime's own for that notice type (SF-2), with no intake items. The queue merges messages whose senders share one
 *   key, and every system sender shares the key `system` (review SDK3-F1): a run's end, a request or any other system
 *   text merged after a message notice keeps the first one's sender. So the whole prompt must be one notice, as the
 *   runtime renders it (workflowSingleNoAnswerNotice); any concatenation keeps the error and its retries;
 * - durable intake: the turn's own prompt is the runtime's system-only prompt, and every intake item is exactly one such
 *   notice (an intake item is a send state's message the runtime stored itself).
 * Its empty answer is completed quietly, as F-C3's (TurnOptions.quietEmptyAnswer); every other empty answer keeps the
 * error and its retries. A child session never is: its empty completion would be reported to its parent.
 */
export function isQuietWorkflowNoticeTurn(input: {
    prompt?: string; parentSessionId?: string; requiredTool?: string; systemContextInPrompt?: boolean; sender?: unknown;
    stashedPrompts?: unknown; foldedText?: boolean; intakeTexts?: readonly string[] | null; attachments?: number;
}): boolean {
    if (input.parentSessionId || input.requiredTool || input.foldedText === true || (input.attachments ?? 0) !== 0) return false;
    if (Array.isArray(input.stashedPrompts) && input.stashedPrompts.length > 0) return false;
    const bare = (input.systemContextInPrompt ? splitSystemContextBlock(input.prompt ?? "").prompt : (input.prompt ?? "")).trim();
    const noAnswerType = (text: unknown): string | null => workflowSingleNoAnswerNotice(text);
    const intakeTexts = input.intakeTexts ?? null;
    if (intakeTexts !== null && intakeTexts.length > 0) {
        return bare === SYSTEM_ONLY_TURN_PROMPT && intakeTexts.every(text => noAnswerType(text) !== null);
    }
    const type = noAnswerType(bare);
    return type !== null && isWorkflowRuntimeSender(input.sender, type);
}


/**
 * Whether any text in `texts` carries a `[WORKFLOW_UPDATE ...]` notice from an
 * unmarked Workflow run. Marked system runs (identified via `system_ref` on the
 * run or workflow session, or by static descriptor ref in the header — never by
 * YAML hash) are ignored so they never trigger Workflow tools.
 */
export async function promptsHaveUnmarkedWorkflowUpdate(
    texts: readonly string[],
    store: Pick<WorkflowStore, "readRun" | "readSessionSystemRef">,
): Promise<boolean> {
    const headerRe = /\[WORKFLOW_UPDATE\b[^\]]*\]/g;
    for (const raw of texts) {
        if (!raw || !/\[WORKFLOW_UPDATE\b/.test(raw)) continue;
        const matches = raw.match(headerRe);
        if (!matches || matches.length === 0) return true;
        for (const block of matches) {
            const parsed = parseWorkflowUpdateHeader(block);
            if (!parsed) return true;
            const wfField = parsed.fields.workflow;
            if (typeof wfField === "string" && wfField.length > 0) {
                const at = wfField.indexOf("@");
                const wfName = at >= 0 ? wfField.slice(0, at) : wfField;
                if (systemWorkflowMarkerForDefinitionName(wfName)) continue;
            }
            const runId = parsed.fields.run;
            if (
                typeof runId === "string"
                && runId.length > 0
                && runId !== "-"
                && store
                && typeof store === "object"
                && "readRun" in store
                && typeof store.readRun === "function"
            ) {
                try {
                    const run = await store.readRun(runId);
                    if (normalizeSystemMarker(run?.systemRef)) continue;
                } catch {
                    // A read that fails is no trigger.
                    continue;
                }
            }
            const fromId = parsed.fields.from;
            if (
                typeof fromId === "string"
                && fromId.length > 0
                && fromId !== "-"
                && store
                && typeof store === "object"
                && "readSessionSystemRef" in store
                && typeof store.readSessionSystemRef === "function"
            ) {
                try {
                    const sessionRef = await store.readSessionSystemRef(fromId);
                    if (normalizeSystemMarker(sessionRef)) continue;
                } catch {
                    // A read that fails is no trigger.
                    continue;
                }
            }
            return true;
        }
    }
    return false;
}

/**
 * Whether a prompt is the runtime's own notice, recorded as a system.message. A workflow's message is one only when the
 * runtime queued it with its own sender (`sender`, the queued message's server-stamped sender; SF-2).
 */
function isInternalSystemPrompt(text?: string, sender?: unknown): boolean {
    const normalized = normalizePromptText(text);
    if (!normalized) return false;
    if (/^\[WORKFLOW_UPDATE\b/i.test(normalized)) return workflowUpdateSender(normalized, sender) !== null;
    if (/^\[SANDBOX_CLEANUP_RUN_ENDED\b/i.test(normalized)) return isWorkflowRuntimeSender(sender, "ended");

    return /^\[SYSTEM:/i.test(normalized)
        || /^\[CHILD_UPDATE\b/i.test(normalized)
        || /^\[SESSION_MESSAGE(?:_RESPONSE)?\b/i.test(normalized)
        || /^Sub-agent spawned successfully\./i.test(normalized)
        || /^Message sent to sub-agent /i.test(normalized)
        || /^No sub-agents have been spawned yet\./i.test(normalized)
        || /^Sub-agent status report \(/i.test(normalized)
        || /^Active sessions \(/i.test(normalized)
        || /^Sub-agents completed:/i.test(normalized)
        || /^Sub-agent .* has been (completed gracefully|cancelled|deleted)\./i.test(normalized)
        || /^Graceful (completion|cancellation|deletion) requested for sub-agent /i.test(normalized)
        || /^(spawn_agent|message_agent|check_agents|wait_for_agents|complete_agent|cancel_agent|delete_agent) failed/i.test(normalized);
}

/**
 * The live CLI is alive but no longer knows the session: the activity resumes it and re-runs the turn at once.
 * A closed or disposed connection (issue 329) is not handled here: its runtime is gone, so the activity drops the
 * warm session, skips the snapshot commit and returns the transport-loss error, and the orchestration's
 * connection-closed retry resumes the session on a fresh runtime from the last committed snapshot, on any worker.
 */
function isLiveSessionLostErrorMessage(message?: string): boolean {
    const normalized = String(message || "");
    return /\bSession not found\b/i.test(normalized);
}

/** Issue 329: how long a turn that lost its runtime waits for its warm session's disconnect before forgetting it. */
const TRANSPORT_LOSS_DESTROY_DEADLINE_MS = 5_000;

/**
 * Issue I1 (reviews R3-3, R4-3): how long a turn that drops its warm session (a run a Stop settled by force, or a decided
 * visit's turn that lost its Copilot session) waits for the disconnect before forgetting the handle, so the session lock is
 * released even when the CLI no longer answers. It bounds the disconnect only, not the workspace-task cancel before it.
 */
const DROPPED_TURN_DESTROY_DEADLINE_MS = 5_000;

/** Issue I1 (review R3-1): how long the read of a turn's Workflow visit waits for a decision still in flight. */
const WORKFLOW_VISIT_READ_LOCK_MS = 10_000;

/** Issue I1 (whole-PR review P-1): when the report's second task cancel runs, for work the report's own message started. */
const WORKFLOW_REPORT_TASK_RECHECK_MS = 2_000;

function isToolCallTranscriptCorruptionErrorMessage(message?: string): boolean {
    const normalized = String(message || "");
    return normalized.includes("assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'")
        || /Invalid value for 'content': expected a string, got null/i.test(normalized);
}

function isMissingSessionStateErrorMessage(message?: string): boolean {
    return String(message || "").includes(SESSION_STATE_MISSING_PREFIX);
}

function stripMissingSessionStatePrefix(message?: string): string {
    const normalized = String(message || "");
    const index = normalized.indexOf(SESSION_STATE_MISSING_PREFIX);
    if (index < 0) return normalized.trim();
    return normalized.slice(index + SESSION_STATE_MISSING_PREFIX.length).trim();
}

function buildUnrecoverableSessionLossMessage(sessionId: string, detail: string): string {
    return `${SESSION_STATE_MISSING_PREFIX} unrecoverable live Copilot session loss for ${sessionId}. ` +
        `The runtime attempted to resume or rehydrate the session, but recovery failed. ` +
        `Some very recent in-memory state may have been lost. ${detail}`;
}

function buildLossyReplayMessage(sessionId: string, detail: string): string {
    return `The runtime detected missing Copilot session state for ${sessionId} while resuming a later turn. ` +
        `It will recreate a fresh Copilot session and replay the pending turn from durable orchestration context. ` +
        `Some very recent work may be missing or partially executed. ${detail}`.trim();
}

/**
 * Issue 520: fixed message thrown when the refused-resume guard fails an attempt (a recovery probe/download error or a
 * second open failure after restore). It states only what happened: recovery failed and no fresh replay ran (a failed
 * probe does not know whether a snapshot exists). It holds no session id, version, digits, cause text, or classifier
 * tokens (missing-state prefix, connection-closed phrase, or credential phrases), so every non-typed guard failure
 * takes the bounded generic retry path; the original error stays in `cause` and is logged in the worker trace.
 */
const STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE =
    "Could not recover session state. No fresh replay was attempted.";

function normalizeEventData(eventData?: Record<string, unknown>): Record<string, unknown> | null {
    return eventData && typeof eventData === "object" ? eventData : null;
}

/**
 * How many messages a turn without a sender was merged from (review SF-1), or null: the orchestration's queue merges
 * consecutive queued prompts into one turn and gives it no sender when their senders differ, with every message's
 * client id. Two or more ids without a sender is such a turn. Pure.
 */
export function mergedTurnMessages(sender: unknown, clientMessageIds: readonly string[]): number | null {
    if (sender && typeof sender === "object") return null;
    return clientMessageIds.length >= 2 ? clientMessageIds.length : null;
}

/**
 * The event as the transcript records it: an SDK system prompt echo becomes its summary (exported for tests). The summary
 * is fixed words and the echo's length only (stage 2 review S2SF-F2): anyone who may read the session reads its
 * transcript, and the echo's first words are the base instructions, which may carry private instructions. A workflow
 * agent session's whole text is kept apart, redacted, for the Workflow's owner only (keepWorkflowBaseInstructions).
 */
export function summarizeSdkSystemPromptEchoEvent(
    event: { eventType: string; data: unknown },
): { eventType: string; data: unknown } | null {
    if (event.eventType !== "system.message") return event;
    const data = normalizeEventData(event.data as Record<string, unknown> | undefined);
    // FU-21: the echo by its first words or by its shape (the model's role "system" and an interaction id; base-instructions.ts).
    const content = sdkSystemPromptEchoContent({ eventType: event.eventType, data });
    if (content === null) return event;
    return {
        ...event,
        data: {
            ...(data ?? {}),
            content: `[SYSTEM: Copilot SDK rebuilt the full system prompt for model input. Full content omitted from CMS (${content.length} chars).]`,
        },
    };
}

function activityTrace(activityCtx: any, label: string): (message: string) => void {
    return (message: string) => {
        activityCtx.traceInfo(`[${label}] ${message}`);
    };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error ?? "");
}

async function recordLossyHandoffEvent(
    catalog: SessionCatalog | null | undefined,
    sessionId: string,
    workerNodeId: string | undefined,
    data: Record<string, unknown>,
    traceFailure: (message: string) => void,
): Promise<void> {
    if (!catalog) return;
    await catalog.recordEvents(sessionId, [{
        eventType: "session.lossy_handoff",
        data,
    }], workerNodeId).catch((error: unknown) => {
        traceFailure(`CMS lossy handoff event failed: ${errorMessage(error)}`);
    });
    await catalog.upsertSessionMetricSummary(sessionId, {
        lossyHandoffCountIncrement: 1,
    }).catch((error: unknown) => {
        traceFailure(`CMS lossy handoff summary update failed: ${errorMessage(error)}`);
    });
}

/**
 * Issue 329 (review S11): whether the turn just before `turnIndex` started a fresh conversation, saved nothing and
 * ended unpublished (its Copilot runtime was lost, or it was stopped), as that turn's own `session.snapshot_unpublished`
 * record states. The record outlives the dirty dir that holds the same evidence (uncommittedDiscard), so it also serves
 * a worker that never had that dir, or lost it to the eviction sweep. Only the latest turn record counts, and only one
 * that names the preceding turn of the same epoch: a later turn that saved, or a record from an older worker without
 * `freshChain`, leaves the store's emptiness unexplained. A failed read is no witness.
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla ProofRead
async function unsavedFreshPredecessorRecorded(
    catalog: SessionCatalog,
    sessionId: string,
    turnIndex: number,
    turnKey: string | undefined,
    transcriptEpoch: number,
    traceFailure: (message: string) => void,
): Promise<boolean> {
    let events: Array<{ seq?: unknown; eventType?: string; data?: any }>;
    try {
        events = await catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 20, ["session.snapshot_unpublished"]) as any;
    } catch (error: unknown) {
        traceFailure(`reading the unpublished-turn records failed: ${errorMessage(error)}`);
        return false;
    }
    // A dehydrate's record names its dehydrateReason; only the turns' own records count. Review TH-2 (#382): a cancelled
    // attempt's record (it may land after its retry's) and an earlier attempt of this same turn say nothing about the
    // preceding turn, so neither can shadow its record.
    const latest = (events ?? [])
        .filter((event) => event?.eventType === "session.snapshot_unpublished"
            && event.data && typeof event.data === "object"
            && event.data.dehydrateReason === undefined
            && typeof event.data.turnIndex === "number"
            && event.data.reason !== "cancelled"
            && !(turnKey && event.data.turnKey === turnKey))
        .reduce<{ seq?: unknown; data?: any } | null>((best, event) => (!best || Number(event.seq) > Number(best.seq) ? event : best), null);
    const data = latest?.data;
    return Boolean(data)
        && (data.reason === "transport_loss" || data.reason === "stopped" || data.reason === "not_run")
        && data.freshChain === true
        && data.modelMemoryCommitted === false
        && data.baseVersion === 0
        && data.turnIndex === turnIndex - 1
        && (data.transcriptEpoch ?? 0) === transcriptEpoch
        && Boolean(data.turnKey) && data.turnKey !== turnKey;
}

function finiteMetricNumber(value: unknown): number | null {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function buildUsageSummaryUpsert(data: unknown): {
    tokensInputIncrement?: number;
    tokensOutputIncrement?: number;
    tokensCacheReadIncrement?: number;
    tokensCacheWriteIncrement?: number;
} | null {
    // Convention: tokensInputIncrement is the *inclusive* prompt-token count:
    // it INCLUDES tokensCacheReadIncrement AND tokensCacheWriteIncrement.
    // That is how the Copilot SDK reports usage for every vendor it fronts —
    // verified on 2026-08-27 across GPT, Claude, Grok and MAI: in every
    // recorded turn cache_read + cache_write <= input, and equal to it when
    // a turn wrote to the cache. computeCacheHitRatio() in cms.ts (cache_read
    // / input) and cms_provider_settle_turn (total = input + output, since
    // 0070) both rest on it. If a future provider ever reports input_tokens
    // EXCLUDING the cached prefix (Anthropic's raw API does), normalize here
    // BEFORE storing — do not invert the convention downstream.
    const usage = (data ?? {}) as Record<string, unknown>;
    const tokensInputIncrement = finiteMetricNumber(usage.inputTokens ?? usage.prompt_tokens);
    const tokensOutputIncrement = finiteMetricNumber(usage.outputTokens ?? usage.completion_tokens);
    const tokensCacheReadIncrement = finiteMetricNumber(usage.cacheReadTokens ?? usage.cached_prompt_tokens);
    const tokensCacheWriteIncrement = finiteMetricNumber(usage.cacheWriteTokens);

    if (
        tokensInputIncrement == null
        && tokensOutputIncrement == null
        && tokensCacheReadIncrement == null
        && tokensCacheWriteIncrement == null
    ) {
        return null;
    }

    return {
        ...(tokensInputIncrement != null ? { tokensInputIncrement } : {}),
        ...(tokensOutputIncrement != null ? { tokensOutputIncrement } : {}),
        ...(tokensCacheReadIncrement != null ? { tokensCacheReadIncrement } : {}),
        ...(tokensCacheWriteIncrement != null ? { tokensCacheWriteIncrement } : {}),
    };
}

/** @internal */
export function isFailureToolCompletion(data: unknown): boolean {
    const eventData = normalizeEventData(data as Record<string, unknown> | undefined);
    if (!eventData) return false;
    return eventData.success === false
        || eventData.resultType === "failure"
        || typeof eventData.error === "string"
        || typeof eventData.errorMessage === "string";
}

/** Metric-only observation of finished parent and native tool calls. Never throws. */
function observeToolCompletion(event: { eventType: string; data: unknown }): void {
    if (event.eventType !== "tool.execution_complete" && event.eventType !== "native.tool.execution_complete") return;
    try {
        runtimeMetrics().toolCall(isFailureToolCompletion(event.data) ? "error" : "success");
    } catch {}
}

async function readTargetOrchestrationVersion(
    duroxideClient: any,
    targetOrchId: string,
): Promise<string | null> {
    if (!duroxideClient || typeof duroxideClient.getInstanceInfo !== "function") return null;
    try {
        const info = await duroxideClient.getInstanceInfo(targetOrchId);
        return extractSessionOrchestrationVersion(info);
    } catch {
        return null;
    }
}

async function assertTargetOrchestrationSupported(
    duroxideClient: any,
    targetOrchId: string,
    targetSessionId: string,
    operation: string,
): Promise<void> {
    const version = await readTargetOrchestrationVersion(duroxideClient, targetOrchId);
    if (isRetiredSessionOrchestrationVersion(version)) {
        throw retiredSessionOrchestrationError(version!, {
            sessionId: targetSessionId,
            operation,
        });
    }
}

// ─── SessionProxy ────────────────────────────────────────────────
// The orchestration's view of a specific ManagedSession.
// Each method maps 1:1 to an activity dispatched to the session's worker node.

import { isReasoningEffort, type ContextTier, type ReasoningEffort } from "./model-providers.js";

const DISTILLER_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const DISTILLER_TIERS = new Set(["default", "long_context"]);

/** Operator-supplied effort, validated. Unknown values fall back to the model default. */
function normalizeDistillerEffort(value?: string): ReasoningEffort | undefined {
    return value && DISTILLER_EFFORTS.has(value) ? (value as ReasoningEffort) : undefined;
}

/** Operator-supplied context tier, validated the same way. */
function normalizeDistillerTier(value?: string): ContextTier | undefined {
    return value && DISTILLER_TIERS.has(value) ? (value as ContextTier) : undefined;
}

export function createSessionProxy(
    ctx: any,
    sessionId: string,
    affinityKey: string,
    config: SerializableSessionConfig,
    routingContract?: ActivityRoutingContract,
) {
    return {
        runTurn(
            prompt: string,
            bootstrap?: boolean,
            turnIndex?: number,
            turnMeta?: { parentSessionId?: string; nestingLevel?: number; requiredTool?: string; cycleOrigin?: "cron" | "cron_at"; retryCount?: number; turnName?: string; earlierTurnNames?: string[]; clientMessageIds?: string[]; sender?: unknown; snapshot?: { expectedVersion?: number; turnKey: string }; attachments?: Array<{ filename: string; contentType: string; sizeBytes: number }>; transcriptEpoch?: number; epochStart?: boolean; stashedPrompts?: string[]; stashedAttachments?: Array<{ filename: string; contentType: string; sizeBytes: number }>; workspaceRevision?: number; workspaceNotice?: string; carriedSteers?: import("./types.js").LateSteer[]; intake?: IntakeTurnField; promptRecorded?: boolean },
        ) {
            // Workflow intake (1.0.83): turns run as runTurnV5 /
            // runTurnEpochV5, on the turn-control path, with the workflow-
            // request tag only; their input may carry the invocation's
            // `intake` field.
            const signalsV1 = routingContract === "signals-v1";
            const toolComposition = routingContract === "tool-composition-v1" || signalsV1;
            const workflowIntake = routingContract === "workflow-intake-v1" || toolComposition;
            const turnControl = routingContract === "turn-control-v1" || workflowIntake;
            const task = ctx.scheduleActivityOnSession(
                // The epoch-start turn is a distinct activity name (runTurn2):
                // with an explicit contract since 1.0.67. New handoffs ALSO
                // require a capability tag: activity names alone do not stop
                // old workers from dequeuing work they cannot execute.
                // Session turn control (1.0.81): runTurnV4 / runTurnEpochV4.
                signalsV1
                    ? SIGNALS_TURN_ACTIVITY_NAMES[turnMeta?.epochStart ? "runTurn2" : "runTurn"]
                    : toolComposition
                    ? COMPOSITION_TURN_ACTIVITY_NAMES[turnMeta?.epochStart ? "runTurn2" : "runTurn"]
                    : workflowIntake
                    ? WORKFLOW_INTAKE_TURN_ACTIVITY_NAMES[turnMeta?.epochStart ? "runTurn2" : "runTurn"]
                    : turnControl
                    ? TURN_CONTROL_ACTIVITY_NAMES[turnMeta?.epochStart ? "runTurn2" : "runTurn"]
                    : routedActivityName(turnMeta?.epochStart ? "runTurn2" : "runTurn", routingContract),
                {
                    sessionId,
                    prompt,
                    config,
                    ...(bootstrap ? { bootstrap: true } : {}),
                    ...(turnIndex != null ? { turnIndex } : {}),
                    ...(turnMeta?.parentSessionId ? { parentSessionId: turnMeta.parentSessionId } : {}),
                    ...(turnMeta?.nestingLevel != null ? { nestingLevel: turnMeta.nestingLevel } : {}),
                    ...(turnMeta?.requiredTool ? { requiredTool: turnMeta.requiredTool } : {}),
                    ...(turnMeta?.cycleOrigin ? { cycleOrigin: turnMeta.cycleOrigin } : {}),
                    ...(turnMeta?.retryCount != null ? { retryCount: turnMeta.retryCount } : {}),
                    ...(turnMeta?.turnName ? { turnName: turnMeta.turnName } : {}),
                    ...(turnMeta?.earlierTurnNames ? { earlierTurnNames: turnMeta.earlierTurnNames } : {}),
                    ...(turnMeta?.clientMessageIds && turnMeta.clientMessageIds.length > 0
                        ? { clientMessageIds: turnMeta.clientMessageIds }
                        : {}),
                    // Security-model sender identity: forward it into the runTurn
                    // activity input so the worker records it on the user.message
                    // event (session-proxy reads input.sender below).
                    ...(turnMeta?.sender ? { sender: turnMeta.sender } : {}),
                    // Issue 513 (1.0.88): an earlier attempt of this prompt returned a result, so its record is written.
                    ...(turnMeta?.promptRecorded ? { promptRecorded: true } : {}),
                    ...(turnMeta?.snapshot ? { snapshot: turnMeta.snapshot } : {}),
                    // Image attachment REFS only — the worker fetches bytes from
                    // the artifact store inside the activity (never on the wire).
                    ...(turnMeta?.attachments && turnMeta.attachments.length > 0
                        ? { attachments: turnMeta.attachments }
                        : {}),
                    ...(turnMeta?.transcriptEpoch ? { transcriptEpoch: turnMeta.transcriptEpoch } : {}),
                    ...(turnMeta?.epochStart ? { epochStart: true } : {}),
                    // Prompts the budget gate refused on earlier attempts. The
                    // orchestration sends them, the worker-side fold replays
                    // them — and this spread is the wire between the two. It
                    // was missing on first ship: both ends were built and the
                    // field died HERE, so the replay never executed and
                    // delivery was whatever the rebuilt history happened to
                    // make the model say. The same three-place wiring class
                    // as the regen-tool gap.
                    ...(turnMeta?.stashedPrompts && turnMeta.stashedPrompts.length > 0
                        ? { stashedPrompts: turnMeta.stashedPrompts }
                        : {}),
                    // 1.0.80 (each only when set): held images, the workspace
                    // revision, and the pending workspace note.
                    ...(turnMeta?.stashedAttachments && turnMeta.stashedAttachments.length > 0
                        ? { stashedAttachments: turnMeta.stashedAttachments }
                        : {}),
                    ...(turnMeta?.workspaceRevision ? { workspaceRevision: turnMeta.workspaceRevision } : {}),
                    ...(turnMeta?.workspaceNotice ? { workspaceNotice: turnMeta.workspaceNotice } : {}),
                    // 1.0.81: steers carried from an earlier turn, folded by the worker.
                    ...(turnControl && turnMeta?.carriedSteers && turnMeta.carriedSteers.length > 0
                        ? { carriedSteers: turnMeta.carriedSteers }
                        : {}),
                    // 1.0.83: the invocation this attempt carries, composed by the worker before the prompt it sends.
                    ...(workflowIntake && turnMeta?.intake ? { intake: turnMeta.intake } : {}),
                },
                affinityKey,
            );
            // Workflow intake (1.0.83): only workers that declare the
            // workflow-request capability run these turns; an older worker
            // would ignore the `intake` field and drop its items.
            if (signalsV1) return routeSignalsActivity(task);
            if (toolComposition) return routeToolCompositionActivity(task);
            if (workflowIntake) return routeWorkflowRequestActivity(task);
            // Session turn control (1.0.81): every turn goes only to workers
            // that listen for controls. Those workers also declare the
            // handoff and workspace tags.
            if (turnControl) return routeTurnControlActivity(task);
            // Session workspaces (1.0.80): the turn of a session that has, or
            // had, a workspace goes only to workers that know workspaces. An
            // older worker would run it in its own folder.
            return (config as { workspace?: unknown }).workspace || (turnMeta?.workspaceRevision ?? 0) > 0
                ? routeWorkspaceActivity(task)
                : routeHandoffActivity(task, routingContract);
        },
        captureSpawnTools(childConfig: SerializableSessionConfig, grant: import("./tool-grant.js").CapabilityToolGrant | undefined,
            tools: import("./tool-grant.js").ToolCeiling | undefined, agent: ResolvedAgentDefinition | null, legacyToolNames = false,
            parentContext?: { transcriptEpoch: number; workspaceRevision: number; turnIndex?: number }) {
            return routeToolCompositionActivity(ctx.scheduleActivityOnSession("captureSpawnToolsV1", {
                parentSessionId: sessionId, parentConfig: config, childConfig, grant, tools, agent,
                ...(parentContext ? { parentContext } : {}),
                ...(legacyToolNames ? { legacyToolNames: true } : {}),
            }, affinityKey));
        },
        hydrate() {
            return ctx.scheduleActivityOnSession(
                "hydrateSession",
                { sessionId },
                affinityKey,
            );
        },
        destroy() {
            return ctx.scheduleActivityOnSession(
                "destroySession",
                { sessionId },
                affinityKey,
            );
        },
        /** Session workspaces (1.0.80): the attach and the path check, on the worker that holds the session. */
        checkWorkspace(args: { workspace: import("./types.js").SessionWorkspace; revision: number; turnIndex: number; previous?: import("./types.js").SessionWorkspace | null }) {
            return routeWorkspaceActivity(ctx.scheduleActivityOnSession(
                "checkWorkspace",
                { sessionId, ...args },
                affinityKey,
            ));
        },
        /** Session workspaces (1.0.80): cancel shells, disconnect and tell the provider, on the worker that holds the session. */
        releaseWorkspace(args: { reason: string; revision?: number; turnIndex?: number }) {
            return routeWorkspaceActivity(ctx.scheduleActivityOnSession(
                "releaseWorkspace",
                { sessionId, ...args },
                affinityKey,
            ));
        },
        /**
         * Stop-turn fast-path interrupt: lands on the worker owning the warm
         * session and aborts the in-flight turn CONCURRENTLY with the still
         * running `runTurn` activity (requires stable workerNodeId + a free
         * worker slot; otherwise the dropped-future backstop still stops it).
         */
        abortTurn(reason: string, expectedTurnIndex?: number) {
            return ctx.scheduleActivityOnSession(
                "abortTurn",
                {
                    sessionId,
                    reason,
                    ...(expectedTurnIndex != null ? { expectedTurnIndex } : {}),
                },
                affinityKey,
            );
        },
    };
}

export function buildRunTurnConfig(
    inputConfig: SerializableSessionConfig,
    hostname: string,
    fallbackAgentIdentity?: string,
): SerializableSessionConfig {
    const runConfig: SerializableSessionConfig = {
        ...inputConfig,
        turnSystemPrompt: mergePromptSections([
            inputConfig.turnSystemPrompt,
            `Running on host "${hostname}".`,
        ]),
    };

    if (!runConfig.agentIdentity && fallbackAgentIdentity) {
        runConfig.agentIdentity = fallbackAgentIdentity;
    }

    return runConfig;
}

async function applyWorkflowToolContext(
    config: SerializableSessionConfig & Pick<ManagedSessionConfig, "workflowAgentChild" | "workflowInsideWorkflow" | "workflowToolLimit">,
    lineage: WorkflowLineage | null,
    store?: WorkflowStore,
): Promise<WorkflowAgentToolContext | undefined> {
    const root = lineage?.agentRoot;
    if (root?.distance === 0) config.workflowAgentChild = true;
    if (workflowDefinitionToolsRefused(lineage)) config.workflowInsideWorkflow = true;
    if (root && store) {
        const limit = await store.readAgentToolLimit(root.nodeExecutionId);
        if (limit !== null) config.workflowToolLimit = limit;
    }
    return root?.distance === 0
        ? { workflowSessionId: root.workflowSessionId, nodeExecutionId: root.nodeExecutionId } : undefined;
}

/**
 * Derive the app-assigned CRAWLER role from the bound agent definition.
 *
 * The crawler role is a property of the AGENT, not of a session: it is resolved
 * from the worker's static, loaded agent definitions every turn by matching the
 * session's resolved identity (agentIdentity / boundAgentName) against each
 * agent's CANONICAL identifier (id / name). Because the agent list is static
 * worker configuration, this is deterministic and replay-safe.
 *
 * Deriving it here (rather than trusting a persisted `isCrawler` / legacy
 * `isHarvester`) means the role can NEVER be inherited from a parent session or
 * smuggled in via a stale serialized config — a child only becomes a crawler if
 * its OWN bound agent declares `crawler: true` (or legacy `harvester: true`).
 * System agents (e.g. facts-manager) that should be crawler-capable get the
 * tools through the SessionManager gating, not here.
 *
 * SECURITY (P5 review BLOCKER#2): `title` is display metadata, NOT an
 * authorization key — matching on it would let a non-crawler whose title
 * normalizes to a crawler's identity receive the privileged crawl queue
 * (`facts_read_uncrawled` / `facts_set_crawled`, which read facts across ALL
 * scopes). We match only `id` / `name`, and we FAIL CLOSED on ambiguity: when
 * more than one loaded agent resolves to the same normalized identity, the
 * privileged role is granted only if EVERY one declares the crawler role.
 */
export function resolveCrawlerRole(
    identity: string | undefined,
    boundAgentName: string | undefined,
    userAgents?: Array<{ name?: string; id?: string; title?: string; crawler?: boolean; harvester?: boolean }>,
    systemAgents?: Array<{ name?: string; id?: string; title?: string; crawler?: boolean; harvester?: boolean }>,
): boolean {
    const norm = (v?: string) => (v || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    const target = norm(identity) || norm(boundAgentName);
    if (!target) return false;
    const agents = [...(userAgents ?? []), ...(systemAgents ?? [])];
    // Canonical identifiers ONLY — never `title`.
    const matches = agents.filter((a) => {
        const candidates = [a.id, a.name].map(norm).filter(Boolean);
        return candidates.includes(target);
    });
    if (matches.length === 0) return false;
    const hasCrawlerRole = (agent: { crawler?: boolean; harvester?: boolean }) => agent.crawler === true || agent.harvester === true;
    // Fail closed on a normalized-id/name collision: do not let an ambiguous
    // match between a crawler and a non-crawler escalate to the role.
    return matches.every(hasCrawlerRole);
}

/**
 * Sessions whose bound-agent restore has already been announced by THIS
 * worker process. The backfill re-fires every turn for a session whose
 * durable input lacks the binding (the input itself cannot be repaired), and
 * without this set each of those turns wrote another
 * `session.bound_agent_restored` event. Once per session per process is
 * enough for observability; a pod move costs at most one duplicate. Swept
 * wholesale at a bound so a long-lived worker cannot grow it forever.
 */
const boundAgentRestoreAnnounced = new Set<string>();
const BOUND_AGENT_RESTORE_ANNOUNCED_SWEEP_AT = 5_000;

/**
 * Session workspaces: the `seconds` a workspace wait carries for handlers
 * that do not own the retry schedule. 1.0.80+ computes its own schedule.
 */
const WORKSPACE_WAIT_FALLBACK_SECONDS = 30;

/**
 * Backfill a session's bound agent from the CMS catalog row.
 *
 * WHY THIS EXISTS: a top-level session's creation config lives in an
 * IN-MEMORY map on the API server that created it (`client.ts`
 * `sessionConfigs`). The orchestration is started lazily by whichever server
 * process handles the FIRST MESSAGE — and with more than one portal replica
 * behind a load balancer, that is routinely a different process. The lookup
 * misses, and the orchestration input is started with an empty config: no
 * `boundAgentName`, no model, nothing. The model already self-heals from the
 * catalog row (catalog-authoritative adoption in runTurn) and so does
 * `agentIdentity` — but the PROMPT layer and per-agent MCP grants key off
 * `boundAgentName`, so an API-created agent session ran with its agent's
 * title and tools-ish surface but NONE of its instructions. Measured on a
 * live fleet 2026-08-31: every MCP-created agent session composed only the
 * base + app-default layers.
 *
 * The CMS row's `agentId` is written by createSessionForAgent at create time
 * and is authoritative, exactly like the model. Backfill from it, guarded:
 *
 *   - only when the input carried no boundAgentName (never override);
 *   - only when the id matches a loaded USER agent by canonical name/id —
 *     a system agent must never be backfilled into the app-agent layering,
 *     which would hand it the app default prompt it deliberately does not
 *     get (and service identities like regen-distiller are not user agents,
 *     so they fall out here too);
 *   - never when the input explicitly declared a non-app prompt layering.
 *
 * Exact-name result: the prompt lookup is keyed by the agent's exact name,
 * so the matched agent's own `name` is returned, not the raw row value.
 *
 * @internal exported for tests
 */
export function resolveBoundAgentBackfill(
    runConfig: SerializableSessionConfig,
    catalogAgentId: string | null | undefined,
    userAgents?: Array<{ name?: string; id?: string }>,
): string | undefined {
    if (runConfig.boundAgentName) return undefined;
    const kind = runConfig.promptLayering?.kind;
    if (kind && kind !== "app-agent") return undefined;
    const wanted = String(catalogAgentId ?? "").trim();
    if (!wanted) return undefined;
    const match = (userAgents ?? []).find((a) => a.name === wanted || a.id === wanted);
    return match?.name || undefined;
}

/** @deprecated Use `resolveCrawlerRole`; retained for compatibility. */
export const resolveHarvesterRole = resolveCrawlerRole;

/** @internal Child model options shared by inline and activity spawn paths. */
export function childModelCreationOptions(config: SerializableSessionConfig) {
    return {
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        contextTier: config.contextTier,
        childContract: config.childContract,
    };
}

/**
 * @internal The model settings a child takes from a parent that a provider delete moved
 * (CMS 0111). The parent's catalog row names the moved model; its orchestration still names
 * the deleted one. The child inherits the moved model when the child's owner may run its
 * provider: a shared one, or one of its own. A system parent's child is an ordinary session of
 * the System user, so it may not run a provider that only system sessions may use. Otherwise
 * the child takes its own default, and so does a failed lookup. Null when the parent was not
 * moved.
 *
 * `requested` is for the orchestration's spawn path, which sends one model and cannot tell an
 * inherited model from a chosen one. A requested model stays (null) unless the lookups show that
 * the child may not run it: such a model is taken as the orchestration's copy of the deleted model.
 * A failed lookup, or an owner that could not be read (`ownerKnown: false`), keeps the requested
 * model, so the model check at creation decides.
 */
export async function movedParentChildModel(
    parentRow: {
        model?: string | null;
        reasoningEffort?: string | null;
        contextTier?: string | null;
        modelResolutionSource?: string | null;
    } | null | undefined,
    store: {
        lookupUserId(principal: import("./cms.js").UserPrincipal): Promise<number | null>;
        getCredential(name: string, viewer: number | null): Promise<unknown>;
    } | null | undefined,
    childOwner: import("./cms.js").UserPrincipal | null,
    requested?: { model?: string | null; ownerKnown?: boolean },
): Promise<Partial<SerializableSessionConfig> | null> {
    if (parentRow?.modelResolutionSource !== PROVIDER_REMOVED_MODEL_SOURCE) return null;
    let ownerKnown = requested?.ownerKnown !== false;
    const ownerId = store && childOwner
        ? await store.lookupUserId(childOwner).catch(() => { ownerKnown = false; return null; })
        : null;
    // undefined: a lookup failed, so nobody knows.
    const mayRun = async (model: string | null | undefined): Promise<boolean | undefined> => {
        const provider = String(model ?? "").split(":")[0];
        if (!store || !provider) return false;
        try {
            return (await store.getCredential(provider, ownerId)) != null;
        } catch {
            return undefined;
        }
    };
    if (requested?.model && (ownerKnown ? await mayRun(requested.model) : undefined) !== false) return null;
    return await mayRun(parentRow.model) === true
        ? {
            model: parentRow.model ?? undefined,
            reasoningEffort: (parentRow.reasoningEffort ?? undefined) as SerializableSessionConfig["reasoningEffort"],
            contextTier: (parentRow.contextTier ?? undefined) as SerializableSessionConfig["contextTier"],
        }
        : { model: undefined, reasoningEffort: undefined, contextTier: undefined };
}

/**
 * @internal The model settings of a child that the orchestration's spawn path creates.
 *
 * That path sends the parent's orchestration config. After a provider delete moved the parent
 * (CMS 0111), that config still names the deleted model, which the model check below refuses.
 * So the moved-parent rule runs first. A child left to its own default skips the check, so its
 * creation applies the owner's defaults, as in the turn's spawn path.
 *
 * Then a parent model that was created with a bare alias such as "gpt-4.1" is normalized, and
 * inherited settings for a different model are cleared or retargeted before the stricter runtime
 * sees the new child. The durable activity input predates this, so settings arriving through it
 * are treated as inherited state and corrected for the target model. Fresh tool calls reject
 * unsupported explicit settings before this point.
 */
export async function orchestrationSpawnChildConfig(opts: {
    config: SerializableSessionConfig;
    parentSessionId: string;
    sessionManager: Pick<SessionManager, "normalizeModelRef" | "resolveModelSwitchConfigForSession">;
    catalog: SessionCatalog | null | undefined;
    /** The lineage's effective owner (null: none). Rejects when the lineage could not be read. */
    getLineageOwner: () => Promise<import("./cms.js").UserPrincipal | null>;
    trace: (message: string) => void;
    log?: (message: string) => void;
}): Promise<SerializableSessionConfig> {
    const childConfig: SerializableSessionConfig = { ...opts.config };
    const store = opts.catalog?.providers;
    if (store) {
        const parentRow = await cmsRetryBestEffort(
            `spawnChildSession.getSession parent-model=${opts.parentSessionId}`,
            () => opts.catalog!.getSession(opts.parentSessionId),
            opts.log,
        );
        if (parentRow?.modelResolutionSource === PROVIDER_REMOVED_MODEL_SOURCE) {
            let ownerKnown = true;
            const owner = await opts.getLineageOwner().catch(() => { ownerKnown = false; return null; });
            const moved = await movedParentChildModel(parentRow, store, owner, { model: childConfig.model, ownerKnown });
            if (moved) {
                Object.assign(childConfig, moved);
                opts.trace(`moved parent: child model ${childConfig.model ?? "own default"}`);
                if (!childConfig.model) return childConfig;
            }
        }
    }
    const normalizedModel = opts.sessionManager.normalizeModelRef(childConfig.model);
    if (normalizedModel) {
        childConfig.model = normalizedModel;
        const resolvedModel = await opts.sessionManager.resolveModelSwitchConfigForSession(
            opts.parentSessionId,
            normalizedModel,
        );
        if (resolvedModel.reasoningEffort !== undefined) {
            childConfig.reasoningEffort = resolvedModel.reasoningEffort ?? undefined;
        }
        if (resolvedModel.contextTier !== undefined) {
            childConfig.contextTier = resolvedModel.contextTier ?? undefined;
        }
    }
    opts.trace(`model normalization done (${childConfig.model ?? "inherit"})`);
    return childConfig;
}

/** @internal Initial turn options shared by every named-agent creation path. */
export function bootstrapTurnOptions(requiredTool?: string) {
    return {
        bootstrap: true as const,
        ...(requiredTool ? { requiredTool } : {}),
    };
}



// ─── SessionManagerProxy ─────────────────────────────────────────
// The orchestration's view of the SessionManager singleton.
// Operations that don't require session affinity.

export function createSessionManagerProxy(
    ctx: any,
    routingContract?: ActivityRoutingContract,
    options?: { childResultProvenance?: boolean },
) {
    return {
        listModels() {
            return ctx.scheduleActivity("listModels", {});
        },
        summarizeSession(sessionId: string) {
            return ctx.scheduleActivity("summarizeSession", { sessionId });
        },
        /** Spawn a child session via the PilotSwarmClient SDK. Returns the generated child session ID. */
        spawnChildSession(parentSessionId: string, config: any, task: string, nestingLevel?: number, isSystem?: boolean, title?: string, agentId?: string, splash?: string, titleIsExplicit?: boolean, requiredTool?: string, workspaceChosen?: boolean, lockTitle?: boolean) {
            return routeHandoffActivity(ctx.scheduleActivity(routedActivityName("spawnChildSession", routingContract), {
                parentSessionId, config, task, nestingLevel, isSystem, title, agentId, splash, titleIsExplicit,
                ...(requiredTool ? { requiredTool } : {}),
                // Session workspaces (1.0.80): set only when the parent chose a record.
                ...(workspaceChosen ? { workspaceChosen: true } : {}),
                ...(lockTitle !== undefined ? { lockTitle } : {}),
            }), routingContract);
        },
    /**
     * Resolve a loaded agent config by name. Returns null if not found.
     *
     * `callerSessionId` comes from the orchestration INSTANCE, never from the
     * model: it is what lets the activity refuse to hand a private package's
     * agent to somebody else's session. Threading it here rather than through
     * the orchestration generator keeps the yield sequence byte-identical, so
     * this is not an orchestration version change.
     */
    resolveAgentConfig(agentName: string, callerSessionId?: string, binding?: { packageId?: string; source?: "deployment" }) {
        return routeHandoffActivity(ctx.scheduleActivity(routedActivityName("resolveAgentConfig", routingContract), {
            agentName,
            callerSessionId: callerSessionId ?? ctx.instanceId,
            ...(binding ? { binding } : {}),
        }), routingContract);
    },
        resolveAgentForRequiredTool(requiredTool: string, callerSessionId?: string) {
            return routeHandoffActivity(ctx.scheduleActivity(routedActivityName("resolveAgentForRequiredTool", routingContract), {
                requiredTool,
                callerSessionId: callerSessionId ?? ctx.instanceId,
            }), routingContract);
        },
        /** Send a message to a session via the PilotSwarmClient SDK. */
        sendToSession(sessionId: string, message: string) {
            return ctx.scheduleActivity("sendToSession", { sessionId, message });
        },
        /** Send a raw command (JSON) directly to a session's event queue. */
        sendCommandToSession(sessionId: string, command: any) {
            return ctx.scheduleActivity("sendCommandToSession", { sessionId, command });
        },
        /** Get the status of a session via the PilotSwarmClient SDK. */
        getSessionStatus(sessionId: string) {
            if (options?.childResultProvenance) {
                return routeHandoffActivity(ctx.scheduleActivity(HANDOFF_ACTIVITY_NAMES.getSessionStatus, { sessionId }), routingContract);
            }
            return ctx.scheduleActivity("getSessionStatus", { sessionId });
        },
        /** Get orchestration runtime stats for a session. */
        getOrchestrationStats(sessionId: string) {
            return ctx.scheduleActivity("getOrchestrationStats", { sessionId });
        },
        /** List all sessions via the PilotSwarmClient SDK. */
        listSessions(filters?: { includeSystem?: boolean; ownerQuery?: string; ownerKind?: string; includeTimestamps?: boolean }) {
            return ctx.scheduleActivity("listSessions", filters ?? {});
        },
        /** List direct child sessions of a session. */
        listChildSessions(parentSessionId: string) {
            if (options?.childResultProvenance) {
                return routeHandoffActivity(ctx.scheduleActivity(HANDOFF_ACTIVITY_NAMES.listChildSessions, { parentSessionId }), routingContract);
            }
            return ctx.scheduleActivity("listChildSessions", { parentSessionId });
        },
        /** @deprecated Send a child_updates event to a parent orchestration. Use sendToSession instead. */
        notifyParent(parentOrchId: string, childOrchId: string, childSessionId: string, update: any) {
            return ctx.scheduleActivity("notifyParent", { parentOrchId, childOrchId, childSessionId, update });
        },
        /** Get all descendant session IDs of a session (children, grandchildren, etc.). */
        getDescendantSessionIds(sessionId: string) {
            return ctx.scheduleActivity("getDescendantSessionIds", { sessionId });
        },
        /** Cancel a session's orchestration (terminates immediately). */
        cancelSession(sessionId: string, reason?: string) {
            return ctx.scheduleActivity("cancelSession", { sessionId, reason });
        },
        /** Cancel a session's orchestration and delete it from CMS. */
        deleteSession(sessionId: string, reason?: string, opts?: { skipOrchestrationCancel?: boolean }) {
            const payload: { sessionId: string; reason?: string; skipOrchestrationCancel?: true } = {
                sessionId,
                reason,
            };
            // 1.0.88 self-delete: soft-delete CMS and descendants without
            // cancelling this session's own orchestration so cancelSession can
            // commit its "Session deleted" command response and return "deleted".
            // Absent otherwise, so frozen versions replay unchanged.
            if (opts?.skipOrchestrationCancel === true) payload.skipOrchestrationCancel = true;
            return ctx.scheduleActivity("deleteSession", payload);
        },
        /** Update a session's CMS state (e.g. "rejected" for policy violations). */
        updateCmsState(sessionId: string, state: string, lastError?: string | null, waitReason?: string | null, opts?: { closeControls?: boolean; endedTurn?: { name: string; number: string } }) {
            const payload: { sessionId: string; state: string; lastError?: string | null; waitReason?: string | null; closeControls?: true; endedTurn?: { name: string; number: string } } = {
                sessionId,
                state,
            };
            if (lastError !== undefined) payload.lastError = lastError;
            if (waitReason !== undefined) payload.waitReason = waitReason;
            // 1.0.81 give-up paths: close the session's open controls and
            // unclosed carried steers. Absent otherwise, so older payloads
            // replay unchanged.
            if (opts?.closeControls === true) payload.closeControls = true;
            if (opts?.endedTurn) payload.endedTurn = opts.endedTurn;
            return ctx.scheduleActivity("updateCmsState", payload);
        },
        /**
         * 1.0.83 (PR 270): report a Workflow agent session's turn that failed for good, so the visits it worked on that are
         * still pending fail execution_failed and their Workflow is woken (workflow/agent-turn-failure.ts). Routed with
         * the workflow-request tag, which every worker that runs 1.0.83 declares.
         */
        reportWorkflowAgentTurnFailure(input: { sessionId: string; clientMessageIds: string[]; cause: string }) {
            return routeWorkflowRequestActivity(ctx.scheduleActivity(WORKFLOW_AGENT_TURN_FAILURE_ACTIVITY, input));
        },
        /** Persist this session's model metadata in CMS. */
        updateSessionModel(sessionId: string, model: string, reasoningEffort?: string | null, contextTier?: string | null, source?: string | null) {
            return ctx.scheduleActivity("updateSessionModel", { sessionId, model, reasoningEffort, contextTier, source });
        },
        /** Get the worker's authoritative session policy + allowed agent names. */
        getWorkerSessionPolicy() {
            return ctx.scheduleActivity("getWorkerSessionPolicy", {});
        },
        /** Load curated skills and open asks from the knowledge pipeline. */
        loadKnowledgeIndex(cap?: number) {
            return ctx.scheduleActivity("loadKnowledgeIndex", { cap });
        },
        /** Record CMS lifecycle events from the orchestration (waits, spawns, cron, commands). */
        recordSessionEvent(sessionId: string, events: { eventType: string; data: unknown }[]) {
            return ctx.scheduleActivity("recordSessionEvent", { sessionId, events });
        },
        /**
         * 1.0.91: recheck one queued session message for this session now (arrival or release); a fresh call each time.
         * TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Arrive, Take, Dispatch
         */
        recheckSessionMessage(input: { recipientSessionId: string; stage: "arrival" | "release"; clientMessageIds: string[];
            sender: unknown; prompt: string | null; provenOlder: boolean }) {
            return ctx.scheduleActivity("recheckSessionMessage", input);
        },
        /**
         * 1.0.91 (round 6): decide every protected input of one dispatch together, at one release boundary, each with
         * its own allow or deny. TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Dispatch, ReleaseStash
         */
        releaseSessionMessages(input: { recipientSessionId: string; items: Array<{ clientMessageIds: string[]; sender: unknown;
            prompt: string | null; provenOlder: boolean; olderCarry?: boolean }> }) {
            return ctx.scheduleActivity("releaseSessionMessages", input);
        },
        /** Compute the next wall-clock cron fire in an activity so tzdata-dependent results are recorded in history. */
        computeCronAtNextFire(schedule: CronAtSchedule, afterUtcMs: number, lastOccurrenceKey?: string) {
            return ctx.scheduleActivity("computeCronAtNextFire", { schedule, afterUtcMs, lastOccurrenceKey });
        },
        // ── Session regeneration (1.0.67) ──────────────────────
        /** ARCHIVE stage: transcript slice → attempt-scoped artifact. Idempotent per attempt. */
        runRegenArchive(sessionId: string, epoch: number, attemptId: string) {
            return ctx.scheduleActivity("runRegenArchive", { sessionId, epoch, attemptId });
        },
        /** DISTILL (deterministic): closure package in-activity → ResumePackage artifact + bootstrap. */
        runRegenDistill(sessionId: string, epoch: number, attemptId: string, opts?: { handoff?: string; instructions?: string; sessionModel?: string; distillerModel?: string; archiveArtifactId?: string; requestedMode?: RegenRequestedMode }) {
            return ctx.scheduleActivity("runRegenDistill", { sessionId, epoch, attemptId, ...(opts ?? {}) });
        },
        /** Post-flip boundary: epoch_committed event + transcript_epoch + regen_count, one CMS transaction. */
        commitEpochBoundary(sessionId: string, commit: Record<string, unknown>) {
            return ctx.scheduleActivity("commitEpochBoundary", { sessionId, commit });
        },
        /** Proven rebirth: session.regenerated event + last_regen_stats. */
        recordRegenerated(sessionId: string, payload: Record<string, unknown>) {
            return ctx.scheduleActivity("recordRegenerated", { sessionId, payload });
        },
        // ── Service-session distiller (1.0.68) ─────────────────
        /** Spawn the regen-distiller service session under the tree root (idempotent per attempt). */
        runRegenSpawnDistiller(sessionId: string, epoch: number, attemptId: string, opts?: { archiveArtifactId?: string; archiveChunkIds?: string[]; handoff?: string; instructions?: string; distillerModel?: string; distillerReasoningEffort?: string; distillerContextTier?: string; requestedMode?: RegenRequestedMode }) {
            return ctx.scheduleActivity("runRegenSpawnDistiller", { sessionId, epoch, attemptId, ...(opts ?? {}) });
        },
        /** Poll the distiller service session: running | completed (with response) | failed. */
        runRegenCheckDistiller(distillerSessionId: string) {
            return ctx.scheduleActivity("runRegenCheckDistiller", { distillerSessionId });
        },
        /** Parse/validate the distiller's final message into the package (+dumps); deterministic fallback on junk. */
        runRegenCollectDistiller(sessionId: string, epoch: number, attemptId: string, distillerSessionId: string, opts?: { archiveArtifactId?: string; archiveChunkIds?: string[]; handoff?: string; instructions?: string; distillerModel?: string; distillerReasoningEffort?: string; distillerContextTier?: string }) {
            return ctx.scheduleActivity("runRegenCollectDistiller", { sessionId, epoch, attemptId, distillerSessionId, ...(opts ?? {}) });
        },
        /** Best-effort cancel of a timed-out/failed distiller service session. */
        runRegenCancelDistiller(distillerSessionId: string) {
            return ctx.scheduleActivity("runRegenCancelDistiller", { distillerSessionId });
        },
    };
}

// ─── Activity Registration ───────────────────────────────────────
// Thin dispatchers — each is a one-liner that calls the corresponding
// SessionManager or ManagedSession method.

/**
 * The sandbox kind a catalog session row decides: "null" (Worker),
 * "dedicated" or "shared". Undefined when it decides none: no row (a failed
 * or empty read) or a binding that is not readable. A catalog without
 * ToolsSandbox tables leaves the field out: its sessions are Worker sessions.
 */
function decidedSandboxKind(row: any): "null" | "dedicated" | "shared" | undefined {
    if (!row || typeof row !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(row, "toolsSandboxKind")) return "null";
    const kind = row.toolsSandboxKind;
    return kind === "null" || kind === "dedicated" || kind === "shared" ? kind : undefined;
}

/**
 * True when a session's folders may be opened with the sandbox tag a catalog
 * row gives (none for a Worker row). A row that decides no kind is replaced
 * by the stored binding, read strictly: only a Worker binding lets the folder
 * work go on untagged; a sandboxed one needs its row (owner and tag), and a
 * read that fails decides nothing. A deployment with no binding store at all
 * has Worker sessions only.
 */
async function sandboxKindDecidedForFolders(
    sessionId: string,
    row: any,
    catalog: any,
    sessionManager: { getToolsSandboxRuntime?: () => { authority?: { requireSessionSandboxBinding?: (id: string) => Promise<{ kind?: string } | null> } } | null },
): Promise<boolean> {
    if (decidedSandboxKind(row) !== undefined) return true;
    const store = typeof catalog?.requireSessionSandboxBinding === "function"
        ? catalog
        : sessionManager.getToolsSandboxRuntime?.()?.authority;
    if (typeof store?.requireSessionSandboxBinding !== "function") return true;
    try {
        const binding = await store.requireSessionSandboxBinding(sessionId);
        return binding?.kind === "null";
    } catch {
        return false;
    }
}

const UNDECIDED_SANDBOX_KIND_MESSAGE = "this session's sandbox kind could not be read, so its folders were not opened; retry";

export function registerActivities(
    runtime: any,
    sessionManager: SessionManager,
    sessionStore: SessionStateStore | null,
    githubToken?: string,
    catalog?: SessionCatalog | null,
    provider?: any,
    storeUrl?: string,
    cmsSchema?: string,
    clientConfig?: {
        storageConfig?: StorageConfig;
        duroxideSchema?: string;
        factsSchema?: string;
        // Full facts/CMS target so activity-layer clients resolve the SAME store
        // as the worker (07 P3 — otherwise parent-triggered deleteSession /
        // cleanup / reads hit the wrong DB when facts live on HorizonDB).
        cmsFactsDatabaseUrl?: string;
        enhancedFactsDatabaseUrl?: string;
        factsProvider?: "pg" | "horizon";
        enhancedFactsSchema?: string;
        useManagedIdentity?: boolean;
        aadDbUser?: string;
        /** The worker's explicit model-providers file, so the clients that create child sessions resolve the same providers. */
        modelProvidersPath?: string;
        /** Host-registered ToolsSandbox providers so worker-internal clients resolve Dedicated defaults/profiles. */
        toolsSandboxProviders?: readonly import("./tools-sandbox.js").ToolsSandboxProvider[];
        /** @internal Test-only bound (ms) for turn-start describeForSandbox() calls (production default: 30_000 ms). */
        toolsSandboxDescribeTimeoutMs?: number;
    },
    /** Loaded system agents — used by resolveAgentConfig activity. */
    systemAgents?: AgentConfig[],
    /** Worker-level session policy — used by getWorkerSessionPolicy activity. */
    workerSessionPolicy?: import("./types.js").SessionPolicy | null,
    /** Names of loaded non-system agents — used by getWorkerSessionPolicy activity. */
    workerAllowedAgentNames?: string[],
    /** Loaded user-creatable agents — used by resolveAgentConfig activity. */
    userAgents?: Array<{ name: string; description?: string; prompt: string; tools?: string[] | null; namespace?: string; id?: string; title?: string; initialPrompt?: string; splash?: string; splashMobile?: string; parent?: string; crawler?: boolean; harvester?: boolean; promptLayerKind?: "app-agent" | "app-system-agent" | "pilotswarm-system-agent" }>,
    /** Fact store instance for the loadKnowledgeIndex activity. */
    factStore?: import("./facts-store.js").FactStore | null,
    /** Worker node identifier — written on every CMS event for worker tracking. */
    workerNodeId?: string,
    /** Artifact store — resolves image attachment refs to bytes inside runTurn. */
    artifactStore?: ArtifactStore | null,
    /**
     * Test-only tuning: `intakeAdmissionRetryDelaysMs` replaces the in-place waits of the intake admission's transient
     * retries (intake-admission.ts). Orchestration 1.0.83's turn activities (runTurnV5 / runTurnEpochV5) are always
     * registered, and their turns are workflow request turns (owner decision 2026-11-08T15:30Z).
     */
    testOptions?: { intakeAdmissionRetryDelaysMs?: readonly number[] },
) {
    // Shared config for every activity-layer internal PilotSwarmClient /
    // PilotSwarmManagementClient. Carries the FULL facts/CMS target (07 P3) so
    // these clients resolve the SAME store as the worker — otherwise
    // parent-triggered deleteSession / cleanup / reads would hit the wrong DB
    // when facts live on an enhanced (HorizonDB) store.
    const safeWorkspaceProvider = () =>
        typeof sessionManager?.getWorkspaceProvider === "function" ? sessionManager.getWorkspaceProvider() : null;
    const internalClientConfig = (opts?: { includeWorkspaceProvider?: boolean }) => {
        const wp = opts?.includeWorkspaceProvider ? safeWorkspaceProvider() : null;
        return {
            store: storeUrl!,
            ...(clientConfig?.storageConfig != null && { storageConfig: clientConfig.storageConfig }),
            cmsSchema,
            ...(clientConfig?.duroxideSchema != null && { duroxideSchema: clientConfig.duroxideSchema }),
            ...(clientConfig?.factsSchema != null && { factsSchema: clientConfig.factsSchema }),
            ...(clientConfig?.cmsFactsDatabaseUrl != null && { cmsFactsDatabaseUrl: clientConfig.cmsFactsDatabaseUrl }),
            ...(clientConfig?.enhancedFactsDatabaseUrl != null && { enhancedFactsDatabaseUrl: clientConfig.enhancedFactsDatabaseUrl }),
            ...(clientConfig?.factsProvider != null && { factsProvider: clientConfig.factsProvider }),
            ...(clientConfig?.enhancedFactsSchema != null && { enhancedFactsSchema: clientConfig.enhancedFactsSchema }),
            ...(clientConfig?.useManagedIdentity != null && { useManagedIdentity: clientConfig.useManagedIdentity }),
            ...(clientConfig?.aadDbUser != null && { aadDbUser: clientConfig.aadDbUser }),
            ...(clientConfig?.modelProvidersPath != null && { modelProvidersPath: clientConfig.modelProvidersPath }),
            ...(clientConfig?.toolsSandboxProviders?.length ? { toolsSandboxProviders: clientConfig.toolsSandboxProviders } : {}),
            ...(wp ? { workspaceProvider: wp } : {}),
        };
    };
    // Batch 7 (n-5): those clients borrow this worker's own duroxide provider, session catalog and fact store
    // (PilotSwarmClient._startOnShared) instead of opening three pools of their own per call or per turn, which is how one
    // status turn opened 13 or more extra connections at once (2026-11-04). Their queries share the worker's bounded
    // pools; stopping them leaves those open. A worker without all three (tests, SQLite) starts them as before.
    const sharedClientStorage = provider && catalog && factStore ? { provider, catalog, factStore } : null;
    // Workflow Simplified stage 2.3 (session-packages.ts): packages' Workflow Definitions, read from the agent registry and the
    // package bytes; one source per worker, so a package version's YAML is read from its bytes once.
    const packageWorkflowSource = catalog && artifactStore ? createPackageWorkflowSource({ catalog, artifactStore }) : null;
    const startInternalClient = async (client: PilotSwarmClient): Promise<void> => {
        if (sharedClientStorage) await client._startOnShared(sharedClientStorage);
        else await client.start();
    };

    /**
     * Session workspaces: the attach and path check behind a change, on this
     * worker, with the same code as the turn preamble: the working folder
     * (unless skipped) and the named extra folders (by default all). At set
     * time any failure refuses the change, whether or not the extra folder
     * is required; only later turns treat an optional folder softly.
     *
     * What the check attached, refused or not, goes to the manager
     * (settleCheckAttaches): held while the session is on this worker, and
     * released later with the turn's own folders; released at once otherwise.
     */
    /**
     * Tag a managed session's control-side workspace attach with its durable
     * sandbox kind and normalized owner (using the joined SessionRow column — zero
     * extra DB queries on Worker sessions). For Shared sandboxes, also carry the
     * sandbox's durable workspaceRef so named checkouts authorize cleanly.
     */
    const managedAttachContext = async (
        sessionId: string,
        row: import("./cms.js").SessionRow | null | undefined,
    ): Promise<Partial<Pick<import("./types.js").WorkspaceAttachRequest, "toolsSandboxKind" | "owner" | "workspaceRef">>> => {
        const kind = row?.toolsSandboxKind;
        if (kind !== "dedicated" && kind !== "shared") return {};
        const owner = normalizeWorkspaceSandboxOwner(row?.owner);
        let workspaceRef: string | undefined;
        if (kind === "shared" && catalog && typeof (catalog as any).getSessionSandboxBinding === "function") {
            const binding = await (catalog as any).getSessionSandboxBinding(sessionId).catch(() => null);
            if (binding?.sandboxId && typeof (catalog as any).getToolsSandbox === "function") {
                const sb = await (catalog as any).getToolsSandbox(binding.sandboxId).catch(() => null);
                if (typeof sb?.workspaceRef === "string" && sb.workspaceRef) workspaceRef = sb.workspaceRef;
            }
        }
        return {
            toolsSandboxKind: kind,
            ...(owner ? { owner } : {}),
            ...(workspaceRef ? { workspaceRef } : {}),
        };
    };

    const checkWorkspaceHere = async (
        req: import("./types.js").WorkspaceAttachRequest,
        opts: { extras?: string[]; skipWorkingFolder?: boolean } = {},
    ): Promise<
        | { ok: true; path: string | null; extras: Array<{ name: string; path: string; readOnly?: boolean }> }
        | { ok: false; code: string; message: string }
    > => {
        const provider = sessionManager.getWorkspaceProvider();
        const refused = req.toolsSandboxKind === "dedicated" ? refuseUnusableSandboxFolders({ provider, owner: req.owner ?? null }) : null;
        if (refused) return { ok: false, code: refused.code, message: refused.message };
        const sent: import("./types.js").WorkspaceAttachRequest[] = [];
        const onAttach = (request: import("./types.js").WorkspaceAttachRequest) => { sent.push(request); };
        const finish = async <T extends { ok: boolean }>(result: T): Promise<T> => {
            await sessionManager.settleCheckAttaches(req.sessionId, sent.map(heldFolderOf), { workerNodeId: req.workerNodeId }).catch(() => undefined);
            return result;
        };
        // A check runs no turn: the provider leaves one-time work, such as a
        // notice, to the attach of the turn that follows.
        const checkReq: import("./types.js").WorkspaceAttachRequest = { ...req, purpose: "check" };
        let path: string | null = null;
        if (!opts.skipWorkingFolder) {
            const prepared = await prepareWorkspace(provider, checkReq, { onAttach });
            if (!prepared.ok) return finish({ ok: false as const, code: prepared.code, message: prepared.message });
            path = prepared.path;
        }
        const extras = req.workspace.extra && Object.keys(req.workspace.extra).length > 0
            ? await prepareWorkspaceExtras(provider, checkReq, { onAttach, ...(opts.extras ? { names: opts.extras } : {}) })
            : [];
        const bad = extras.find((extra) => !extra.ok);
        if (bad && !bad.ok) return finish({ ok: false as const, code: bad.code, message: `extra folder "${bad.name}": ${bad.message}` });
        return finish({
            ok: true as const,
            path,
            extras: extras.flatMap((extra) => (extra.ok
                ? [{ name: extra.name, path: extra.attach.path, ...(extra.attach.readOnly ? { readOnly: true } : {}) }]
                : [])),
        });
    };

    /**
     * Session workspaces (section 4.6): compare what a handle adopted from
     * the checkout with the last session.workspace_adopted event. When it is
     * new or changed, record a new event and return the note for this turn.
     */
    const noteWorkspaceAdoption = async (
        session: any,
        sessionId: string,
        revision: number,
        trace: (message: string) => void,
        isManaged = false,
    ): Promise<string | undefined> => {
        const list = (value: unknown) => (Array.isArray(value) ? value : []);
        const report: import("./types.js").WorkspaceAdoptionReport = session.getWorkspaceState().adoption ?? { agents: [], skills: [], skipped: [] };
        let previous: import("./types.js").WorkspaceAdoptionReport | null | undefined = session.getRecordedAdoption();
        if (previous === undefined) {
            previous = null;
            if (catalog) {
                const [latest] = await catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.workspace_adopted"]).catch(() => []);
                const data: any = latest?.data;
                if (data) previous = {
                    ...(isManaged && typeof data.repo === "string" ? { repo: data.repo } : {}),
                    agents: list(data.agents),
                    skills: list(data.skills),
                    skipped: list(data.skipped),
                    ...(isManaged && data.personal ? { personal: data.personal } : {}),
                    ...(isManaged && data.loaded ? { loaded: data.loaded } : {}),
                    ...(isManaged && data.sandbox ? { sandbox: data.sandbox } : {}),
                };
            }
        }
        const empty = report.agents.length === 0 && report.skills.length === 0 && report.skipped.length === 0 && !report.sandbox;
        if ((previous === null && empty) || (previous && sameAdoption(previous, report))) {
            session.setRecordedAdoption(previous);
            return undefined;
        }
        if (catalog) {
            await cmsRetryBestEffort(
                `runTurn.recordEvent workspace-adopted session=${sessionId}`,
                () => catalog!.recordEvents(sessionId, [{
                    eventType: "session.workspace_adopted",
                    data: { revision, ...report },
                }], workerNodeId),
                trace,
            );
        }
        session.setRecordedAdoption(report);
        return adoptionNote(previous, report);
    };

    /**
     * Section 4.11: compare the default folders this turn used with the last
     * session.workspace_defaults event, and record a new one when they
     * changed. The portal shows them: they are never in the record. The
     * event also names the defaults the turn left out, and why.
     */
    const noteWorkspaceDefaults = async (
        session: any,
        sessionId: string,
        revision: number,
        current: import("./types.js").WorkspaceDefaultsRecord | null,
        captured: import("./types.js").WorkspaceDefaultsRecord | null,
        trace: (message: string) => void,
    ): Promise<void> => {
        let previous: import("./types.js").WorkspaceDefaultsRecord | null | undefined = session.getRecordedDefaults();
        let hadPrevious = previous !== undefined;
        let previousCaptured: import("./types.js").WorkspaceDefaultsRecord | null = null;
        if (catalog) {
            const [latest] = await catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.workspace_defaults"]).catch(() => []);
            if (latest) hadPrevious = true;
            if (previous === undefined) previous = readDefaultsRecord(latest?.data);
            previousCaptured = Object.hasOwn(latest?.data ?? {}, "capturedDefaults")
                ? readDefaultsRecord((latest?.data as any)?.capturedDefaults)
                : readDefaultsRecord(latest?.data);
        }
        if (hadPrevious && sameDefaultsRecord(previous ?? null, current) && sameDefaultsRecord(previousCaptured, captured)) {
            session.setRecordedDefaults(current);
            return;
        }
        if (catalog) {
            const persisted = await cmsRetryBestEffort(
                `runTurn.recordEvent workspace-defaults session=${sessionId}`,
                async () => {
                    await catalog!.recordEvents(sessionId, [{
                        eventType: "session.workspace_defaults",
                        data: {
                            revision,
                            workingFolder: current?.workingFolder ?? null,
                            extra: current?.extra ?? [],
                            ...(current?.skipped?.length ? { skipped: current.skipped } : {}),
                            capturedDefaults: captured,
                        },
                    }], workerNodeId);
                    return true;
                },
                trace,
            );
            if (persisted === true) session.setRecordedDefaults(current);
            return;
        }
        session.setRecordedDefaults(current);
    };

    /**
     * The folders of the session's record this turn opened (the working
     * folder and the record's extra folders; not the default folders):
     * compare with the last session.workspace_opened event, and record a new
     * one when they changed. The portal serves a record's folder only once a
     * worker opened it, and a folder the session was created with has its
     * path nowhere else.
     */
    const noteWorkspaceOpened = async (
        session: any,
        sessionId: string,
        revision: number,
        opened: { path: string; extraPaths: Record<string, string> },
        trace: (message: string) => void,
    ): Promise<void> => {
        const key = workspaceOpenedKey(revision, opened.path, opened.extraPaths);
        let previous: string | null | undefined = session.getRecordedOpened();
        if (previous === undefined) {
            previous = null;
            if (catalog) {
                const [latest] = await catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.workspace_opened"]).catch(() => []);
                const data: any = latest?.data;
                if (data) previous = workspaceOpenedKey(data.revision, data.path, data.extraPaths);
            }
        }
        if (previous === key) {
            session.setRecordedOpened(key);
            return;
        }
        if (catalog) {
            await cmsRetryBestEffort(
                `runTurn.recordEvent workspace-opened session=${sessionId}`,
                () => catalog!.recordEvents(sessionId, [{
                    eventType: "session.workspace_opened",
                    data: { revision, path: opened.path, ...(Object.keys(opened.extraPaths).length > 0 ? { extraPaths: opened.extraPaths } : {}) },
                }], workerNodeId),
                trace,
            );
        }
        session.setRecordedOpened(key);
    };

    // ── runTurn ──────────────────────────────────────────────
    const runTurnImpl = async (
        turnControlPath: boolean,
        activityCtx: any,
        input: {
            sessionId: string;
            prompt: string;
            config: SerializableSessionConfig;
            bootstrap?: boolean;
            turnIndex?: number;
            parentSessionId?: string;
            nestingLevel?: number;
            requiredTool?: string;
            cycleOrigin?: "cron" | "cron_at";
            retryCount?: number;
            /** 1.0.90+: the lasting name of the turn, the same for all its attempts. */
            turnName?: string;
            earlierTurnNames?: string[];
            /**
             * Issue 513 (orchestration 1.0.88+): the record of this opening prompt exists. A record step of an earlier
             * attempt confirmed it (TurnResult.promptRecorded), so this attempt records no opening prompt. Absent
             * otherwise.
             */
            promptRecorded?: boolean;
            /** Session lifecycle protocol (orchestration 1.0.57+). Absent → legacy behavior. */
            snapshot?: { expectedVersion?: number; turnKey: string };
            /** Image attachment refs (1.0.65+) — bytes are fetched from the artifact store below. */
            attachments?: PromptAttachmentRef[];
            /** Session regeneration (1.0.67+): epoch this turn belongs to. Absent → 0. */
            transcriptEpoch?: number;
            /** First turn of a fresh epoch (runTurn2): conditional epoch init. */
            epochStart?: boolean;
            /** Session workspaces (1.0.80+): the workspace revision, for the provider's lease. */
            workspaceRevision?: number;
            /** 1.0.80: the pending changed-cwd note, appended to the prompt the model gets. */
            workspaceNotice?: string;
            /** 1.0.80: image refs held with the stashed prompts; sent to the model, not re-recorded. */
            stashedAttachments?: PromptAttachmentRef[];
            /** 1.0.81 (runTurnV4): steers carried from an earlier turn. Used from phase A4 on. */
            carriedSteers?: import("./types.js").LateSteer[];
        },
        turnUsage: RuntimeMetricUsage,
        /** 1.0.83 (runTurnV5): the invocation this attempt carries, already checked; null on every other name. */
        turnIntake: IntakeTurnField | null = null,
        /**
         * A 1.0.83 turn (the latest version's runTurnV5 names): a workflow request turn, whose host runs the Workflow
         * controller's request, agent and parallel states, and whose session can answer a workflow's request (respond_session_request).
         * A frozen version's turn (runTurn, runTurnV4) is not.
         */
        workflowRequestTurn = false,
        toolCompositionTurn = false,
        signalsTurn = false,
    ): Promise<TurnResult> => {
        // Attachment count is traced unconditionally: a 2026-07-21 incident
        // showed turns whose ActivityScheduled input carried refs executing
        // WITHOUT them (suspected work-item redelivery after eviction/lock
        // churn). This line makes the executed input's truth visible.
        activityCtx.traceInfo(`[runTurn] session=${input.sessionId} attachments=${Array.isArray(input.attachments) ? input.attachments.length : "absent"}`);
        const traceWarn = (message: string) => typeof activityCtx.traceWarn === "function"
            ? activityCtx.traceWarn(message)
            : activityCtx.traceInfo(message);
        // A shutdown of this worker that begins after this point cuts the attempt (see runTurnWithPrompt).
        const shutdownsAtStart = sessionManager.shutdownCount?.() ?? 0;
        // A cancellation of this attempt once its runtime generation drains (before or after it started) is a cut: the runtime
        // gave up on it, and an aborted run can return as completed. A cut attempt writes back and commits nothing and its
        // session is not released here, so the next worker runs the turn again (a workspace session gets the partial-changes
        // note). A lease loss during a drain cannot be told apart and is treated as a cut too. Read the native cancellation,
        // not the poll's latched sample, at every check.
        const turnGeneration = sessionManager.currentGeneration?.() ?? 0;
        const drainCut = (): boolean => {
            if (!sessionManager.isDraining?.(turnGeneration)) return false;
            try { return activityCtx.isCancelled?.() === true; } catch { return false; }
        };
        const throwIfDrainCut = (where: string): void => {
            if (!drainCut()) return;
            sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
            traceWarn(`[runTurn] session=${input.sessionId}: the drain cancelled this attempt (${where}); its result is not saved`);
            throw new Error(TURN_CUT_BY_SHUTDOWN_MESSAGE);
        };

        const modelSummary = await sessionManager.getModelSummary(input.sessionId);
        const turnTelemetry = Object.assign(turnUsage, {
            toolCalls: 0,
            toolErrors: 0,
            toolNames: new Set<string>(),
            modelSummary,
            // The model that actually served this turn, observed from the SDK's
            // own events. `input.config.model` is only set when the session
            // pinned a model explicitly; a session running on the deployment
            // default leaves it undefined, which is why turn_completed used to
            // report model: null and the portal rendered "Mod: unknown".
            observedModel: null as string | null,
        });
        const turnStartedAt = new Date();
        const turnSpan = otelTrace.getTracer("pilotswarm-turns").startSpan("session.turn", {
            attributes: {
                "pilotswarm.session_id": input.sessionId,
                "pilotswarm.turn_index": input.turnIndex ?? 0,
                "pilotswarm.bootstrap": Boolean(input.bootstrap),
                "pilotswarm.retry_count": input.retryCount ?? 0,
                "pilotswarm.nesting_level": input.nestingLevel ?? 0,
                "pilotswarm.has_parent_session": Boolean(input.parentSessionId),
                ...(input.parentSessionId ? { "pilotswarm.parent_session_id": input.parentSessionId } : {}),
                ...(input.requiredTool ? { "pilotswarm.required_tool": input.requiredTool } : {}),
                ...(input.cycleOrigin ? { "pilotswarm.cycle_origin": input.cycleOrigin } : {}),
                ...(input.config.model ? { "pilotswarm.model": input.config.model } : {}),
                ...(input.config.reasoningEffort ? { "pilotswarm.reasoning_effort": input.config.reasoningEffort } : {}),
                ...(workerNodeId ? { "pilotswarm.worker_node_id": workerNodeId } : {}),
            },
        });

        const hostname = os.hostname();
        const MAX_SUB_AGENTS = WORKFLOW_CHILD_BUDGET_MAX;
        const MAX_NESTING_LEVEL = SESSION_MAX_NESTING_LEVEL;
        let fallbackAgentIdentity: string | undefined;
        let catalogSessionRow: any = null;
        // Self-heal older persisted system sessions created before agentIdentity
        // was forwarded through worker bootstrap/orchestration input.
        if (catalog) {
            // A read that fails is not a missing row: the session's parent, tree root and owner are unknown, so the turn is
            // refused before any workspace, session, credential or event (retried by the orchestration only when transient).
            let readFailure: unknown = null;
            catalogSessionRow = await cmsRetryBestEffort(
                `runTurn.getSession authoritative-config session=${input.sessionId}`,
                async () => {
                    try {
                        const row = await catalog!.getSession(input.sessionId);
                        readFailure = null;
                        return row;
                    } catch (error) {
                        readFailure = error;
                        throw error;
                    }
                },
                (msg) => activityCtx.traceInfo(msg),
            );
            let refusal: IdentitySessionError | null = readFailure ? identityLineageLookupRefusal(input.sessionId, readFailure) : null;
            // A session with a parent id is never a root, a system session included: its parent must be readable, in time,
            // and there.
            const parentId = typeof catalogSessionRow?.parentSessionId === "string" && catalogSessionRow.parentSessionId
                ? catalogSessionRow.parentSessionId : null;
            if (!refusal && parentId) {
                let parentFailure: unknown = null;
                const parentRow = await cmsRetryBestEffort(
                    `runTurn.getSession parent=${parentId} session=${input.sessionId}`,
                    async () => {
                        try {
                            const row = await parentReadWithin(catalog!.getSession(parentId));
                            parentFailure = null;
                            return row;
                        } catch (error) {
                            parentFailure = error;
                            throw error;
                        }
                    },
                    (msg) => activityCtx.traceInfo(msg),
                );
                if (parentFailure) refusal = identityParentUnavailable(input.sessionId, parentId, isTransientCmsError(parentFailure));
                else if (!parentRow) refusal = identityParentMissing(input.sessionId, parentId);
            }
            if (refusal) {
                activityCtx.traceInfo(`[runTurn] ${refusal.retryable ? "retryable" : "deterministic"} lineage lookup failure: ${refusal.message}`);
                if (refusal.retryable) throw refusal;
                return { type: "error", message: refusal.message, retryable: false } as TurnResult;
            }
            if (!input.config.agentIdentity) {
                fallbackAgentIdentity = catalogSessionRow?.agentId ?? undefined;
            }
        }

        const runConfig = buildRunTurnConfig(input.config, hostname, fallbackAgentIdentity);
        // Session workspaces: an orchestration older than 1.0.80 drops the
        // result of set_session_workspace, so its turns get no workspace
        // tools (review F3).
        if (!orchestrationSupportsWorkspaces(activityCtx?.orchestrationVersion)) {
            (runConfig as ManagedSessionConfig).workspaceToolsBlocked = true;
        }
        // Workflow: the session's permission handler can refuse MCP
        // tools while it runs under a real-agent test.
        if (workflowRequestTurn) (runConfig as ManagedSessionConfig).workflowMilestoneTurn = true;
        if (toolCompositionTurn) (runConfig as ManagedSessionConfig).toolCompositionTurn = true;
        if (signalsTurn) (runConfig as ManagedSessionConfig).signalsTurn = true;
        // Session workspaces: a cleared workspace still sends its revision;
        // the worker then passes an explicit folder and keeps hooks off.
        if (!runConfig.workspace && (input.workspaceRevision ?? 0) > 0) {
            (runConfig as ManagedSessionConfig).workspaceCleared = true;
        }
        if (catalogSessionRow?.model) {
            const staleConfiguredModel = String(input.config.model || "").trim();
            // A provider delete moves only the catalog row, so this difference
            // is expected on every turn of a moved session and is not recorded.
            const movedByProviderDelete = catalogSessionRow.modelResolutionSource === PROVIDER_REMOVED_MODEL_SOURCE;
            if (staleConfiguredModel && staleConfiguredModel !== catalogSessionRow.model && !movedByProviderDelete) {
                await cmsRetryBestEffort(
                    `runTurn.recordEvent model-mismatch session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.model_mismatch",
                        data: {
                            catalogModel: catalogSessionRow.model,
                            configuredModel: staleConfiguredModel,
                            action: "catalog_model_adopted",
                            message: "Runtime session config disagreed with the session catalog model; the catalog is authoritative and its exact model was adopted before provider admission.",
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            runConfig.model = catalogSessionRow.model;
            runConfig.reasoningEffort = catalogSessionRow.reasoningEffort ?? undefined;
            runConfig.contextTier = catalogSessionRow.contextTier ?? undefined;
            // The turn span opened with the orchestration's copy, which still names a
            // deleted provider for a moved session. Label it with what this turn runs
            // on; a span attribute cannot be removed, so "" records a cleared effort.
            turnSpan.setAttributes({
                "pilotswarm.model": runConfig.model,
                ...(runConfig.reasoningEffort || input.config.reasoningEffort
                    ? { "pilotswarm.reasoning_effort": runConfig.reasoningEffort ?? "" }
                    : {}),
            });
        }
        // Self-heal the bound agent the same way the model is self-healed
        // above: the catalog row is authoritative, the orchestration input is
        // not (see resolveBoundAgentBackfill for how API-created sessions
        // lose their entire creation config). Runs every turn, so existing
        // broken sessions heal on their next turn with no migration.
        const backfilledBoundAgent = resolveBoundAgentBackfill(
            runConfig, catalogSessionRow?.agentId, userAgents,
        );
        if (backfilledBoundAgent) {
            runConfig.boundAgentName = backfilledBoundAgent;
            if (!runConfig.promptLayering) runConfig.promptLayering = { kind: "app-agent" };
            activityCtx.traceInfo(`[runTurn] boundAgentName restored from catalog agentId=${backfilledBoundAgent} (orchestration input carried none)`);
            if (catalog && !boundAgentRestoreAnnounced.has(input.sessionId)) {
                if (boundAgentRestoreAnnounced.size >= BOUND_AGENT_RESTORE_ANNOUNCED_SWEEP_AT) boundAgentRestoreAnnounced.clear();
                boundAgentRestoreAnnounced.add(input.sessionId);
                await cmsRetryBestEffort(
                    `runTurn.recordEvent bound-agent-restored session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.bound_agent_restored",
                        data: {
                            agentId: backfilledBoundAgent,
                            message: "Orchestration input carried no boundAgentName; restored from the authoritative session catalog row. The creation config was lost at start (API-server in-memory config miss).",
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                ).catch(() => {});
            }
        }

        // Derive the app-assigned crawler role authoritatively from the bound
        // agent definition EVERY turn.
        // It is a property of the agent, resolved from static worker config, so
        // it survives hydration, is replay-safe, and can never be inherited from
        // a parent or trusted from a stale serialized config.
        runConfig.isCrawler = resolveCrawlerRole(
            runConfig.agentIdentity, runConfig.boundAgentName, userAgents, systemAgents,
        );
        runConfig.isHarvester = runConfig.isCrawler;
        const trace = activityTrace(activityCtx, "runTurn");

        // TLA+: docs/formal/session-consistency/TurnConsistency.tla FailWrite
        const failForMissingState = async (message: string): Promise<TurnResult> => {
            throwIfDrainCut("before recording a lost session");
            // Review TH-7 (#382): a cancelled attempt (a lost lock, a cancel or a delete) records no failure and returns no
            // fatal result; nothing of it is saved, and a lost lock's retry runs the turn again. Each write attempt re-reads.
            if (lockCut()) return { type: "cancelled" } as TurnResult;
            if (catalog) {
                // Best-effort: this fires from already-failed code paths;
                // we don't want a CMS hiccup to escalate into a thrown activity.
                await cmsRetryBestEffort(
                    `runTurn.failForMissingState session=${input.sessionId}`,
                    async () => {
                        if (lockCut()) return;
                        await catalog!.updateSession(input.sessionId, {
                            state: "failed",
                            lastError: message,
                        });
                    },
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            if (lockCut()) return { type: "cancelled" } as TurnResult;
            return { type: "error", message } as TurnResult;
        };

        let inlineSdkClient: PilotSwarmClient | null = null;
        let inlineSdkClientPromise: Promise<PilotSwarmClient> | null = null;
        let cancelPoll: ReturnType<typeof setInterval> | null = null;
        // Review SF-1 (#382): set once this attempt's local dir holds a committed snapshot (its own published commit, or a
        // racing winner it restored). A cancellation read after that leaves nothing unsaved, so it marks nothing.
        let turnSaved = false;
        // Cooperative cancellation (a lost lock, a cancel or a delete). A cancelled attempt is retried under the same turnKey
        // and its result is not saved (runTurnCommit). Until a retry resolves the session here, this worker treats it as cut
        // (SessionManager.markTurnCut): no legacy path publishes its unsaved dir, and while this worker drains, no sweep
        // reclaims it and the shutdown does not release its workspace. On a live worker the eviction sweep reclaims it
        // without publishing it. A terminal cancel or delete is never retried: its mark ends with the session
        // (destroySession) or with that sweep. One latch serves the whole activity, including its fatal exits and the
        // body's catch.
        let cancelled = false;
        let activeSession: any = null;
        /** The name of this turn in the sandbox of its session, from the input, so a Worker that never opened the session knows it too. Undefined for a session on the Worker. When nobody could say which it is, the name goes along: it finds no commands of a session on the Worker. */
        const sandboxTurnIdNow = (): string | undefined => {
            const sandboxed = (activeSession ?? sessionManager.get?.(input.sessionId))?.hasToolsSandbox?.()
                ?? (!catalogSessionRow || catalogSessionRow.toolsSandboxKind === "dedicated" || catalogSessionRow.toolsSandboxKind === "shared");
            return sandboxed ? input.turnName ?? `${input.transcriptEpoch ?? 0}.${input.turnIndex ?? 0}` : undefined;
        };
        let cutTaskCancel: Promise<void> | null = null;
        const isDrainOrShutdown = (): boolean =>
            Boolean(sessionManager.isDraining?.(turnGeneration))
            || (sessionManager.shutdownCount?.() ?? 0) !== shutdownsAtStart;
        const cancelCutSessionTasks = async (target: any): Promise<void> => {
            try {
                if (typeof target.endTurnShellsAfterLoss === "function") {
                    await target.endTurnShellsAfterLoss({ deadlineMs: WORKSPACE_RELEASE_DEADLINE_MS, rounds: 5 });
                    return;
                }
                if (typeof target.cancelBackgroundTasks === "function") {
                    const cancelledCount = await cancelBackgroundTasksWithin(target, "cut-turn task cancel");
                    if (typeof target.shellsCancelled === "function") target.shellsCancelled();
                    if (cancelledCount > 0) {
                        activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: cancelled ${cancelledCount} background task(s) after a cut turn`);
                    }
                }
            } catch (err: any) {
                traceWarn(`[runTurn] session=${input.sessionId}: background tasks not cancelled after a cut turn: ${err?.message ?? err}`);
            }
        };
        const latchCancelled = (alreadyAborted = false) => {
            if (cancelled) return;
            cancelled = true;
            if (turnSaved) return;
            sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
            // Issue 431: on a lost lock or terminal cancel (not a drain), abort the run first (when not already aborted
            // by cancelPoll, e.g. latched mid-run via lockCut/mayStillSend) and cancel background tasks at once so
            // shells do not outlive the cut until the eviction sweep (or forever without a session store). Drain cuts
            // keep shutdown's list-stop-kill sequence.
            if (!isDrainOrShutdown() && !cutTaskCancel) {
                const target = activeSession ?? sessionManager.get?.(input.sessionId) ?? null;
                if (target) {
                    if (!alreadyAborted) {
                        try { target.abort?.(); } catch {}
                    }
                    cutTaskCancel = cancelCutSessionTasks(target);
                }
            }
        };
        // Review SF-3 (#382): the activity's cancellation, read now rather than the poll's last sample. The poll aborts a
        // run once and then stops, so a cancellation latched before a run exists aborts nothing: every send, recovery and
        // exit re-reads it here, and a cancelled activity starts no run, sends nothing, resets nothing and records no failure.
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla ObserveCut
        const lockCut = (): boolean => {
            if (!cancelled) {
                let now = false;
                try { now = typeof activityCtx.isCancelled === "function" && activityCtx.isCancelled() === true; } catch {}
                if (now) latchCancelled();
            }
            return cancelled;
        };
        let finalTurnResult: TurnResult | null = null;
        // Stage 2.1 (E2-4, F3): a person's save of one of this session's Workflow Definitions left a note; the session reads the notes
        // at the start of its next turn's prompt (read once per attempt; a save never starts a turn), and they are consumed only
        // when that turn succeeds, so a turn that fails leaves them for its retry.
        const sessionNotes: { read: { ids: number[]; text: string } | null; skipConsume?: boolean } = { read: null };
        const readSessionNotesOnce = async (): Promise<{ ids: number[]; text: string }> => {
            if (sessionNotes.read !== null) return sessionNotes.read;
            sessionNotes.read = { ids: [], text: "" };
            if (!catalog?.workflowStore) return sessionNotes.read;
            try {
                const notes = await catalog.workflowStore().sessionDefinitions.pendingNotes(input.sessionId);
                if (notes.length) sessionNotes.read = { ids: notes.map(note => note.noteId), text: notes.map(note => `[SYSTEM: ${note.text}]`).join("\n") };
            } catch (error: any) {
                traceWarn(`[runTurn] could not read the Workflow Definition notes of ${input.sessionId}: ${error?.message ?? error}`);
            }
            return sessionNotes.read;
        };
        // Workflow intake (runTurnV5, design 5.5; exposure protocol revision
        // 2, section 4; review of c1bda7a2, W1): each run of this attempt (the
        // first, and each recovery re-run) keeps its own evidence: whether
        // that run's model request included the carried items (set only by
        // the model session's callback right before an initial send that
        // includes them, once the store admitted them and after every check
        // that ends a run without a send), and the store's refusal of them to
        // that run, which then sent its prompt without them. The result's
        // witness is the latest run's own: sent only when that run included
        // the items; refused with its reason; otherwise not sent, and
        // `exposed` when an earlier run of the attempt included them (they
        // were possibly seen, though not by the run whose result this is). An
        // earlier run's include never makes a later run's result sent, and
        // never hides its refusal. A saved result that this attempt adopts
        // (the preamble's already-committed turn, or the racing winner of the
        // commit) keeps the witness it was saved with, or none: evidence of
        // another attempt is never made up from this one's; the orchestration
        // reads a missing witness as possibly sent and fails visibly on a
        // foreign or malformed one (review W2-WIT1, W2-WIT2). Only an attempt
        // that sent before it lost the commit adds that the items were
        // possibly seen, to the winner's own witness of the same invocation
        // that says not sent; the winner's response stands (review W2-WIT4).
        let intakeIncludedAny = false;
        let intakeRun: { included: boolean; refused: "exposed" | "settled" | null } | null = null;
        let adoptedSavedResult = false;
        /** A run of this attempt gave the prompt to the model. A second run of the attempt does not change that. */
        let promptSent = false;
        /** The conversation of the last run that got the prompt is gone. */
        let conversationLost = false;
        const withIntakeWitness = (outcome: TurnResult): TurnResult => {
            // A saved result is of another attempt, and has its own word.
            const lostRun = catalogSessionRow?.activeTurnIndex === (input.turnIndex ?? 0) ? { ranBefore: true as const } : {};
            const result: TurnResult = adoptedSavedResult ? outcome
                : outcome.type === "completed" && outcome.notRun ? { ...outcome, ...lostRun }
                    : outcome.type === "stopped" && !promptSent ? { ...outcome, notRun: true, ...lostRun }
                        : outcome.type === "error" ? { ...outcome, notRun: promptSent ? undefined : true, ...(promptSent ? {} : lostRun), ...(conversationLost ? { conversationLost: true } : {}) }
                            : outcome;
            if (turnIntake === null) return result;
            const invocationId = turnIntake.invocationId;
            if (adoptedSavedResult) {
                const exposed = intakeIncludedAny ? intakeExposedWitness(result.intakeDispatch, invocationId) : null;
                return exposed === null ? result : { ...result, intakeDispatch: exposed };
            }
            if (intakeRun?.included) return { ...result, intakeDispatch: { invocationId, sent: true } };
            if (intakeRun?.refused) return { ...result, intakeDispatch: { invocationId, sent: false, refused: intakeRun.refused } };
            if (intakeIncludedAny) return { ...result, intakeDispatch: { invocationId, sent: false, exposed: true } };
            return { ...result, intakeDispatch: { invocationId, sent: false } };
        };
        // The admission of one run's include (the first run's and each recovery re-run's): the same request, so a redelivery
        // or a re-run of the attempt is the same attempt to the store. `eligible` says whether the activity may still send (it
        // is false once the activity is cancelled; review of c1bda7a2, W2): asked before the store is, and by the model
        // session immediately before every send of the run.
        const intakeAdmissionFor = (promptWithoutIntake: string, run: NonNullable<typeof intakeRun>, eligible: () => boolean)
            : NonNullable<TurnOptions["intakeAdmission"]> | undefined => {
            if (turnIntake === null) return undefined;
            const field = turnIntake;
            return {
                promptWithoutIntake,
                eligible,
                admit: async (signal: AbortSignal) => {
                    if (!eligible()) throw new WorkflowIntakeAdmissionError("Workflow intake admission: the activity was cancelled.", true);
                    const admission = await admitWorkflowIntake(catalog?.workflowStore ? catalog.workflowStore() : null, {
                        recipientSessionId: input.sessionId, invocationId: field.invocationId, attemptId: field.attemptId,
                        sentBefore: field.sentBefore, items: field.items,
                    }, { signal, ...(testOptions?.intakeAdmissionRetryDelaysMs ? { delaysMs: testOptions.intakeAdmissionRetryDelaysMs } : {}) });
                    if (admission.allowed) return "include";
                    run.refused = admission.reason;
                    return "omit";
                },
                included: () => {
                    run.included = true;
                    intakeIncludedAny = true;
                },
            };
        };

        // ── Session turn control (runTurnV4, design 4.7) ───────────────
        // Present only on the V4 names and with a catalog. T3 turn start
        // replaces setActiveTurnIndex; the live loop applies controls during
        // the model run; T7 saves the cursor; T8 turn end gives every open
        // control one outcome and closes the carried steers folded in.
        const tc = turnControlPath && catalog
            ? {
                turn: input.turnIndex ?? 0,
                /** Per-attempt identifier (migration 0109) fencing late CMS writebacks at the same turn index. */
                attemptId: randomUUID(),
                carried: (Array.isArray(input.carriedSteers) ? input.carriedSteers : [])
                    .filter((c): c is LateSteer => !!c && Number.isFinite(Number(c.seq)) && typeof c.text === "string"),
                live: null as LiveTurnControl | null,
                /** T6 writeback answer: true/false, or undefined when the best-effort write failed (P15). */
                hasControls: undefined as boolean | undefined,
                /** The turn ended at T3 because a Stop was open or recorded: no model run. */
                earlyStop: false,
                /** Cursor known at T3 (saved cursor plus folded steers). */
                startCursor: 0,
                /** The carried steers were folded into a prompt that reached the model run, or a stopped turn took them (P12, D6). */
                carriedTaken: false,
                /** T3 ran in this attempt. */
                started: false,
                /** Text folded into the prompt at T3; a recovery re-run folds it again. */
                carriedText: "",
                foldedSteerText: "",
                /**
                 * Review RT-D2 (C1): a continued workflow session's turn ends with its visit fence, exactly the turn visit live
                 * admission uses (inherited included; null visit when it names none); null for every other turn.
                 */
                visitFence: null as { visit: string | null } | null,
            }
            : null;
        const sessionDirOf = () => path.join(sessionManager.getSessionStateDir(), input.sessionId);
        // T8. Runs after the save; idempotent; retried in place, then fails
        // the activity so the turn retries (design 4.7: not best-effort).
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla TEnd
        const turnEndWithRetry = async (kind: TurnEndKind, cursor: number, carried: number[]) => {
            let lastErr: unknown;
            for (let attempt = 1; attempt <= 3; attempt += 1) {
                try {
                    // Test-only probe: a turn end that never succeeds (design 5.1, double fault).
                    await faultPointAsync("turn.control.before-end", { sessionId: input.sessionId });
                    const sandboxTurnId = sandboxTurnIdNow();
                    return await catalog!.turnEnd(input.sessionId, tc!.turn, cursor, kind, carried,
                        ...(tc!.visitFence || sandboxTurnId !== undefined
                            ? [{ ...(tc!.visitFence ? { visitFence: tc!.visitFence } : {}), ...(sandboxTurnId !== undefined ? { sandboxTurnId,
                                sandboxTurnNumber: `${input.transcriptEpoch ?? 0}.${input.turnIndex ?? 0}`, ...(tc!.started ? { attemptId: tc!.attemptId } : {}) } : {}) }] : []));
                } catch (err) {
                    lastErr = err;
                    activityCtx.traceInfo(`[turn-control] turnEnd attempt ${attempt} failed session=${input.sessionId}: ${String((err as Error)?.message ?? err)}`);
                    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
                }
            }
            throw lastErr;
        };
        // Review RT-D2 (C1), O-L1: a turn whose result an earlier attempt saved ends with the visit fence its live turn had,
        // saved with that result (savedTurnVisitFence). This read is only the fallback for a result an older build saved
        // without it: the turn visit read again as the live turn reads it (this input's prompt ids; a continued session
        // only). For an inherited visit that read can differ when a newer named prompt was recorded in between.
        const rereadTurnVisitFence = async (): Promise<{ visit: string | null } | null> => {
            if (!workflowRequestTurn || !catalog?.workflowStore) return null;
            const store = catalog.workflowStore();
            const lineage = await store.readWorkflowLineage(input.sessionId);
            if (lineage?.agentRoot?.distance !== 0) return null;
            const ids: string[] = Array.isArray((input as any).clientMessageIds)
                ? ((input as any).clientMessageIds as unknown[]).filter((id) => typeof id === "string" && id) as string[]
                : [];
            const visit = await cmsRetryCritical(`runTurn.turnVisit session=${input.sessionId}`,
                () => store.readTurnVisit(input.sessionId, ids), (msg) => activityCtx.traceInfo(msg));
            return visit ? { visit: visit.nodeExecutionId } : null;
        };
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla TEnd
        const finishTurnControl = async (result: TurnResult, cursor: number, opts: { alwaysEnd?: boolean; noCarriedCredit?: boolean } = {}): Promise<TurnResult> => {
            if (!tc || result.type === "cancelled") return result;
            // A turn that never reached T3 (an error before it) leaves the
            // turn's controls alone, unless an earlier attempt saved it.
            if (!tc.started && !opts.alwaysEnd) return result;
            // Review SF-2 (#382): a turn whose model memory an older build's cancelled commit replaced in the store holds
            // none of its carried steers there, so they are not closed and stay carried to the next turn.
            const carriedSeqs = tc.carriedTaken && !opts.noCarriedCredit ? tc.carried.map((c) => Number(c.seq)) : [];
            const shouldEnd = opts.alwaysEnd || tc.earlyStop || tc.hasControls !== false || carriedSeqs.length > 0;
            let out: TurnResult = result;
            if (shouldEnd) {
                if (activityCtx.isCancelled?.()) throw new Error("runTurn cancelled before turn end");
                const kind: TurnEndKind = result.type === "stopped" ? "stopped" : result.type === "error" ? "error" : "other";
                let end = await turnEndWithRetry(kind, cursor, carriedSeqs);
                await faultPointAsync("turn.control.after-end", { sessionId: input.sessionId });
                if (end.stopped && kind !== "stopped" && carriedSeqs.length > 0) {
                    // An error turned stopped by an open Stop consumed its carried steers (D6).
                    end = await turnEndWithRetry("stopped", cursor, carriedSeqs);
                }
                if (end.stopped) {
                    // A continued visit's schedule reset survives Stop settlement and saved-result retries.
                    // Do not keep the stopped model's remaining actions.
                    const reset = tc.visitFence?.visit && "queuedActions" in result ? result.queuedActions?.[0] : undefined;
                    out = {
                        type: "stopped",
                        reason: (result.type === "stopped" ? (result as any).reason : undefined) ?? "Stopped by user",
                        ...(reset?.type === "cron" && reset.action === "cancel" ? { queuedActions: [reset] } : {}),
                        ...((result as any).events ? { events: (result as any).events } : {}),
                        ...((result as any).snapshotVersion != null ? { snapshotVersion: (result as any).snapshotVersion } : {}),
                        ...((result as any).workspaceAttached ? { workspaceAttached: true } : {}),
                        // Workflow intake (runTurnV5): the witness of the attempt that ran stays with the stopped turn.
                        ...(result.intakeDispatch !== undefined ? { intakeDispatch: result.intakeDispatch } : {}),
                    } as TurnResult;
                } else if (end.late.length > 0) {
                    out = { ...result, lateSteers: end.late } as TurnResult;
                }
                // Queued messages that delivered converted steers replaced (migration 0083).
                if (end.replaced?.length) out = { ...out, replacedClientMessageIds: end.replaced } as TurnResult;
            }
            if (tc.carriedTaken && tc.carried.length > 0 && out.type !== "error" && !opts.noCarriedCredit) {
                out = { ...out, carriedSteersConsumed: true } as TurnResult;
            }
            return out;
        };

        // Issue I1: a Workflow agent step's turn is not stopped when its result is recorded (complete_workflow_node); it
        // finishes its reply, so its snapshot is committed. Its tools refuse from then on. A reply still running
        // WORKFLOW_AGENT_REPLY_SETTLE.ms later (a model that keeps going; turnTimeoutMs may be 0) is stopped as a Stop stops a
        // turn, so the next visit's prompt never waits behind it for long; that reply is not committed.
        let visitDecidedThisTurn = false;
        /** Set by the report: ends the commands of this turn in the sandbox of the session, if it has one. */
        let endSandboxCommands: (() => Promise<void>) | null = null;
        let replySettleTimer: ReturnType<typeof setTimeout> | null = null;
        // Review D-2: why this turn, whose visit is decided, may end without its snapshot committed (recorded on the visit).
        let replyLimitHit = false;
        let runForcedSettled = false;
        let notRunAgainRan = false;
        let notRunAtAdmission = false;
        // Review D-2: the earlier cycles this later cycle's prompt says were lost (recovery runs rebuild the prompt with them).
        let lostCycles: { cycle: number; lost: number[]; savedEarlier?: number; firstSessionCycle?: number; preCutCount?: number;
            recapCycle?: number; rerunRecap?: import("./workflow/store.js").WorkflowRerunRecapPayload } | null = null;
        // The store and the turn's visit, for the record at the commit (set once the turn's Workflow fence exists).
        let memoryLossFence: { store: WorkflowStore; visit: () => WorkflowTurnVisit | null } | null = null;
        const withLostCycles = (text: string): string => lostCycles
            ? workflowAgentCycleMemoryLostPrompt(text, lostCycles.cycle, lostCycles.lost, {
                ...(lostCycles.firstSessionCycle !== undefined ? { firstSessionCycle: lostCycles.firstSessionCycle } : {}),
                ...(lostCycles.savedEarlier !== undefined ? { savedEarlier: lostCycles.savedEarlier } : {}),
                ...(lostCycles.preCutCount !== undefined ? { preCutCount: lostCycles.preCutCount } : {}),
                ...(lostCycles.recapCycle !== undefined ? { recapCycle: lostCycles.recapCycle } : {}),
                ...(lostCycles.rerunRecap !== undefined ? { rerunRecap: lostCycles.rerunRecap } : {}),
            })
            : text;
        const noteVisitDecided = (managed: Pick<ManagedSession, "getActiveTurn" | "cancelBackgroundTasks"> & Partial<Pick<ManagedSession, "endSandboxCommandsOfTurn">>): void => {
            visitDecidedThisTurn = true;
            if (replySettleTimer) return;
            // Review D-1: the background work this turn started before the report (a shell the turn waits for) ends now, as a
            // Stop ends it, so the reply can finish and its snapshot be committed. Tasks of earlier turns are kept. Each pass
            // runs only while this same turn still runs, so its window (the turn's start until now) holds this turn's tasks only;
            // it is bounded as the Stop's own cancel is.
            const active = managed.getActiveTurn();
            endSandboxCommands = async () => {
                if (active) await managed.endSandboxCommandsOfTurn?.(active);
            };
            const cancelTurnTasks = (when: string): void => {
                if (!active || managed.getActiveTurn() !== active) return;
                void cancelBackgroundTasksWithin(managed, "the report's task cancel", STOP_TASK_CANCEL_DEADLINE_MS,
                    { rounds: 3, pauseMs: 100, startedWithin: { since: active.startedAt, until: Date.now() } },
                ).then((cancelled) => { if (cancelled > 0) activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: ${when} ended ${cancelled} background task(s) of its turn`); })
                    .catch((err: any) => traceWarn(`[runTurn] session=${input.sessionId}: ${when} could not end its turn's background tasks: ${err?.message ?? err}`));
            };
            cancelTurnTasks("the report");
            // One look is enough in the sandbox: after the report, the turn starts no command there (decideWorkflowVisit).
            void endSandboxCommands();
            // Whole-PR review P-1: a call in the report's own model message is not refused (the CLI runs a message's pre-tool
            // hooks before any handler), so it may start background work just after the report. A second pass takes it.
            const recheck = setTimeout(() => cancelTurnTasks("the check after the report"), WORKFLOW_REPORT_TASK_RECHECK_MS);
            (recheck as any).unref?.();
            const reason = "The workflow step's result is recorded, and its turn did not finish its reply in time.";
            replySettleTimer = setTimeout(() => {
                // Whole-PR review P-9: a reply that already ended is not stopped, nor counted as stopped at the limit.
                if (!active || managed.getActiveTurn() !== active) return;
                replyLimitHit = true;
                sessionManager.abortWarmSessionTurn(input.sessionId, {
                    reason, cancelTurnTasks: true, ...(input.turnIndex != null ? { expectedTurnIndex: input.turnIndex } : {}),
                }).then((outcome) => traceWarn(`[runTurn] session=${input.sessionId}: ${reason} (${outcome.outcome})`))
                    .catch((err: any) => traceWarn(`[runTurn] session=${input.sessionId}: the reply's stop failed: ${err?.message ?? err}`));
            }, WORKFLOW_AGENT_REPLY_SETTLE.ms);
            (replySettleTimer as any).unref?.();
        };

        // Issue 513: whether the record of this attempt's opening prompt exists. Only a record step says so, never a
        // return: the orchestration's word that an earlier step confirmed it (input.promptRecorded), or this
        // attempt's own turn start. An attempt that ends before its turn start (a gate refuses it, or it returns an
        // error) asks the session row: this turn index already started, in an earlier attempt that threw after its
        // turn start (the orchestration got no result from that one). The result of an error or of a gate's wait
        // carries the answer, so the retry and the hold path record the prompt only when no record exists.
        const openingAttempt = isOpeningPromptAttempt(input);
        let openingRecordOffered = false;
        let openingRecorded = openingAttempt && input.promptRecorded === true;
        // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt, Hold
        const withOpeningRecord = async (result: TurnResult): Promise<TurnResult> => {
            const gateWait = result.type === "wait" && ((result as any).gate !== undefined || (result as any).budget === true);
            if (!openingAttempt || (result.type !== "error" && !gateWait)) return result;
            if (!openingRecorded && tc && !tc.started && catalog) {
                // A read that fails fails the attempt (it is retried at the same turn index): no guess.
                const row = await cmsRetryCritical(
                    `runTurn.openingPrompt turnHigh session=${input.sessionId}`,
                    () => catalog!.getSession(input.sessionId),
                    (msg) => activityCtx.traceInfo(msg),
                );
                openingRecorded = typeof row?.turnHigh === "number" && row.turnHigh >= tc.turn;
            }
            return openingRecorded ? { ...result, promptRecorded: true } as TurnResult : result;
        };

        // A gate refuses the turn before its start, so nothing of it is recorded. The Workflow store says whether the session is
        // a Workflow agent state's, as it does for a turn that gets past the gates (workflowAgentChild below). A read that
        // fails fails the attempt (it is retried): no guess.
        const isWorkflowStep = async (): Promise<boolean> => {
            if (!catalog?.workflowStore) return false;
            const lineage = await cmsRetryCritical(
                `runTurn.refusedStep session=${input.sessionId}`,
                () => catalog!.workflowStore!().readWorkflowLineage(input.sessionId),
                (msg) => activityCtx.traceInfo(msg),
            );
            return lineage?.agentRoot?.distance === 0;
        };

        try {
            finalTurnResult = await sessionManager.withRunTurnLock(input.sessionId, "runTurn", async () => {
            try {
        // ── Session lifecycle protocol preamble (proposal §3.3) ─────────
        // Only active when the orchestration (1.0.57+) supplied snapshot
        // coordinates AND the store implements the versioned CAS contract.
        // Absent either, this activity behaves exactly as before.
        const lifecycle: TurnLifecycleContext | null =
            input.snapshot && sessionStore && supportsVersionedSnapshots(sessionStore)
                ? {
                    store: sessionStore,
                    sessionStateDir: sessionManager.getSessionStateDir(),
                    sessionId: input.sessionId,
                    // Store-wins: expectedVersion is non-load-bearing and 1.0.59
                    // stops sending it (dead for the reconcile — the worker
                    // ignores it for every control decision). Default to 0 for
                    // frozen versions that still supply it, and for the two
                    // observability-only reads (lossy flag, snapshot_store_empty).
                    expectedVersion: input.snapshot.expectedVersion ?? 0,
                    turnKey: input.snapshot.turnKey,
                    // Session regeneration: epoch scopes every store call to
                    // the current chain and gates local-dir trust. Absent on
                    // pre-1.0.67 inputs → 0 (legacy chain, today's behavior).
                    transcriptEpoch: input.transcriptEpoch ?? 0,
                    dropWarmSession: () => sessionManager.dropWarmSession(input.sessionId),
                    trace,
                }
                : null;
        let lifecycleBaseVersion = 0;
        let lifecycleRehydrated = false;
        let lifecyclePreambleFresh = false;
        let lifecycleUncommittedDiscard = false;
        let lifecyclePreambleLossy = false;
        // The conversation was recreated by the lossy replay: it is not a
        // fresh chain for the next turn's witness (TurnSentinel.freshChain).
        let lossyReplayed = false;
        // An earlier attempt's cut mark (markTurnCut) keeps its files from being published, and its workspace from a clean
        // release during a drain, until this attempt owns the session here: at once without the lifecycle protocol, else
        // once the preamble below has resolved the session from the store. A preamble that throws leaves the cut files as
        // they were, so the mark stays (review MF-2, #382). A cut of this attempt marks the session again.
        if (!lifecycle) sessionManager.clearTurnCut?.(input.sessionId);
        // Protocol-native persistence stats: the legacy dehydrate/hydrate
        // activities no longer run, so the preamble/commit paths feed the
        // same CMS summary + events the Stats pane reads. Best-effort only.
        const recordLifecycleHydration = async (version: number) => {
            if (!catalog) return;
            await cmsRetryBestEffort(
                `runTurn.lifecycleHydrated session=${input.sessionId}`,
                async () => {
                    await catalog!.upsertSessionMetricSummary(input.sessionId, {
                        hydrationCountIncrement: 1,
                        lastHydratedAt: true,
                    });
                    await catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.hydrated",
                        data: { version, protocol: "lifecycle" },
                    }], workerNodeId);
                },
                (msg) => activityCtx.traceInfo(msg),
            );
        };
        if (lifecycle) {
            const pre = await runTurnPreamble(lifecycle);
            sessionManager.clearTurnCut?.(input.sessionId);
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Rec, TEnd
            if (pre.kind === "already-committed") {
                activityCtx.traceInfo(
                    `[runTurn] session=${input.sessionId} already-committed recovery at v${pre.version}; ` +
                    `returning stored result without re-running the turn`,
                );
                await recordLifecycleHydration(pre.version);
                // Session workspaces: a committed turn got past the
                // workspace check (a refusal returns before the commit).
                const stored: TurnResult = {
                    ...(pre.result as TurnResult),
                    snapshotVersion: pre.version,
                    ...(runConfig.workspace ? { workspaceAttached: true } : {}),
                };
                // Workflow intake: the saved turn's own witness, or none.
                adoptedSavedResult = true;
                if (tc) {
                    // An earlier attempt with this same input saved the turn:
                    // no model run, only T8 with the saved cursor.
                    tc.carriedTaken = tc.carried.length > 0;
                    // O-L1: the fence saved with the result; an older build's result has none, so it is read again.
                    tc.visitFence = savedTurnVisitFence(pre.result, tc.turn) ?? await rereadTurnVisitFence();
                    return await finishTurnControl(stored, savedControlCursor(pre.result, tc.turn), { alwaysEnd: true });
                }
                return stored;
            }
            lifecycleBaseVersion = pre.baseVersion;
            lifecycleRehydrated = pre.kind === "hydrated";
            lifecyclePreambleFresh = pre.kind === "fresh";
            lifecycleUncommittedDiscard = pre.kind === "fresh" && pre.uncommittedDiscard;
            lifecyclePreambleLossy = pre.kind === "fresh" && pre.lossy;
            // Issue 329 (review S11): a turn that lost its runtime saves nothing, yet the orchestration counts it, so its
            // retry asks for turn N+1 of a conversation that never saved a turn. Only the worker that ran the lost turn
            // holds the dirty dir that proves it (uncommittedDiscard); another worker, or this one after the eviction
            // sweep removed that dir, finds no dir and an empty store. The lost turn's own unpublished record is the same
            // proof; without it the lossy replay below still runs.
            if (pre.kind === "fresh" && !pre.lossy && !pre.uncommittedDiscard && !input.epochStart
                && (input.turnIndex ?? 0) > 0 && catalog
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla ProofRead
                && await unsavedFreshPredecessorRecorded(catalog, input.sessionId, input.turnIndex ?? 0,
                    input.snapshot?.turnKey, input.transcriptEpoch ?? 0, (msg) => activityCtx.traceInfo(`[runTurn] ${msg}`))) {
                lifecycleUncommittedDiscard = true;
                trace(`session=${input.sessionId} turn ${input.turnIndex}: the previous turn's record shows it never saved a turn`);
            }
            if (lifecycleRehydrated) {
                await recordLifecycleHydration(pre.baseVersion);
            }
            if (pre.kind === "hydrated" && pre.regressed && catalog) {
                // Store-wins anomaly: the store was BELOW this worker's marker
                // (backup restore / data loss). The store still won — we
                // hydrated it — but surface the regression. Best-effort (P7).
                const regressed = pre.regressed;
                await cmsRetryBestEffort(
                    `runTurn.recordEvent snapshot-regressed session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.snapshot_regressed",
                        data: {
                            markerVersion: regressed.markerVersion,
                            storeVersion: regressed.storeVersion,
                            hydratedVersion: pre.baseVersion,
                            message: "Snapshot store version was below the worker's local marker (restore from an older backup, or store data loss); store wins — hydrated the stored version.",
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            if (pre.kind === "fresh" && pre.lossy && !input.epochStart && catalog) {
                await cmsRetryBestEffort(
                    `runTurn.recordEvent snapshot-store-empty session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.snapshot_store_empty",
                        data: {
                            expectedVersion: input.snapshot!.expectedVersion ?? 0,
                            message: "Snapshot store held no data for a session with committed turns; falling back to fresh-session recovery.",
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
        }

        // ── the provider budget gate ─────────────────────────────────
        //
        // Before anything expensive: before a Copilot session is created or
        // warmed, before a prompt is hydrated, and above all before the
        // model is called. A paused turn must cost nothing.
        //
        // It runs HERE, in the activity, rather than in the orchestration,
        // because activity bodies are not replay-frozen — the check itself
        // needs no orchestration version. What it returns is the ordinary
        // `wait` TurnResult, so the orchestration's existing machinery does
        // the rest: a durable timer, a waiting status, a wait_started event,
        // and a resume that re-enters this same gate.
        //
        // FAIL CLOSED. Provider identity is both authorization and billing;
        // a turn that cannot prove which credential it may use must not call
        // a model through a cached/default binding.
        // What the gate ADMITTED — the provider that pays, and the model
        // reference it was admitted under. Both are settled against later;
        // neither is re-derived, because the observed model name the SDK
        // reports back is a bare name ("gpt-5.4") and a limit scoped to one
        // model matches the qualified reference ("azure-prod:gpt-5.4"). A
        // per-model limit would never match its own turns.
        const admittedProvider = { name: null as string | null, modelRef: null as string | null };
        let admissionModel: string | null = null;
        if (runConfig.model) {
            await sessionManager.refreshModelProviders();
            try {
                admissionModel = sessionManager.normalizeModelRef(runConfig.model) ?? null;
            } catch {
                await sessionManager.refreshModelProviders();
                try {
                    admissionModel = sessionManager.normalizeModelRef(runConfig.model) ?? null;
                } catch (err: any) {
                    // The ref names a provider the runtime registry has never
                    // heard of — exactly what a deleted provider looks like.
                    // Throwing here dies BEFORE the admission gate, whose
                    // no_provider verdict owns this case (the honest wait,
                    // pause_state, the paused listing, wake on re-create).
                    // Hand the gate the raw reference and let it rule.
                    activityCtx.traceInfo(
                        `[runTurn] model ref did not resolve (${err?.message ?? err}); deferring to the admission gate`,
                    );
                    admissionModel = runConfig.model;
                }
            }
        }
        if (catalog?.providers) {
            try {
                const admission = await catalog.providers.checkTurn(input.sessionId, admissionModel);
                admittedProvider.name = admission.providerName;
                admittedProvider.modelRef = admission.modelQualified;
                if (!runConfig.model && admission.modelQualified) {
                    runConfig.model = admission.modelQualified;
                }
                if (!catalogSessionRow?.model && admission.modelQualified) {
                    catalogSessionRow = await cmsRetryCritical(
                        `runTurn.getSession stamped-model session=${input.sessionId}`,
                        () => catalog!.getSession(input.sessionId),
                        (msg) => activityCtx.traceInfo(msg),
                    );

                    runConfig.model = catalogSessionRow?.model ?? admission.modelQualified;
                    runConfig.reasoningEffort = catalogSessionRow?.reasoningEffort ?? undefined;
                    runConfig.contextTier = catalogSessionRow?.contextTier ?? undefined;
                }
                (runConfig as ManagedSessionConfig).admittedModel = admission.modelQualified ?? undefined;
                const wait = admissionToWait(admission, input.sessionId, Date.now());
                if (wait) {
                    activityCtx.traceInfo(
                        `[runTurn] provider budget paused ${input.sessionId}: ${wait.reason}`,
                    );
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent budget-paused session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "session.budget_paused",
                            data: {
                                kind: admission.pause?.kind ?? "limit",
                                provider: admission.pause?.provider ?? null,
                                resetsAtUtc: admission.pause?.resetsAtUtc ?? null,
                                content: wait.reason,
                            },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                    return wait as TurnResult;
                }
            } catch (err: any) {
                activityCtx.traceInfo(
                    `[runTurn] provider admission failed (fail-closed): ${err?.message ?? err}`,
                );
                return {
                    type: "error",
                    message: `Provider admission could not verify this turn: ${err?.message ?? err}`,
                } as TurnResult;
            }
        }

        // ── the workspace gate (session workspaces) ─────────────────
        //
        // docs/proposals/session-workspaces.md, section 4.4. After the
        // store-wins preamble and the budget gate, before any Copilot
        // session is created or resumed: list the roots, attach, and check
        // the path. A failure calls no model. It returns the same `wait`
        // result the budget gate uses, with `gate: "workspace"`; the
        // orchestration holds the prompt and owns the retry schedule.
        // Notes the provider gave with this turn's attaches (for example: the
        // clone was made again). They ride this turn's prompt, like the
        // changed-cwd note below.
        const providerWorkspaceNotices: string[] = [];
        // PilotSwarm's own notes about the default folders (section 4.11).
        const defaultFolderNotices: string[] = [];
        // The deployment's default folders (section 4.11): the person's own
        // folder as the working folder when the record has none, otherwise as
        // an extra folder; plus folders every session gets. Applied for this
        // turn only, never saved. Not for an orchestration older than 1.0.80,
        // which cannot hold a turn for a folder.
        const workspaceConfig = runConfig as ManagedSessionConfig;
        const workspaceRevision = input.workspaceRevision ?? 1;
        const attachWorker = workerNodeId ?? os.hostname();
        const holdForWorkspace = async (failure: { code: string; message: string; retryAfterMs?: number }, attachment?: string): Promise<TurnResult> => {
            sessionNotes.skipConsume = true;
            activityCtx.traceInfo(
                `[runTurn] workspace unavailable for ${input.sessionId}${attachment ? ` (extra folder ${attachment})` : ""}: ${failure.code} ${failure.message}`,
            );
            if (catalog) {
                await cmsRetryBestEffort(
                    `runTurn.recordEvent workspace-unavailable session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.workspace_unavailable",
                        data: {
                            revision: workspaceRevision,
                            code: failure.code,
                            message: failure.message,
                            workerNodeId: attachWorker,
                            ...(attachment ? { attachment } : {}),
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            return {
                type: "wait",
                seconds: WORKSPACE_WAIT_FALLBACK_SECONDS,
                reason: `workspace unavailable: ${failure.message}`,
                gate: "workspace",
                code: failure.code,
                workerNodeId: attachWorker,
                ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
            } as TurnResult;
        };
        // A folder that is not available now holds the turn on the session's own plan, as on the Worker. A folder that this
        // session can never have ends the turn with its reason. There is nothing in between.
        const refuseSandboxWorkspace = async (
            failure: { code: string; message: string; retryable?: boolean; retryAfterMs?: number; keepHeldOnWait?: boolean },
        ): Promise<TurnResult> => {
            // Never consume Workflow Definition notes on a turn that never
            // ran the model. `keepHeldOnWait` keeps the previous turn's held folders and warm handle.
            sessionNotes.skipConsume = true;
            // A final refusal ends the turn before its start, so a Workflow agent step has lost its task: nobody sends it again.
            // So its turn fails for good, and the step fails at once with the reason (orchestration/workflow-turn-failure.ts).
            const failsStep = !failure.retryable && await isWorkflowStep();
            if (failure.retryable) {
                if (!failure.keepHeldOnWait && typeof sessionManager?.releaseWorkspace === "function") {
                    await sessionManager.releaseWorkspace(input.sessionId, {
                        reason: "error",
                        workerNodeId: attachWorker,
                        revision: input.workspaceRevision,
                        turnIndex: input.turnIndex,
                        lockHeld: true,
                    }).catch(() => {});
                }
                return await holdForWorkspace({
                    code: failure.code,
                    message: failure.message,
                    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
                });
            }
            if (typeof sessionManager?.releaseWorkspace === "function") {
                await sessionManager.releaseWorkspace(input.sessionId, {
                    reason: "error",
                    workerNodeId: attachWorker,
                    revision: input.workspaceRevision,
                    turnIndex: input.turnIndex,
                    lockHeld: true,
                }).catch(() => {});
            }
            const refusalContent = `Sandbox workspace refused (${failure.code}): ${failure.message}. Resolve the workspace conflict or change the workspace in the portal workspace control, then retry.`;
            activityCtx.traceInfo(`[runTurn] managed sandbox workspace refusal (non-retryable): ${failure.code} ${failure.message}`);
            if (catalog) {
                const eventsToRecord: Array<{ eventType: string; data: unknown }> = [];
                if (!input.bootstrap && !failsStep) {
                    const rawInput = input as any;
                    eventsToRecord.push({
                        eventType: "user.message",
                        data: {
                            content: input.prompt,
                            ...(rawInput.clientMessageIds?.length ? { clientMessageIds: rawInput.clientMessageIds } : {}),
                            ...(rawInput.sender ? { sender: rawInput.sender } : {}),
                        },
                    });
                }
                eventsToRecord.push(
                    {
                        eventType: "session.workspace_unavailable",
                        data: {
                            revision: workspaceRevision,
                            code: failure.code,
                            message: failure.message,
                            workerNodeId: attachWorker,
                        },
                    },
                    ...(failsStep ? [] : [{
                        eventType: "assistant.message",
                        data: { content: refusalContent },
                    },
                    {
                        eventType: "session.turn_completed",
                        data: { iteration: input.turnIndex ?? 0 },
                    }]),
                );
                await cmsRetryBestEffort(
                    `runTurn.recordEvent sandbox-workspace-refusal session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, eventsToRecord, workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            if (failsStep) return { type: "error", message: refusalContent, retryable: false, events: [] } as TurnResult;
            return { type: "completed", content: refusalContent, notRun: true } as TurnResult;
        };

        // Convert any escaping ToolsSandbox refusal (provider or service
        // error, pre-model or during turn execution) into a structured TurnResult instead of a
        // raw activity throw. Non-retryable refusals end the turn ONCE with their own text;
        // retryable refusals use the bounded blocked-retry path. Database errors still throw.
        const returnToolsSandboxRefusal = async (
            err: import("./tools-sandbox.js").ToolsSandboxError | import("./tools-sandbox.js").ToolsSandboxProviderError,
        ): Promise<TurnResult> => {
            sessionNotes.skipConsume = true;
            const retryable = err.retryable === true;
            const message = err.message || String(err);
            activityCtx.traceInfo(`[runTurn] ToolsSandbox refusal (${err.code}, retryable=${retryable}): ${message}`);
            if (!retryable && typeof sessionManager?.releaseWorkspace === "function") {
                await sessionManager.releaseWorkspace(input.sessionId, {
                    reason: "error",
                    workerNodeId: attachWorker,
                    revision: input.workspaceRevision,
                    turnIndex: input.turnIndex,
                    lockHeld: true,
                }).catch(() => {});
            }
            return { type: "error", message, retryable, events: [] } as TurnResult;
        };

        // Which folders the session has. A Shared session gets the pinned folders of its sandbox, so that the Worker-side
        // paths (artifact files, CLI folder, get_session_workspace, adoption) agree with the shell of the sandbox.
        let folders: SessionFolders;
        try {
            folders = await foldersOfSession({
                sessionId: input.sessionId,
                row: catalogSessionRow,
                workspace: runConfig.workspace,
                saved: workspaceConfig.workspaceToolsBlocked ? null : workspaceConfig.workspaceDefaults,
                provider: safeWorkspaceProvider(),
                sandboxOf: () => sandboxOfSession(catalog, input.sessionId),
                describeTimeoutMs: clientConfig?.toolsSandboxDescribeTimeoutMs,
                trace: (message) => activityCtx.traceInfo(`[runTurn] ${message}`),
            });
        } catch (error: any) {
            if (!isToolsSandboxError(error)) throw error;
            return await refuseSandboxWorkspace({
                code: error.code, message: error.message, retryable: error.retryable, keepHeldOnWait: true,
                ...(typeof (error as any).retryAfterMs === "number" ? { retryAfterMs: (error as any).retryAfterMs } : {}),
            });
        }
        const turnWorkspace = folders.workspace;
        // Section 4.11: the defaults this turn used, once its folders attached.
        let turnDefaults: import("./types.js").WorkspaceDefaultsRecord | null = null;
        const turnCapturedDefaults = capturedWorkspaceDefaultsRecord(folders.defaults);
        (runConfig as ManagedSessionConfig).resolvedWorkspaceDefaults = turnCapturedDefaults;
        if (folders.homeAway) (runConfig as ManagedSessionConfig).workspaceHomeAway = folders.homeAway;
        if (turnWorkspace) {
            // The sandbox tag of every attach below comes from the catalog
            // row. Without a row that decides Worker or sandbox, no folder
            // is opened: the turn waits.
            if (catalog && !(await sandboxKindDecidedForFolders(input.sessionId, catalogSessionRow, catalog, sessionManager))) {
                return await refuseSandboxWorkspace({
                    code: "WORKSPACE_UNAVAILABLE",
                    message: UNDECIDED_SANDBOX_KIND_MESSAGE,
                    retryable: true,
                    keepHeldOnWait: true,
                });
            }
            // Every attach request this preamble sends. A turn that is held
            // after some of them succeeded leaves those folders held on this
            // worker, so the next release covers them (section 4.10).
            const sentAttaches: import("./types.js").WorkspaceAttachRequest[] = [];
            const holdSent = () => sessionManager.holdWorkspaceFolders(input.sessionId, sentAttaches.map(heldFolderOf));
            const attached = await attachSessionFolders({ ...folders, workspace: turnWorkspace }, {
                provider: sessionManager.getWorkspaceProvider(),
                sessionId: input.sessionId,
                row: catalogSessionRow,
                revision: workspaceRevision,
                workerNodeId: attachWorker,
                turnIndex: input.turnIndex ?? 0,
                ...(typeof activityCtx?.sessionId === "string" ? { affinityKey: activityCtx.sessionId } : {}),
                onAttach: (request) => { sentAttaches.push(request); },
            });
            if (!attached.ok) {
                holdSent();
                const message = attached.extra !== undefined ? `extra folder "${attached.extra}": ${attached.message}` : attached.message;
                // A folder that a rule forbids is a policy refusal, not a wait: the person changes the workspace.
                if (attached.never) return await refuseSandboxWorkspace({ code: attached.code, message, retryable: false });
                return await holdForWorkspace({
                    code: attached.code, message, ...(attached.retryAfterMs !== undefined ? { retryAfterMs: attached.retryAfterMs } : {}),
                }, attached.extra);
            }
            if (attached.missingHome) {
                holdSent();
                const { code, message } = attached.missingHome;
                if (catalogSessionRow?.toolsSandboxKind === "dedicated") (runConfig as ManagedSessionConfig).workspaceHomeAway = attached.missingHome;
                activityCtx.traceInfo(`[runTurn] default home folder unavailable for ${input.sessionId}; the turn runs without folders: ${code} ${message}`);
                // A sandboxed turn hears it after its open, where its sandbox can say the same (below).
                if (!(runConfig as ManagedSessionConfig).workspaceHomeAway) defaultFolderNotices.push(
                    `Your own folder (root "${turnWorkspace.root}"${turnWorkspace.folder ? `, folder "${turnWorkspace.folder}"` : ""}) is not available in this turn `
                    + `(${code}: ${message}). This turn runs in a temporary folder on this worker, with no extra folders: `
                    + "files written there are not kept. Tell the user if the task needs their folder.",
                );
            }
            if (attached.attach) {
                (runConfig as ManagedSessionConfig).workspaceAttach = attached.attach;
                providerWorkspaceNotices.push(...attached.notices);
                for (const missing of attached.attach.extrasUnavailable ?? []) {
                    activityCtx.traceInfo(`[runTurn] optional extra folder ${missing.name} unavailable for ${input.sessionId}: ${missing.code} ${missing.message}`);
                }
                if (folders.pinned) holdSent();
                else turnDefaults = defaultsRecordOf(folders, Boolean(runConfig.workspace));
            }
        }

        let workflowTurnVisit: WorkflowTurnVisit | null = null;
        // A named visit starts a new schedule scope; a fenced late turn ends the old one.
        const resetsWorkflowSchedule = () => Boolean(workflowTurnVisit?.nodeExecutionId
            && (!workflowTurnVisit.open || !workflowTurnVisit.inherited));
        // Review S4/S5 (#376): set when this attempt's body exits (runBody); the control-tool bridge checks it.
        let controlBridgeClosed = false;
        let activeEventBatcher: TurnEventBatcher | null = null;
        let activeDrainPendingEventWrites: (() => Promise<void>) | null = null;
        let activeClosePendingEventWrites: (() => Promise<void>) | null = null;
        const executeTurnBody = async (): Promise<TurnResult> => {
        let session: any = null;
        let effectivePrompt = input.prompt;
        // Prompts the budget gate refused on earlier attempts. Each was
        // durably recorded as a user.message WHEN IT WAS STASHED, so they are
        // folded into what the model sees but never re-recorded here — the
        // write below records input.prompt alone. When the only "new" prompt
        // is the internal wake nudge, the stash IS the message: the nudge
        // says "the user did not send a new message", which would be false
        // sitting under their words.
        {
            const stashed = Array.isArray((input as any).stashedPrompts)
                ? ((input as any).stashedPrompts as unknown[])
                    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                : [];
            if (stashed.length > 0) {
                // A bootstrap turn carries no new user words by definition —
                // the wake nudge arrives as one, because its [SYSTEM:] body
                // is extracted into system context and the prompt substituted
                // with the internal continuation marker.
                const isWakeNudge = input.bootstrap === true
                    || input.prompt === PROVIDER_BUDGET_WAKE_PROMPT;
                effectivePrompt = isWakeNudge
                    ? stashed.join("\n\n")
                    : `${stashed.join("\n\n")}\n\n${input.prompt}`;
                activityCtx.traceInfo(
                    `[runTurn] replaying ${stashed.length} prompt(s) the budget gate had refused`);
            }
        }
        // Session workspaces (1.0.80): the pending changed-cwd note rides the
        // prompt the model finally gets, after any held prompts are folded
        // in, inside the trailing system-context block. The provider's notes
        // from this turn's attaches follow it. Each is recorded once as
        // system.message so the transcript shows what the model was told.
        {
            const notice = typeof input.workspaceNotice === "string" ? input.workspaceNotice.trim() : "";
            // Files the session's owner changed in the portal's Workspace tab
            // since the last turn that told the model about them: one line.
            // The turn that tells it records how far it got; a new attempt at
            // the same turn tells the same changes again.
            let ownerFileNote: string | null = null;
            if (catalog && turnWorkspace) {
                try {
                    const turnIndex = input.turnIndex ?? 0;
                    const { events, older } = await readWorkspaceFileChanges((seq, limit) => catalog.getSessionEventsBefore(input.sessionId, seq, limit,
                        [WORKSPACE_FILES_CHANGED_EVENT, WORKSPACE_FILES_CHANGING_EVENT, WORKSPACE_FILES_NOTED_EVENT]), turnIndex);
                    const { changed, from, again } = workspaceFileChangesToTell(events, turnIndex);
                    ownerFileNote = workspaceFileChangesNote(changed.map((event: any) => ({ ...event.data, began: event.eventType === WORKSPACE_FILES_CHANGING_EVENT })), older);
                    if (ownerFileNote && !again) {
                        await catalog.recordEvents(input.sessionId, [{
                            eventType: WORKSPACE_FILES_NOTED_EVENT,
                            data: { fromSeq: from, throughSeq: Number((changed.at(-1) ?? events.at(-1))!.seq), turnIndex },
                        }], workerNodeId);
                    }
                } catch (error: any) {
                    activityCtx.traceInfo(`[runTurn] workspace file changes for ${input.sessionId}: ${error?.message ?? error}`);
                }
            }
            const notes: Array<{ content: string; source?: "provider" }> = [
                ...(notice ? [{ content: notice }] : []),
                ...defaultFolderNotices.map((content) => ({ content })),
                ...(ownerFileNote ? [{ content: ownerFileNote }] : []),
                ...providerWorkspaceNotices.map((content) => ({ content, source: "provider" as const })),
            ];
            if (notes.length > 0) {
                const added = notes.map((note) => note.content).join("\n\n");
                const split = splitSystemContextBlock(effectivePrompt);
                effectivePrompt = appendSystemContextBlock(split.prompt, split.note ? `${split.note}\n\n${added}` : added);
                if (catalog && (input.retryCount ?? 0) === 0) {
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent workspace-notice session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, notes.map((note) => ({
                            eventType: "system.message",
                            data: { content: note.content, workspaceNotice: true, ...(note.source ? { source: note.source } : {}) },
                        })), workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
            }
        }
        // Session workspaces: an earlier attempt of this turn may have left
        // half-made changes in the checkout. Two signals:
        //   retryCount > 0: the orchestration is retrying a failed turn.
        //   activeTurnIndex == this turn: the CMS row got this index just
        //     before an earlier attempt's model call, so that attempt ran
        //     and was lost (a worker crash redelivers the same input).
        // The row was read at the top of this activity, before this
        // attempt writes the index.
        const earlierAttempt = (input.retryCount ?? 0) > 0
            || (typeof catalogSessionRow?.activeTurnIndex === "number"
                && catalogSessionRow.activeTurnIndex === (input.turnIndex ?? 0));
        if ((runConfig as ManagedSessionConfig).workspaceAttach) {
            if (earlierAttempt) {
                const split = splitSystemContextBlock(effectivePrompt);
                effectivePrompt = appendSystemContextBlock(
                    split.prompt,
                    split.note ? `${split.note}\n\n${WORKSPACE_PARTIAL_CHANGES_NOTE}` : WORKSPACE_PARTIAL_CHANGES_NOTE,
                );
                if (catalog) {
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent workspace-partial-changes session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "system.message",
                            data: { content: WORKSPACE_PARTIAL_CHANGES_NOTE, workspacePartialChanges: true },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
            }
        }
        // Workflow agent states: this session's stored lineage. An
        // agent state's own child gets complete_workflow_node; every session in an agent state's subtree gets the ask_user
        // refusal and follows the effectiveLevel depth cap of 2 (first Workflow free, agent step +0), and in a test run's agent state's
        // subtree (design 05 agent mode real) its framework tool calls are intercepted. A session outside every agent state
        // gets none of these. A lineage or test scope that cannot be read fails the turn (it is retried): a session in an
        // agent state's subtree never runs a turn without its denial or, under a test, with live tools. Both are read before
        // the session is created or resumed: the model is declared complete_workflow_node from this turn's config
        // (session-manager), so the flag must be on it first; the turn's handlers alone are invisible to the model.
        const workflowLineage = (workflowRequestTurn || (input.turnIndex ?? 0) === 0) && catalog?.workflowStore
            ? await catalog.workflowStore().readWorkflowLineage(input.sessionId)
            : null;
        // Review DR2-001: a session whose row is deleted (its tombstone, read with this lineage) runs no model and no tool.
        // Its turn ends here, before the session is created or resumed, as the budget and workspace gates end one, and
        // queues the session's own delete (the command a delete sends to a running session), which its next drain applies.
        // So a session deleted before its first prompt started it (a Workflow agent session, or any other) never runs a
        // turn, whatever the Workflow's carried delete does meanwhile. Every turn of orchestration 1.0.83 reads the lineage.
        if (workflowLineage?.deleted === true) {
            const reason = "This session was deleted; this turn was not run.";
            // A restart of a system session ends its program itself and starts a new one with the same id. The command would reach
            // the new one, which must refuse it and would end as failed.
            const durable = workflowLineage.isSystem ? null : activityCtx.getClient?.() ?? null;
            if (durable) {
                await durable.enqueueEvent(`session-${input.sessionId}`, "messages", JSON.stringify({
                    type: "cmd", cmd: "delete", id: `deleted-session-turn:${input.sessionId}`, args: { reason },
                }));
            }
            activityCtx.traceInfo(`[runTurn] session=${input.sessionId} not run: the session is deleted`);
            return { type: "stopped", reason } as TurnResult;
        }
        // A turn queued for an agent step's session, or a session it started, before the deployment tightened its
        // step-kind policy (or before a restart onto a worker with the tighter policy) is checked against this worker's policy
        // here, before the session is created or resumed and before turn start: the model never runs. The refusal is not
        // retried; the orchestration fails the step's visit (execution_failed) so the Workflow does not wait on it.
        const stepAgentRoot = workflowLineage?.agentRoot;
        if (stepAgentRoot && sessionManager.workflowStepKinds) {
            const refused = await workflowStepKindRefusal(sessionManager.workflowStepKinds, catalog, stepAgentRoot.workflowSessionId,
                "agent", [stepAgentRoot.nodeExecutionId]);
            if (refused) {
                const execution = await Promise.resolve(catalog?.workflowStore?.().readNodeExecution?.(stepAgentRoot.nodeExecutionId)).catch(() => null);
                const state = execution?.nodeId ?? stepAgentRoot.nodeExecutionId;
                const words = (await workflowStepKindRefusal(sessionManager.workflowStepKinds, catalog, stepAgentRoot.workflowSessionId,
                    "agent", [state]))?.text ?? refused.text;
                throw new WorkflowStoreError(WORKFLOW_STEP_KIND_NOT_ALLOWED,
                    `${WORKFLOW_STEP_KIND_NOT_ALLOWED}: ${words} This turn was not run.`,
                    { kind: "agent", setting: refused.setting, nodeExecutionId: stepAgentRoot.nodeExecutionId, workflowSessionId: stepAgentRoot.workflowSessionId });
            }
        }
        const workflowAgentChild = workflowLineage?.agentRoot?.distance === 0;
        const workflowAgentTools = await applyWorkflowToolContext(runConfig, workflowLineage, catalog?.workflowStore?.());
        const pendingWorkflowToolCalls: Promise<void>[] = [];
        // A1 (Workflow Simplified, spec 14): a session inside a Workflow (an agent node's session or one of its sub-agents) is
        // declared no definition tools (spawn_workflow, update_workflow); the bridge below refuses them too.
        // FU-17: an agent state that limits its tools (`tools: none` or a list) limits its session and every session it starts to
        // them, read from the state's run's own revision before the session is created or resumed (the session manager offers
        // only those). A limit that cannot be read fails the turn (it is retried): such a session never runs a turn unlimited.
        // Workflows on demand (owner 2026-11-08T16:55Z): on a 1.0.83 turn a session has the Workflow tools and guidance only
        // when they are on in it (session-manager decides from its saved flag and these). A Workflow's message or request, a
        // person's saved definition (a pending note) or a coordinating session turns them on for good. A read that fails is no
        // trigger: the session stays off (review AS-07), and a later turn reads again. Whether the session owns a definition or a
        // Workflow is read only while they are off.
        if (workflowRequestTurn && catalog?.workflowStore) {
            const store = catalog.workflowStore();
            const isSystemManager = isSystemWorkflowManagerSession({
                sessionId: input.sessionId,
                agentIdentity: runConfig.agentIdentity,
                boundAgentName: runConfig.boundAgentName,
                agentId: catalogSessionRow?.agentId,
            });
            if (!isSystemManager) {
                const notes = await readSessionNotesOnce();
                const stashed = Array.isArray((input as any).stashedPrompts) ? (input as any).stashedPrompts.map((item: any) => String(item?.prompt ?? item ?? "")) : [];
                const updates = await promptsHaveUnmarkedWorkflowUpdate([effectivePrompt ?? "", ...stashed], store);
                const hasUnmarkedWorkflowRef = Boolean(
                    catalogSessionRow?.workflowRef && !systemWorkflowMarkerForDefinitionName(catalogSessionRow.workflowRef),
                );
                if (turnIntake !== null || updates || notes.text || hasUnmarkedWorkflowRef) {
                    (runConfig as ManagedSessionConfig).workflowContextTrigger = "lasting";
                }
                (runConfig as ManagedSessionConfig).workflowContextOwnsCheck = () => store.sessionDefinitions.hasWorkflows(input.sessionId);
            }
        }
        const workflowTestScope = workflowLineage?.agentRoot && catalog?.workflowStore
            ? await workflowTestAgentScope(catalog.workflowStore(), workflowLineage)
            : null;
        // The turn-to-visit fence (review RT-1..RT-3; design wfs-rt1-3-fence-design.md, accepted with the parent's decisions):
        // a turn of an agent state's session that continues works for one visit, its turn visit (store.readTurnVisit), read
        // right after the turn starts: a turn whose visit is decided does not run, only a Stop naming that visit stops it,
        // and its reminder and completion name only that visit. Null for every other session (session: new included).
        const workflowFenceStore = workflowAgentChild && catalog?.workflowStore ? catalog.workflowStore() : null;
        if (workflowFenceStore) memoryLossFence = { store: workflowFenceStore, visit: () => workflowTurnVisit };
        // Issue I1 (reviews R1-3, R2-1, R2-3, R3-1): whether the store has this turn's Workflow visit decided. The visit is the
        // one the turn is bound to: a continued session's turn visit (none when the turn has no visit), or a session: new
        // step's own visit (oneShotVisit). Null when the turn has no such visit. The read waits for a decision still in flight
        // (a completion whose COMMIT answer was lost), up to WORKFLOW_VISIT_READ_LOCK_MS; a read that fails throws (after the
        // store retries a transient failure).
        const oneShotVisit = (): string | null => {
            const root = workflowLineage?.agentRoot;
            return root && root.distance === 0
                && !workflowAgentSessionContinues({ nodeExecutionId: root.nodeExecutionId, childSessionId: input.sessionId })
                ? root.nodeExecutionId : null;
        };
        const storedTurnVisitDecided = async (): Promise<boolean | null> => {
            const visit = workflowTurnVisit?.nodeExecutionId ?? oneShotVisit();
            if (!workflowFenceStore || !visit) return null;
            const state = await cmsRetryCritical(`runTurn.visitDecided session=${input.sessionId}`,
                () => workflowFenceStore.readNodeStateAfterWriters(visit, WORKFLOW_VISIT_READ_LOCK_MS), (msg) => activityCtx.traceInfo(msg));
            return state !== null && state !== "pending";
        };
        // Conditional epoch init (runTurn2): create a brand-new SDK session
        // ONLY when the epoch's chain is empty (preamble "fresh"). A committed
        // grounding turn recovers via already-committed above; a non-empty
        // chain resumes — an unconditional reset would erase a committed
        // grounding turn on activity retry.
        //
        // An empty chain after turn 0 is no loss when an earlier turn on this
        // worker left a conversation that was created fresh and never saved
        // (a stopped turn; the preamble's uncommittedDiscard): this turn
        // starts a fresh conversation the same way, quietly. Without that
        // local evidence (a store that lost saved turns, an attempt of this
        // same turn, or another worker) the lossy replay below still runs.
        const emptyByDesign = lifecycleUncommittedDiscard && !input.epochStart && (input.turnIndex ?? 0) > 0;
        if (emptyByDesign) {
            trace(`session=${input.sessionId} turn ${input.turnIndex}: the discarded conversation never saved a turn; starting a fresh conversation`);
        }
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open
        const epochCreate = (input.epochStart === true && (!lifecycle || lifecyclePreambleFresh)) || emptyByDesign;
        try {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, OpenFail
            session = await sessionManager.getOrCreate(input.sessionId, runConfig, {
                turnIndex: input.turnIndex,
                transcriptEpoch: input.transcriptEpoch ?? 0,
                ...(epochCreate ? { epochStart: true } : {}),
                trace,
                lockHeld: true,
                ...(workflowAgentTools ? { workflowAgentTools } : {}),
            });
            activeSession = session;
        } catch (err: any) {
            const message = err?.message || String(err);
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, Recov
            if (isMissingSessionStateErrorMessage(message) || isLiveSessionLostErrorMessage(message)) {
                const detail = isMissingSessionStateErrorMessage(message)
                    ? stripMissingSessionStatePrefix(message)
                    : message;

                // ── Lifecycle store recovery BEFORE lossy replay ─────────
                // The store may hold a perfect committed snapshot (e.g. the
                // SDK refused to resume from locally damaged files). Restore
                // it and resume again.
                //
                // Issue 520: the lossy replay below runs on an empty
                // conversation, so it starts only when the recovery's probe
                // answered "nothing stored" (null). A probe or a download
                // that fails, and a second open that fails, are not that
                // answer: the attempt fails, the stored snapshot stays, and
                // the orchestration retries the turn under the same key.
                if (lifecycle) {
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Recov
                    const recoveredVersion = await attemptStoreRecovery(lifecycle).catch((storeRecoveryErr: any) => {
                        trace(
                            `session=${input.sessionId} snapshot-store recovery failed: ` +
                            `${storeRecoveryErr?.message ?? storeRecoveryErr}; failing the attempt ` +
                            "(no lossy replay while a snapshot may be stored)",
                        );
                        throw new Error(STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE, { cause: storeRecoveryErr });
                    });
                    if (recoveredVersion != null) {
                        trace(
                            `session=${input.sessionId} restored committed snapshot v${recoveredVersion} ` +
                            `after getOrCreate failure (${detail.slice(0, 120)}); retrying resume`,
                        );
                        try {
                            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Recov
                            session = await sessionManager.getOrCreate(input.sessionId, runConfig, {
                                turnIndex: input.turnIndex,
                                transcriptEpoch: input.transcriptEpoch ?? 0,
                                trace,
                                lockHeld: true,
                                ...(workflowAgentTools ? { workflowAgentTools } : {}),
                            });
                        } catch (resumeErr: any) {
                            // The activity's own catch handles these by type: keep the type.
                            if (resumeErr instanceof PackageToolBindingError
                                || resumeErr instanceof BoundAgentPackageUnavailableError
                                || isSessionLockAcquireTimeoutError(resumeErr)
                                || isToolsSandboxError(resumeErr)
                                || isToolsSandboxProviderError(resumeErr)) throw resumeErr;
                            trace(
                                `session=${input.sessionId} snapshot v${recoveredVersion} second open failed: ` +
                                `${resumeErr?.message ?? resumeErr}; failing the attempt with stored snapshot kept`,
                            );
                            throw new Error(STORED_SNAPSHOT_RESUME_FAILURE_MESSAGE, { cause: resumeErr });
                        }
                        activeSession = session;
                        lifecycleBaseVersion = recoveredVersion;
                        lifecycleRehydrated = true;
                    }
                }
                if (session) {
                    // Recovered losslessly — skip the lossy replay machinery.
                } else {
                trace(
                    `session=${input.sessionId} missing resumable state before turn ${input.turnIndex ?? "unknown"}; ` +
                    "starting lossy fresh-session replay",
                );
                lossyReplayed = true;
                await recordLossyHandoffEvent(
                    catalog,
                    input.sessionId,
                    workerNodeId,
                    {
                        cause: "missing_resumable_state_before_run_turn",
                        message: buildLossyReplayMessage(input.sessionId, detail),
                        detail,
                        error: message,
                        recoveryMode: "fresh_session_replay",
                        nextStep: "replay_pending_turn_with_recreated_copilot_session",
                        ...(input.turnIndex != null ? { iteration: input.turnIndex } : {}),
                    },
                    (failureMessage) => activityCtx.traceInfo(`[runTurn] ${failureMessage}`),
                );
                if (catalog) {
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent system.message-lossy-replay session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "system.message",
                            data: {
                                content:
                                    "The runtime is replaying this turn after a worker restart lost the live Copilot session state before durable dehydrate completed. " +
                                    "Some recent work may be missing or partially executed.",
                            },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
                try {
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Lossy
                    session = await measureLifecycle("hydration", () => sessionManager.getOrCreate(input.sessionId, runConfig, {
                        turnIndex: 0,
                        transcriptEpoch: input.transcriptEpoch ?? 0,
                        trace,
                        lockHeld: true,
                        ...(workflowAgentTools ? { workflowAgentTools } : {}),
                    }), () => "lossy_handoff");
                    activeSession = session;
                } catch (recoveryErr: any) {
                    if (isToolsSandboxProviderError(recoveryErr) || isToolsSandboxError(recoveryErr)) {
                        return await returnToolsSandboxRefusal(recoveryErr);
                    }
                    const recoveryMessage = recoveryErr?.message || String(recoveryErr);
                    const fatalMessage = isMissingSessionStateErrorMessage(recoveryMessage)
                        ? buildUnrecoverableSessionLossMessage(
                            input.sessionId,
                            stripMissingSessionStatePrefix(recoveryMessage),
                        )
                        : buildUnrecoverableSessionLossMessage(input.sessionId, recoveryMessage);
                    trace(`session=${input.sessionId} lossy replay session recreation failed error=${fatalMessage}`);
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla LossyFail
                    return await failForMissingState(fatalMessage);
                }
                effectivePrompt = mergePromptSections([LOSSY_SESSION_REPLAY_NOTICE, effectivePrompt]) || effectivePrompt;
                }
            } else if (isToolsSandboxError(err) && err.code.startsWith("WORKSPACE_")) {
                const retryAfterMs = typeof (err as any).retryAfterMs === "number" ? (err as any).retryAfterMs : undefined;
                return await refuseSandboxWorkspace({
                    code: err.code,
                    retryable: err.retryable,
                    message: err.message,
                    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                });
            } else if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
                return await returnToolsSandboxRefusal(err);
            } else {
                throw err;
            }
        }

        // ── Lifecycle p3: sentinel marks the dir as mid-mutation from here
        // until the post-turn commit clears it. Written after getOrCreate so
        // the turn-0 reset path cannot wipe it, before any body mutation.
        if (lifecycle) {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, Recov, Lossy
            writeTurnSentinel(
                path.join(sessionManager.getSessionStateDir(), input.sessionId),
                input.snapshot!.turnKey,
                // This turn's conversation was created fresh with nothing
                // saved; an unsaved end keeps that true for the next turn.
                { freshChain: lifecyclePreambleFresh && !lifecyclePreambleLossy && !lossyReplayed },
            );
            if (lifecycleRehydrated) {
                effectivePrompt = mergePromptSections([REHYDRATED_SESSION_NOTICE, effectivePrompt]) || effectivePrompt;
            }
        }

        const getInlineClient = async () => {
            if (inlineSdkClient) return inlineSdkClient;
            if (inlineSdkClientPromise) return await inlineSdkClientPromise;
            if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");
            inlineSdkClientPromise = (async () => {
                const isManagedTurn = catalogSessionRow?.toolsSandboxKind === "dedicated" || catalogSessionRow?.toolsSandboxKind === "shared";
                const startedClient = new PilotSwarmClient(internalClientConfig({ includeWorkspaceProvider: isManagedTurn }));
                // The turn's own client creates its sub-agents (spawn_agent) and agent sessions (create_agent_session), at the
                // latest version (1.0.83), as a person's new session starts.
                await startInternalClient(startedClient);
                inlineSdkClient = startedClient;
                return startedClient;
            })();
            try {
                return await inlineSdkClientPromise;
            } finally {
                inlineSdkClientPromise = null;
            }
        };

        // Every worker runs the full Workflow engine (owner decision 2026-11-08T15:30Z), so every turn's host does, a frozen
        // version's turn included (a session of the previous release, until its continue-as-new): the workflow tools take
        // request, agent and parallel states and the stop and test operations, and a publication pins its named agents: package agents at the registry's
        // exact revision, this worker's deployment and system agents by name (agent-resolver.ts).
        // Owner-bound sessions: the Workflow bridge reaches only Workflows of this session's own tree (fail closed). A regular session is
        // not checked here; its Workflow access rules are unchanged.
        const identityWorkflowTreeCheck = async (workflowId: unknown): Promise<void> => {
            if (session?.identityRestricted !== true) return;
            await checkSessionInteraction(catalog as any, input.sessionId, typeof workflowId === "string" && workflowId ? workflowId : "", { action: "Workflow access", workflow: true, kind: "input" });
        };
        const identityWorkflowRefusalPayload = (error: unknown): string => error instanceof IdentitySessionError
            ? JSON.stringify({ ok: false, error: { code: error.code, message: error.message } })
            : workflowToolErrorPayload(error);
        const workflowHost = async (): Promise<WorkflowToolHost> => {
            if (!catalog?.workflowStore) throw new Error("Workflow storage is unavailable on this worker.");
            const sdkClient = await getInlineClient();
            const sender = normalizeMessageSender("sender" in input ? input.sender : undefined);
            const words = input.config?.systemContextInPrompt ? splitSystemContextBlock(input.prompt).prompt : input.prompt;
            const approval = /^approve readmit (nx-[0-9a-f]{40})$/i.exec(words.trim());
            return {
                captureReadmission: () => sessionManager.captureWorkflowToolBinding(input.sessionId),
                ...(approval && sender?.kind === "user" && sender.provider && sender.subject ? {
                    ownerConfirmation: { provider: sender.provider, subject: sender.subject, pauseId: approval[1] },
                } : {}),
                catalog, store: catalog.workflowStore(), duroxideClient: sdkClient._getDuroxideClient(),
                readPackagePins: id => import("./workflow/package-pins.js").then(module => module.readWorkflowPackagePins(catalog, id)),
                // Stage 2.0: this worker's script setting gates script nodes at save and Start (scripts-gate.ts).
                scripts: sessionManager.workflowScriptsEnabled,
                sandboxScripts: createWorkflowSandboxScripts({ catalog, provider: id => sessionManager.getToolsSandboxRuntime()?.providers.get(id) }),
                stepKinds: sessionManager.workflowStepKinds,
                // Stage 2.3: packages' Workflow Definitions, for a session to attach and start.
                ...(packageWorkflowSource ? { packageWorkflows: packageWorkflowSource } : {}),
                // OF-S2-7: Agent and Decision choices use their separate current catalogs.
                checkAgentModel: sdkClient._workflowAgentModelCheck(),
                ...sdkClient._workflowDecisionAdmission(),
                describeAgentTools: (node, binding, caller, agent) => sessionManager.describeWorkflowAgentTools(node, binding, caller, agent),
                // The test operations only while workflow test mode is on (spec 16; off by default).
                testMode: workflowTestModeFromEnv(),
                resolveAgent: createWorkflowAgentResolver({
                    catalog,
                    deploymentAgents: () => ({ userAgents: [...(unpinnedAgents(userAgents) ?? [])], systemAgents: [...(systemAgents ?? [])] }),
                }),
            };
        };
        // Stage 2.3 (P4): the Workflow Definitions the bound agent names, and its package (bare names are that package's).
        const boundAgentWorkflows = async (boundName: string | null, packageId: string | null): Promise<{ packageName: string | null; refs: string[] }> => {
            if (!boundName) return { packageName: null, refs: [] };
            const colon = boundName.indexOf(":");
            const namespace = colon > 0 && !packageId ? boundName.slice(0, colon) : null;
            const bare = colon > 0 ? boundName.slice(colon + 1) : boundName;
            // The bound copy: by its package id when the binding names one; else the deployment's copy, else a package's
            // (a session created by agent name alone binds no package id).
            const named = (unpinnedAgents(userAgents) ?? []).filter((agent: any) => agent.name === bare
                && (namespace === null || agent.namespace === namespace)) as Array<{ namespace?: string; packageId?: string; workflows?: unknown }>;
            const loaded = packageId ? named.find(agent => agent.packageId === packageId)
                : named.find(agent => !agent.packageId) ?? named.find(agent => Boolean(agent.packageId));
            if (loaded) {
                const refs = Array.isArray(loaded.workflows) ? loaded.workflows.filter((ref): ref is string => typeof ref === "string") : [];
                return { packageName: loaded.packageId ? loaded.namespace ?? null : null, refs };
            }
            if (packageId && catalog) {
                const entry = (await catalog.getAgentPackagesInstallManifest()).find(item => item.packageId === packageId);
                if (entry) return { packageName: entry.name, refs: manifestAgentWorkflows(entry.manifest, bare) };
            }
            return { packageName: null, refs: [] };
        };
        // Stored-lineage inside-Workflow check (used for title-lock enforcement such as SESSION_TITLE_REFUSED).
        const insideWorkflow = async (): Promise<boolean> => {
            if (workflowLineage) return Boolean(workflowLineage.agentRoot);
            if (!catalog?.workflowStore) return false;
            return await sessionInsideWorkflow(catalog.workflowStore(), input.sessionId);
        };
        // The request and agent-state bridges need only the workflow store and a duroxide client to wake the
        // controller: on this worker's own provider, as notifyParent does, with no inline PilotSwarmClient (so no storeUrl).
        let workflowBridgeClient: WorkflowToolHost["duroxideClient"] | null = null;
        const workflowBridgeHost = async (): Promise<Pick<WorkflowToolHost, "store" | "duroxideClient">> => {
            if (!catalog?.workflowStore) throw new Error("Workflow storage is unavailable on this worker.");
            if (!provider) {
                const host = await workflowHost();
                return { store: host.store, duroxideClient: host.duroxideClient };
            }
            if (!workflowBridgeClient) {
                const { Client } = (await import("node:module")).createRequire(import.meta.url)("duroxide");
                workflowBridgeClient = new Client(provider) as WorkflowToolHost["duroxideClient"];
            }
            return { store: catalog.workflowStore(), duroxideClient: workflowBridgeClient };
        };

        const isAutonomousSystemTurn = () => {
            if (!SYSTEM_AGENT_IDS.has(runConfig.agentIdentity || "")) return false;
            if (input.bootstrap === true) return true;
            return /^\s*\[SYSTEM:/i.test(String(input.prompt ?? ""));
        };

        const sanitizeAutonomousSystemSessionFilters = <T extends { include_system?: boolean; owner_query?: string; owner_kind?: string }>(args?: T): T | undefined => {
            if (!args || !isAutonomousSystemTurn()) return args;
            if (!args.owner_query && !args.owner_kind) return args;
            const sanitized = { ...args };
            delete sanitized.owner_query;
            delete sanitized.owner_kind;
            return sanitized;
        };

        const isReadOnlyTuner = () => runConfig.agentIdentity === "agent-tuner";

        // The one shared resolver — FQN parsing (`__shared:` works here too),
        // package privacy, and the caller's own-copy shadowing included. The
        // previous inline copy had none of that: it could hand another user's
        // private agent to this session and could not address the shared copy
        // of a shadowed name.
        const getCallerOwnerKeyInline = () => resolveCallerAgentOwnerKey(catalog, input.sessionId);
        const resolveAgentConfigInline = (agentName: string) =>
            resolveAgentDefinitionForCaller({
                agentName,
                userAgents: unpinnedAgents(userAgents),
                systemAgents,
                getCallerOwnerKey: getCallerOwnerKeyInline,
            });

        const childReadLimit = createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY);
        let inFlightDirectChildRows: Promise<RawDirectChildEntry[]> | null = null;
        let inFlightDirectChildren: Promise<DirectChildSessionEntry[]> | null = null;
        const inFlightManagedChildren = new Map<string, Promise<DirectChildSessionEntry>>();

        const loadDirectChildRowsCoalesced = (sdkClient?: PilotSwarmClient): Promise<RawDirectChildEntry[]> => {
            if (inFlightDirectChildRows) return inFlightDirectChildRows;
            let pending!: Promise<RawDirectChildEntry[]>;
            pending = (async () => {
                try {
                    const client = sdkClient ?? await getInlineClient();
                    return await loadDirectChildRows(client, input.sessionId);
                } finally {
                    if (inFlightDirectChildRows === pending) inFlightDirectChildRows = null;
                }
            })();
            inFlightDirectChildRows = pending;
            return pending;
        };

        const loadDirectChildSessions = (): Promise<DirectChildSessionEntry[]> => {
            if (inFlightDirectChildren) return inFlightDirectChildren;
            let pending!: Promise<DirectChildSessionEntry[]>;
            pending = (async () => {
                try {
                    const sdkClient = await getInlineClient();
                    return await loadDirectChildSessionsWithClient(
                        sdkClient,
                        input.sessionId,
                        catalog,
                        false,
                        childReadLimit,
                        () => loadDirectChildRowsCoalesced(sdkClient),
                    );
                } finally {
                    if (inFlightDirectChildren === pending) inFlightDirectChildren = null;
                }
            })();
            inFlightDirectChildren = pending;
            return pending;
        };

        const formatKnownChildOrchIds = (entries: readonly RawDirectChildEntry[]): string =>
            entries
                .filter((entry) => !(entry.fromCatalog ? entry.row.isSystem : entry.info.isSystem))
                .map((entry) => `session-${entry.fromCatalog ? entry.row.sessionId : entry.info.sessionId}`)
                .join(", ") || "none";

        const resolveManagedChild = async (
            agentId: string,
            opts?: { includeLiveStatus?: boolean },
        ): Promise<DirectChildSessionEntry> => {
            const targetSessionId = agentId.startsWith("session-") ? agentId.slice("session-".length) : agentId;
            const targetOrchId = `session-${targetSessionId}`;
            const includeLiveStatus = opts?.includeLiveStatus === true;
            const cacheKey = `${includeLiveStatus ? "live" : "row"}:${targetSessionId}`;
            const existing = inFlightManagedChildren.get(cacheKey);
            if (existing) return await existing;

            const pending = (async (): Promise<DirectChildSessionEntry> => {
                const sdkClient = await getInlineClient();
                const clientCatalog = getClientCatalog(sdkClient);
                if (clientCatalog && typeof clientCatalog.getSession === "function") {
                    const row = await childReadLimit(() => clientCatalog.getSession(targetSessionId));
                    if (!row || row.deletedAt != null || isWorkflowTestBench(row) || row.parentSessionId !== input.sessionId) {
                        const entries = await loadDirectChildRowsCoalesced(sdkClient);
                        throw new Error(
                            `agent "${targetOrchId}" not found. Known agents: ${formatKnownChildOrchIds(entries)}`,
                        );
                    }
                    if (row.isSystem) {
                        throw new Error(`agent "${targetOrchId}" is a worker-managed system agent and is not a controllable spawned sub-agent`);
                    }
                    if (!includeLiveStatus) {
                        return directChildEntryFromRow(row);
                    }
                    const enriched = await childReadLimit(() =>
                        enrichDirectChildEntry(sdkClient, { fromCatalog: true, row }, catalog, false, false),
                    );
                    if (enriched.isSystem) {
                        throw new Error(`agent "${targetOrchId}" is a worker-managed system agent and is not a controllable spawned sub-agent`);
                    }
                    return enriched;
                }
                const children = await loadDirectChildSessions();
                const child = children.find(entry => entry.orchId === targetOrchId);
                if (!child) {
                    throw new Error(
                        `agent "${targetOrchId}" not found. Known agents: ${children.filter(entry => !entry.isSystem).map(entry => entry.orchId).join(", ") || "none"}`,
                    );
                }
                if (child.isSystem) {
                    throw new Error(`agent "${targetOrchId}" is a worker-managed system agent and is not a controllable spawned sub-agent`);
                }
                return child;
            })();
            inFlightManagedChildren.set(cacheKey, pending);
            try {
                return await pending;
            } finally {
                if (inFlightManagedChildren.get(cacheKey) === pending) {
                    inFlightManagedChildren.delete(cacheKey);
                }
            }
        };

        /**
         * Workflow agent states (R12; on a 1.0.83 turn, a workflow request
         * turn): a session in the subtree of an agent state whose
         * controlling parent agent is this session (recorded when the state
         * was admitted), which this session may message although it is not its
         * child. Null for any other session.
         */
        const resolveWorkflowDescendant = async (agentId: string) => {
            if (!workflowRequestTurn || !catalog?.workflowStore) return null;
            const sessionId = agentId.startsWith("session-") ? agentId.slice("session-".length) : agentId;
            const lineage = await catalog.workflowStore().readWorkflowLineage(sessionId).catch(() => null);
            if (!lineage?.agentRoot || lineage.agentRoot.controllingSessionId !== input.sessionId) return null;
            return { orchId: `session-${sessionId}`, sessionId, sessionKind: "agent", isSystem: false, workflowDescendant: true as const };
        };

        /**
         * Parent controls of a child's running turn: this agent is the
         * control's sender, with this session's owner as the viewer, as the
         * Web API does for a person. sessions.steering is always on, so the
         * management client passes steeringAllowed=true.
         */
        const parentControlCaller = async (): Promise<import("./types.js").TurnControlCaller> => {
            const owner = catalog
                ? await resolveEffectiveSpawnOwner((id) => catalog!.getSession(id), input.sessionId).catch(() => null)
                : null;
            return {
                sender: {
                    kind: "agent",
                    sessionId: input.sessionId,
                    display: catalogSessionRow?.title || runConfig.agentIdentity || "Parent agent",
                },
                viewer: { principal: owner ? { provider: owner.provider, subject: owner.subject } : null, isAdmin: false },
            };
        };
        const withManagementClient = async <T>(fn: (client: PilotSwarmManagementClient) => Promise<T>): Promise<T> => {
            if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmManagementClient");
            const isManagedTurn = catalogSessionRow?.toolsSandboxKind === "dedicated" || catalogSessionRow?.toolsSandboxKind === "shared";
            const client = new PilotSwarmManagementClient(internalClientConfig({ includeWorkspaceProvider: isManagedTurn }));
            try {
                await client.start();
                return await fn(client);
            } finally {
                await client.stop().catch(() => {});
            }
        };

        /**
         * Is the manager session's owner allowed to drive `targetSessionId`
         * as its user?
         *
         * Owner-or-admin, deliberately narrower than "can read". Visibility
         * includes sessions shared WITH you, and being allowed to watch a run
         * is not the same as being allowed to type into it. The decision uses
         * the same role predicate the portal and the viewer spine use, so a
         * demotion lands here too — it is never a name that grants.
         */
        const canDriveSession = async (
            targetSessionId: string,
            opts?: { refuseSystem?: boolean },
        ): Promise<{ ok: true } | { ok: false; reason: string }> => {
            if (!catalog) return { ok: false, reason: "no session catalog on this worker" };
            // An identity session is reached only from its own tree; no admin bypass, and a
            // catalog that cannot report identities refuses (fail closed).
            try {
                await checkSessionInteraction(catalog as any, input.sessionId, targetSessionId, { action: "Session control", failClosed: true, kind: "control" });
            } catch (error) {
                return { ok: false, reason: (error as Error).message };
            }
            const target = await catalog.getSession(targetSessionId).catch(() => null);
            const callerSession = await catalog.getSession(input.sessionId).catch(() => null);
            const me = await resolveEffectiveSpawnOwner(
                (id) => catalog!.getSession(id),
                input.sessionId,
            ).catch(() => null);

            let isAdmin = false;
            if (me?.provider && me?.subject && typeof (catalog as any).getUserRole === "function") {
                try {
                    const observation = await (catalog as any).getUserRole(me);
                    isAdmin = evaluateRoleObservation(observation, { principal: me }).isAdmin;
                } catch {
                    isAdmin = false;   // a read failure is not evidence of privilege
                }
            }

            // The rule itself lives in agent-manager-tools as a pure function
            // so it can be tested directly; this half is only the IO.
            return decideSessionControl({
                target: target as any,
                targetIdLabel: targetSessionId.slice(0, 8),
                caller: me,
                callerIsAdmin: isAdmin,
                adminScope: callerSession?.isSystem ? "unrestricted" : loadAdminScope(),
                refuseSystem: opts?.refuseSystem,
            });
        };

        // Review S4/S5 (#376): the bridge's effectful tools check, before each external step, that the turn that called
        // them and this activity attempt are still open (control-bridge-fence.ts). The check is synchronous: it reads two
        // flags and never waits. Covered: spawn_agent, create_agent_session, message_agent, message_agent_session,
        // manage_agent_session, send_session_message, reply_session_message, regenerate_agent, complete_agent,
        // cancel_agent, delete_agent, stop_agent_turn, set_session_model, regenerate_context, the check_agents memo, and
        // the canvas writes (draw, update, show, canvas_kv put/delete, publish_canvas_app). Not covered: reads; the
        // Workflow tools, whose writes go through the Workflow store and its run admission, which have their own formal
        // models (a follow-up); and set_session_workspace's check, which only attaches folders on this worker.
        const bridgeStep = (tool: string, step: string): void => {
            try {
                assertControlBridgeOpen(tool, step, controlBridgeClosed);
            } catch (error) {
                traceWarn(`[runTurn] session=${input.sessionId}: ${(error as Error).message}`);
                throw error;
            }
        };
        const controlToolBridge = {
            /**
             * Session workspaces: the attach and the path check behind the
             * agent's set_session_workspace, run on this worker with the same
             * code as the turn preamble, at the revision the change would get.
             */
            checkWorkspace: async (args: { workspace: import("./types.js").SessionWorkspace; extras?: string[]; skipWorkingFolder?: boolean }) => (catalog && !(await sandboxKindDecidedForFolders(input.sessionId, catalogSessionRow, catalog, sessionManager)))
                ? { ok: false as const, code: "WORKSPACE_UNAVAILABLE", message: UNDECIDED_SANDBOX_KIND_MESSAGE }
                : checkWorkspaceHere({
                sessionId: input.sessionId,
                rootSessionId: catalogSessionRow?.rootSessionId ?? input.sessionId,
                workspace: args.workspace,
                revision: (input.workspaceRevision ?? 0) + 1,
                workerNodeId: workerNodeId ?? os.hostname(),
                turnIndex: input.turnIndex ?? 0,
                ...(await managedAttachContext(input.sessionId, catalogSessionRow)),
            }, {
                ...(args.extras ? { extras: args.extras } : {}),
                ...(args.skipWorkingFolder ? { skipWorkingFolder: true } : {}),
            }),
            createSignalWebhook: (
                catalog?.webhooks
                && ["1", "true", "yes", "on"].includes(String(process.env.PILOTSWARM_WEBHOOKS_ENABLED ?? "").toLowerCase())
            ) ? async (args: {
                signal_name: string;
                label?: string;
                expires_in_seconds?: number;
                max_uses?: number;
                wake?: boolean;
            }) => {
                const owner = catalogSessionRow?.owner
                    ? {
                        provider: catalogSessionRow.owner.provider,
                        subject: catalogSessionRow.owner.subject,
                        ...(catalogSessionRow.owner.displayName ? { displayName: catalogSessionRow.owner.displayName } : {}),
                        ...(catalogSessionRow.owner.email ? { email: catalogSessionRow.owner.email } : {}),
                    }
                    : { provider: "session", subject: input.sessionId };
                const minted = await catalog.webhooks!.createSignalEndpoint(
                    { principal: owner, isAdmin: false },
                    {
                        sessionId: input.sessionId,
                        signalName: args.signal_name,
                        label: args.label,
                        expiresInSeconds: args.expires_in_seconds,
                        maxUses: args.max_uses,
                        wake: args.wake,
                        publicOrigin: process.env.PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN || null,
                    },
                );
                return JSON.stringify({
                    endpoint_id: minted.endpointId,
                    signal_name: minted.signalName,
                    url: minted.url,
                    expires_at: minted.expiresAt,
                    max_uses: minted.maxUses,
                    wake: minted.wake,
                    note: "The capability URL is shown once and is not stored in plaintext or transcripts.",
                });
            } : undefined,
            /**
             * Send a message to a session AS ITS USER.
             *
             * The message lands in the target's chat as a user turn, which is
             * what makes the Agent Manager able to actually drive a
             * verification run rather than only watch one. Distinct from
             * `send_session_message`, which is an auditable cross-session
             * REQUEST envelope, and from `message_agent`, which only reaches
             * your own children.
             *
             * Gated on owner-or-admin (see canDriveSession) — typing into
             * someone else's session is a write, not a read.
             */
            messageAgentSession: async (args: { session_id: string; message: string }) => {
                try {
                    const targetId = String(args.session_id || "").trim();
                    const message = String(args.message ?? "");
                    if (!targetId) return "Error: session_id is required.";
                    if (!message.trim()) return "Error: message must not be empty.";

                    const verdict = await canDriveSession(targetId);
                    if (!verdict.ok) {
                        return `[SYSTEM: message_agent_session refused — ${verdict.reason}. Nothing was sent.]`;
                    }

                    const target = await catalog!.getSession(targetId).catch(() => null);
                    const sdkClient = await getInlineClient();
                    const targetOrchId = `session-${targetId}`;
                    await assertTargetOrchestrationSupported(
                        (sdkClient as any)._getDuroxideClient(),
                        targetOrchId,
                        targetId,
                        "message_agent_session",
                    );
                    if (target && ["failed", "terminated"].includes(String(target.state))) {
                        return `[SYSTEM: message_agent_session failed — session ${targetId.slice(0, 8)} is ${target.state} and cannot accept messages.]`;
                    }
                    bridgeStep("message_agent_session", "queueing the message");
                    // FU-9: an agent's words, from this session, never merged with a person's.
                    await enqueueGuardedSessionEvent({
                        markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                        instanceId: targetOrchId,
                        sessionId: targetId,
                        send: () => (sdkClient as any)._getDuroxideClient().enqueueEvent(
                            targetOrchId,
                            "messages",
                            JSON.stringify({ prompt: message, sender: agentSender(input.sessionId, `agent ${input.sessionId.slice(0, 8)}`) }),
                        ),
                    });
                    return `[SYSTEM: delivered to ${targetId} as a user message. `
                        + `It runs on its own schedule — read_session_info / read_agent_events to see what it did.]`;
                } catch (error: any) {
                    return `[SYSTEM: message_agent_session failed — ${error?.message || String(error)}]`;
                }
            },

            /**
             * complete / cancel / delete a session the caller is entitled to.
             *
             * The existing complete_agent / cancel_agent / delete_agent tools
             * resolve through `resolveManagedChild`, so they only ever reach
             * the caller's OWN children — a manager could create a top-level
             * test session and then had no way to clean it up. Same authority
             * rule as messaging (owner-or-admin), plus a hard refusal on
             * system sessions for every principal.
             *
             * The command shapes mirror the sub-agent tools exactly (`done`,
             * `cancel`, `delete`), so a session ends the same way regardless
             * of which surface asked.
             */
            manageAgentSession: async (args: { session_id: string; action: string; reason?: string }) => {
                try {
                    const targetId = String(args.session_id || "").trim();
                    const action = String(args.action || "").trim().toLowerCase();
                    if (!targetId) return "Error: session_id is required.";
                    if (!["complete", "cancel", "delete"].includes(action)) {
                        return `Error: action must be one of complete, cancel, delete (got "${action}").`;
                    }
                    if (targetId === input.sessionId) {
                        return `[SYSTEM: manage_agent_session refused — that is THIS session. Ending your own session from inside a turn is not supported; finish the turn instead.]`;
                    }

                    const verdict = await canDriveSession(targetId, { refuseSystem: true });
                    if (!verdict.ok) {
                        return `[SYSTEM: manage_agent_session refused — ${verdict.reason}. Nothing was changed.]`;
                    }

                    const target = await catalog!.getSession(targetId).catch(() => null);
                    const sdkClient = await getInlineClient();
                    const targetOrchId = `session-${targetId}`;
                    const targetVersion = await readTargetOrchestrationVersion(sdkClient._getDuroxideClient(), targetOrchId);
                    const targetRetired = isRetiredSessionOrchestrationVersion(targetVersion);
                    const reason = args.reason ?? `${action} requested by agent-manager`;

                    if (action === "delete") {
                        // A terminal or retired session has no supported live
                        // orchestration to ask, so the row is removed directly.
                        if (targetRetired || (target && ["completed", "failed", "cancelled", "terminated"].includes(String(target.state)))) {
                            bridgeStep("manage_agent_session", "deleting the session");
                            await sdkClient.deleteSession(targetId, { identityAccess: { sessionId: input.sessionId } });
                            return `[SYSTEM: session ${targetId.slice(0, 8)} was already ${targetRetired ? `retired (${targetVersion})` : target!.state} and has been deleted. Reason: ${reason}]`;
                        }
                        const deleteCommand = { type: "cmd", cmd: "delete", id: `delete-mgr-${Date.now()}`, args: { reason } };
                        // S7-DX2 follow-up: a workflow is deleted in its store at once; any other session gets the command queued.
                        bridgeStep("manage_agent_session", "applying the delete");
                        if (!await operatorCommandApplied(sdkClient, targetId, deleteCommand)) {
                            bridgeStep("manage_agent_session", "queueing the delete");
                            await enqueueGuardedSessionEvent({
                                markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                                instanceId: targetOrchId,
                                sessionId: targetId,
                                send: () => sdkClient._getDuroxideClient().enqueueEvent(targetOrchId, "messages", JSON.stringify(deleteCommand)),
                            });
                        }
                        return `[SYSTEM: graceful deletion requested for ${targetId}. It cancels its descendants first, then deletes itself. Poll read_session_info to confirm. Reason: ${reason}]`;
                    }

                    if (targetRetired) {
                        throw retiredSessionOrchestrationError(targetVersion!, {
                            sessionId: targetId,
                            operation: `manage_agent_session:${action}`,
                        });
                    }
                    const cmd = action === "complete" ? "done" : "cancel";
                    const command = { type: "cmd", cmd, id: `${cmd}-mgr-${Date.now()}`, args: { reason } };
                    // S7-DX2 follow-up: a workflow's active run ends in its store at once; the command is then queued only when
                    // its controller is to finish it (any other session gets it queued as before).
                    bridgeStep("manage_agent_session", `applying the ${action}`);
                    if (!await operatorCommandApplied(sdkClient, targetId, command)) {
                        // G1 residual: the end is marked on the session before its command is queued (session-end-mark.ts).
                        // The mark and its command are one step for the fence, so it never leaves a mark without its command.
                        bridgeStep("manage_agent_session", `queueing the ${action}`);
                        await enqueueGuardedSessionEvent({
                            markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                            instanceId: targetOrchId,
                            sessionId: targetId,
                            beforeSend: async () => {
                                if (catalog) await recordSessionEndRequested(catalog, targetId, command, input.sessionId);
                            },
                            send: () => sdkClient._getDuroxideClient().enqueueEvent(targetOrchId, "messages", JSON.stringify(command)),
                        });
                    }
                    return `[SYSTEM: ${action} requested for ${targetId}. It settles on its own schedule — poll read_session_info to confirm. Reason: ${reason}]`;
                } catch (error: any) {
                    return `[SYSTEM: manage_agent_session failed — ${error?.message || String(error)}]`;
                }
            },

            /**
             * spawn_workflow: save (and, with start, start) a Workflow as a
             * CHILD of this session. Runs inline in the runTurn activity and
             * does not end the turn. See workflow/spawn.ts.
             */
            spawnWorkflow: async (args: SpawnWorkflowToolArgs, call?: { toolCallId?: string }) => spawnWorkflowFromTool(args, call, {
                parentSessionId: input.sessionId,
                nestingLevel: input.nestingLevel ?? 0,
                enabled: () => sessionManager.workflowScriptsEnabled,
                resolveOwner: async () => catalog
                    ? resolveEffectiveSpawnOwner((id) => catalog!.getSession(id), input.sessionId)
                    : null,
                captureToolBinding: () => sessionManager.captureWorkflowToolBinding(input.sessionId),
                captureWorkspace: () => sessionManager.captureWorkflowWorkspace(input.sessionId),
                workflowHost,
            }),

            /**
             * update_workflow / read_workflow: the calling session is the host-stamped actor. A host that cannot be made (its
             * store unreachable, for example) answers as the tool's own refusals do, with a code and the reason (batch 7, n-3),
             * never as a failed tool call.
             */
            updateWorkflow: async (args: Record<string, unknown>) => {
                try { await identityWorkflowTreeCheck(args.workflow_id); } catch (error) { return identityWorkflowRefusalPayload(error); }
                let host: WorkflowToolHost;
                try { host = await workflowHost(); } catch (error) { return workflowToolErrorPayload(error); }
                return updateWorkflowFromTool(args, { callerSessionId: input.sessionId, host });
            },
            /**
             * Stage 2.1 / Issue #570 (Option A): workflow_definition, this session's own definitions (definition-tool.ts).
             */
            workflowDefinition: async (args: Record<string, unknown>, call?: { toolCallId?: string; workspaceInherited?: boolean }) => {
                // A save's scripts gate from its YAML alone, before the host is made (e02ec6f8 run); a start's is decided on the
                // stored revision it starts, before its binding is captured (session-definitions.ts).
                if (args.operation === "save") {
                    try { requireWorkflowScriptsInYaml(sessionManager.workflowScriptsEnabled, args.yaml, "save"); } catch (error) { return workflowToolErrorPayload(error); }
                }
                let host: WorkflowToolHost;
                try { host = await workflowHost(); } catch (error) { return workflowToolErrorPayload(error); }
                const owner = catalog ? await resolveEffectiveSpawnOwner((id) => catalog!.getSession(id), input.sessionId).catch(() => null) : null;
                return workflowDefinitionFromTool(args, {
                    callerSessionId: input.sessionId, host, toolCallId: call?.toolCallId ?? null, owner, nestingLevel: input.nestingLevel ?? 0,
                    // FB-008: a capture that fails is not swallowed here. A Start of a revision with script states is refused
                    // (session-definitions.ts startToolBinding); a test runs without the grant, its calls answered by fixtures.
                    binding: () => sessionManager.captureWorkflowToolBinding(input.sessionId),
                    workspace: () => sessionManager.captureWorkflowWorkspace(input.sessionId),
                    workspaceInherited: call?.workspaceInherited === true,
                    // Stage 2.3 (P4): the bound agent's workflows list, from the agent this worker loaded (its package, by id),
                    // else from the agent registry's manifest of that package.
                    agentWorkflows: () => boundAgentWorkflows(runConfig.boundAgentName ?? null, runConfig.boundAgentPackageId ?? null),
                });
            },
            readWorkflow: async (args: Record<string, unknown>) => {
                try { await identityWorkflowTreeCheck(args.workflow_id); } catch (error) { return identityWorkflowRefusalPayload(error); }
                let host: WorkflowToolHost;
                try { host = await workflowHost(); } catch (error) { return workflowToolErrorPayload(error); }
                return readWorkflowFromTool(args, { callerSessionId: input.sessionId, host });
            },
            /** send_workflow_input: the calling session is the host-stamped sender. */
            sendWorkflowInput: async (args: Record<string, unknown>) => {
                try { await identityWorkflowTreeCheck(args.workflow_id); } catch (error) { return identityWorkflowRefusalPayload(error); }
                let host: WorkflowToolHost;
                try { host = await workflowHost(); } catch (error) { return workflowToolErrorPayload(error); }
                return sendWorkflowInputFromTool(args, { callerSessionId: input.sessionId, host });
            },
            /** respond_session_request (request states): the calling session is the host-stamped responder. */
            ...(workflowRequestTurn ? {
                respondSessionRequest: async (args: Record<string, unknown>) => {
                    // Re-check S-SF-F3: a host that cannot be made is the tool's coded answer, never the error's own text.
                    let host: Awaited<ReturnType<typeof workflowBridgeHost>>;
                    try { host = await workflowBridgeHost(); } catch (error) { return workflowRespondFailure(error); }
                    if (session?.identityRestricted === true) {
                        // Owner-bound sessions: only a request of a Workflow in this session's own tree (an unreadable request is refused).
                        try {
                            const requestId = typeof args.request_id === "string" ? args.request_id : "";
                            const request = requestId ? await (host.store as any).readRequest?.(requestId) : null;
                            await identityWorkflowTreeCheck(request?.workflowSessionId);
                        } catch (error) { return identityWorkflowRefusalPayload(error); }
                    }
                    return respondSessionRequestFromTool(args, {
                        callerSessionId: input.sessionId, store: host.store,
                        dispatcher: new WorkflowResponseWakeDispatcher(host.store, host.duroxideClient),
                    });
                },
            } : {}),
            /** Workflow agent states: a session in an agent state's subtree gets the ask_user refusal (R14). */
            ...(workflowLineage?.agentRoot ? { workflowAgentSubtree: true } : {}),
            ...(workflowAgentChild && workflowFenceStore ? {
                workflowScheduleDeadline: async () => {
                    const executionId = workflowTurnVisit ? workflowTurnVisit.nodeExecutionId : workflowLineage?.agentRoot?.nodeExecutionId;
                    if (!executionId) throw new Error("This Workflow turn has no captured visit for scheduling.");
                    const invocation = await workflowFenceStore.readAgentInvocation(executionId);
                    if (!invocation || invocation.childSessionId !== input.sessionId) {
                        throw new Error("This Workflow turn's scheduling visit could not be read.");
                    }
                    return { deadlineAt: invocation.deadlineAt.toISOString() };
                },
            } : {}),
            /**
             * Real-agent test runs (design 05 agent mode real): a session in a test run's agent state's subtree runs
             * no framework tool; each call is recorded for the test's parent, or a fixture, to answer (test-agent-tools.ts).
             */
            ...(workflowTestScope ? {
                workflowTestToolCall: async (tool: string, args: Record<string, unknown>) => {
                    const host = await workflowBridgeHost();
                    return await workflowTestAgentToolCall({
                        store: host.store,
                        authorizeNotice: (workflowSessionId, parentSessionId) => authorizeWorkflowTestNotice(
                            id => catalog!.getSession(id), workflowSessionId, parentSessionId),
                        notice: async (parentSessionId, prompt, clientMessageId) => {
                            const parentOrchId = `session-${parentSessionId}`;
                            await enqueueGuardedSessionEvent({
                                markerReader: host.store,
                                instanceId: parentOrchId,
                                sessionId: parentSessionId,
                                beforeSend: () => assertTargetOrchestrationSupported(host.duroxideClient, parentOrchId, parentSessionId, "workflowTestNotice"),
                                send: () => host.duroxideClient.enqueueEvent(parentOrchId, "messages",
                                    JSON.stringify({ prompt, sender: { kind: "system", display: "workflow test" }, clientMessageIds: [clientMessageId] })),
                            });
                        },
                    }, workflowTestScope, input.sessionId)(tool, args);
                },
            } : {}),
            /** A workflow request turn's tool surface: the workflow tools' descriptions match what their host takes (R26). */
            ...(workflowRequestTurn ? { workflowMilestone: true } : {}),
            /** complete_workflow_node (agent states): the calling session is the host-stamped child of the state. */
            ...(workflowAgentChild ? {
                completeWorkflowNode: async (args: Record<string, unknown>) => {
                    // Adversarial review R2-RT-3: a host that cannot be made is the tool's coded answer, never the error's own text.
                    let host: Awaited<ReturnType<typeof workflowBridgeHost>>;
                    try { host = await workflowBridgeHost(); } catch (error) { return workflowCompletionFailure(error); }
                    await Promise.all(pendingWorkflowToolCalls);
                    return completeWorkflowNodeFromTool(args, { callerSessionId: input.sessionId, store: host.store, client: host.duroxideClient,
                        onDecided: () => { session.decideWorkflowVisit(); noteVisitDecided(session); },
                        visitDecided: storedTurnVisitDecided,
                        // A continued session's turn completes only the visit whose prompt it received (RT-3); a turn with none
                        // (null) completes none (D1).
                        ...(session.activeSandboxTurnId?.() ? { sandboxTurnId: session.activeSandboxTurnId()! } : {}),
                        ...(workflowTurnVisit ? { turnVisit: workflowTurnVisit.nodeExecutionId } : {}) });
                },
                childWorkflows: async (args: Record<string, unknown>) => {
                    if (!catalog) return workflowToolErrorPayload(new Error("Workflow session catalog is unavailable."));
                    const host = await workflowBridgeHost();
                    return childWorkflowsFromTool(args, {
                        callerWorkflowSessionId: workflowLineage!.agentRoot!.workflowSessionId,
                        host: { ...host, catalog },
                    });
                },
            } : {}),

            /**
             * Create a TOP-LEVEL session — the Agent Manager's test loop (§7).
             *
             * `spawn_agent` can only ever produce a child, so a manager could
             * not verify a published agent the way a user actually runs it:
             * as a root session, with no parent transcript above it and no
             * sub-agent preamble injected into its system message. Those
             * differences are exactly what a verification run needs to be free
             * of, which is why this is a separate capability rather than a
             * flag on spawn.
             *
             * IDEMPOTENCY. This runs inline inside the `runTurn` activity, so
             * a turn that crashes after the create and is retried would
             * otherwise create a SECOND root session — and unlike a child, a
             * stray root is not reaped with its parent. The session id is
             * therefore derived deterministically from (manager session,
             * agent, key), and an existing live session with that id is
             * reused rather than duplicated. This is the same trick
             * spawnChildSession already uses for deterministic system
             * children.
             */
            createAgentSession: async (args: {
                agent_name: string;
                prompt?: string;
                title?: string;
                model?: string;
                reasoning_effort?: import("./model-providers.js").ReasoningEffort;
                test_of?: string;
                key?: string;
                toolsSandbox?: import("./tools-sandbox.js").ToolsSandboxSelection;
            }) => {
                try {
                    const agentName = String(args.agent_name || "").trim();
                    if (!agentName) return "Error: agent_name is required.";

                    const agentDef = await resolveAgentConfigInline(agentName);
                    if (!agentDef) {
                        return `[SYSTEM: create_agent_session failed — agent "${agentName}" not found. Use list_agent_packages / ps_list_agents to see what is installed.]`;
                    }
                    // A worker-managed system agent is not a thing a user can
                    // run either, so it is not a valid verification target.
                    if (agentDef.system && agentDef.creatable === false) {
                        return `[SYSTEM: create_agent_session failed — "${agentName}" is a worker-managed system agent and cannot be created as a top-level session.]`;
                    }
                    if (args.model && !args.model.includes(":")) {
                        return `[SYSTEM: create_agent_session failed — model "${args.model}" is not allowed. Call list_available_models and use an exact provider:model value.]`;
                    }

                    // Owned by the MANAGER SESSION'S OWNER, never by "whoever
                    // the model named" — the same rule the viewer spine uses.
                    // An admin's manager therefore creates test sessions owned
                    // by the admin, not silently owned by the package's owner.
                    // A lineage that cannot be read, or a parent that is not there, refuses: never an ownerless default.
                    const owner = catalog
                        ? await resolveEffectiveSpawnOwner(
                            (id) => catalog!.getSession(id),
                            input.sessionId,
                        )
                        : null;

                    const slug = `agent-session:${agentName}:${String(args.key || "default")}`;
                    const newSessionId = systemChildAgentUUID(input.sessionId, slug);

                    if (catalog) {
                        const existing = await catalog.getSession(newSessionId).catch(() => null);
                        if (existing && !["completed", "failed", "terminated"].includes(existing.state)) {
                            return `[SYSTEM: create_agent_session reused the existing live session ${newSessionId} for ${agentName} (key="${String(args.key || "default")}"). Pass a different key to create another.]`;
                        }
                    }

                    const sdkClient = await getInlineClient();
                    const normalizedModel = args.model
                        ? await sessionManager.normalizeModelRefForSession(
                            input.sessionId, args.model, { requireQualified: true },
                        )
                        : undefined;

                    // No parentSessionId and nestingLevel 0 — that IS what
                    // makes this a root. The sub-agent preamble that
                    // spawnAgent builds is deliberately NOT applied.
                    bridgeStep("create_agent_session", "creating the session");
                    // The new session can have a sandbox although this one has none: its folders are chosen now.
                    const wp = safeWorkspaceProvider();
                    if (wp) (sdkClient as any).config.workspaceProvider = wp;
                    const created = await sdkClient.createSession({
                        sessionId: newSessionId,
                        nestingLevel: 0,
                        ...(normalizedModel ? { model: normalizedModel } : {}),
                        ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}),
                        boundAgentName: !agentDef.packageId && agentDef.namespace ? `${agentDef.namespace}:${agentDef.name}` : agentDef.name,
                        ...(agentDef.packageId ? { boundAgentPackageId: agentDef.packageId } : {}),
                        ...(!agentDef.packageId ? { boundAgentSource: "deployment" as const } : {}),
                        namedAgentToolAdditions: [],
                        promptLayering: { kind: "app-agent" as const },
                        ...(agentDef.tools ? { toolNames: agentDef.tools } : {}),
                        agentId: agentDef.id ?? agentDef.name,
                        ...(args.toolsSandbox !== undefined ? { toolsSandbox: args.toolsSandbox } : {}),
                        ...(owner ? { owner } : {}),
                        identityBindContext: { surface: "worker", route: "agent", agentName: agentDef.name },
                    });

                    if (catalog) {
                        const meta: Record<string, any> = {
                            agentId: agentDef.id ?? agentDef.name,
                            title: typeof args.title === "string" && args.title.trim()
                                ? args.title.trim()
                                : `${agentDef.title || agentName}: ${newSessionId.slice(0, 8)}`,
                        };
                        if (agentDef.splash) meta.splash = agentDef.splash;
                        if (agentDef.splashMobile) meta.splashMobile = agentDef.splashMobile;
                        // `testOf` is what lets the sweeper reap verification
                        // sessions instead of leaving them to accumulate as
                        // ordinary top-level rows in the user's list.
                        if (args.test_of) meta.metadata = { testOf: String(args.test_of) };
                        bridgeStep("create_agent_session", "naming the session");
                        await cmsRetryBestEffort(
                            `createAgentSession.updateSession meta session=${newSessionId}`,
                            () => catalog!.updateSession(newSessionId, meta),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }

                    const bootstrap = typeof args.prompt === "string" && args.prompt.trim()
                        ? args.prompt.trim()
                        : (agentDef.initialPrompt || `You are the ${agentDef.name} agent. Begin your work.`);
                    // Stamp who actually wrote this. It goes onto the queue as a
                    // user-role prompt, and an unstamped user-role message is
                    // rendered from the READER's perspective — so the new
                    // session's transcript opened with the agent's own
                    // instructions under "You:", which no person had typed.
                    // `kind: "agent"` when a manager supplied the opening line,
                    // `kind: "system"` when it is the agent definition's own.
                    const bootstrapFromManager = typeof args.prompt === "string" && args.prompt.trim().length > 0;
                    bridgeStep("create_agent_session", "sending the opening prompt");
                    await created.send(bootstrap, {
                        ...bootstrapTurnOptions(agentDef.initialRequiredTool),
                        sender: bootstrapFromManager
                            ? { kind: "agent", sessionId: input.sessionId, display: `${runConfig.agentIdentity || "agent"} · opening message` }
                            : { kind: "system", display: `${agentName} kickoff` },
                    });

                    return `[SYSTEM: created top-level session ${newSessionId} running "${agentName}"`
                        + `${args.test_of ? ` (testOf: ${args.test_of})` : ""}. `
                        + `It is a ROOT session owned by this session's owner — it is not your child, so it will not report back to you. `
                        + `Watch it with read_session_info / read_agent_events on ${newSessionId}.]`;
                } catch (error: any) {
                    if (isToolsSandboxCodedError(error, args.toolsSandbox !== undefined)) {
                        return JSON.stringify(formatToolsSandboxError(error));
                    }
                    return `[SYSTEM: create_agent_session failed — ${error?.message || String(error)}]`;
                }
            },

            spawnAgent: async (args: {
                agent_name?: string;
                task?: string;
                model?: string;
                reasoning_effort?: import("./model-providers.js").ReasoningEffort;
                context_tier?: import("./model-providers.js").ContextTier;
                system_message?: string;
                tool_names?: string[];
                grant?: import("./tool-grant.js").CapabilityToolGrant;
                tools?: import("./tool-grant.js").ToolCeiling;
                title?: string;
                lock_title?: boolean;
                contract?: Record<string, unknown>;
                workspace?: import("./types.js").SessionWorkspaceSelection;
                workspaceInherited?: boolean;
            }) => {
                let createdChildSessionId: string | undefined;
                try {
                    if (toolCompositionTurn && Object.hasOwn(args, "tool_names")
                        && (Object.hasOwn(args, "grant") || Object.hasOwn(args, "tools"))) {
                        return "Error: deprecated tool_names cannot be combined with grant or tools.";
                    }
                    if (args.lock_title !== undefined && typeof args.lock_title !== "boolean") {
                        return "[SYSTEM: spawn_agent failed: lock_title must be a boolean.]";
                    }
                    if (Object.hasOwn(args, "required_tool") || Object.hasOwn(args, "requiredTool")) {
                        return `[SYSTEM: spawn_agent failed — required_tool is no longer supported by spawn_agent. Use ps_list_agents to find a suitable named agent, then pass its exact agent_name and your assignment in task.]`;
                    }
                    if (args.lock_title === true && !catalog) {
                        return "[SYSTEM: spawn_agent failed: session title storage is unavailable.]";
                    }
                    // I9 depth rule: nothing goes past level 2; first Workflow is free; an agent step is at its Workflow's level.
                    const { childNestingLevel, maxNestingLevel } = spawnNesting(input.nestingLevel ?? 0, MAX_NESTING_LEVEL, workflowLineage);
                    if (childNestingLevel > maxNestingLevel) {
                        const callerLevel = workflowLineage === null ? (input.nestingLevel ?? 0) : workflowLineage.level;
                        const insideWorkflow = Boolean(workflowLineage?.agentRoot || workflowLineage?.hasWorkflow);
                        return spawnNestingRefusal(callerLevel, maxNestingLevel, insideWorkflow);
                    }

                    // S2RT-F3 / issue 515: the shared budget's own count (every sub-agent that has not ended, idle ones included,
                    // and active Workflows), as Start counts it; the creation below counts it again under the session's lock.
                    const admission = await spawnAgentAdmission({ parentSessionId: input.sessionId, max: MAX_SUB_AGENTS,
                        countBudgetChildren: catalog?.countBudgetChildren ? id => catalog.countBudgetChildren!(id) : null,
                        directChildren: loadDirectChildSessions });
                    if (admission.refusal) return admission.refusal;

                    let agentTask = args.task || "";
                    let agentSystemMessage = args.system_message;
                    let agentToolNames = args.tool_names;
                    let agentModel = args.model;
                    let agentReasoningEffort = args.reasoning_effort;
                    let agentIsSystem = false;
                    const explicitAgentTitle = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
                    let agentTitle: string | undefined = explicitAgentTitle;
                    let agentTitleIsExplicit = Boolean(explicitAgentTitle);
                    let agentId: string | undefined;
                    let agentSplash: string | undefined;
                    let agentSplashMobile: string | undefined;
                    let bootstrapRequiredTool: string | undefined;
                    let boundAgentName: string | undefined;
                    let boundAgentPackageId: string | undefined;
                    let promptLayeringKind: "app-agent" | "app-system-agent" | "pilotswarm-system-agent" | undefined;
                    let resolvedAgentName = args.agent_name;
                    const applyAgentDef = (agentDef: any) => {
                        agentTask = args.task || agentDef.initialPrompt || `You are the ${agentDef.name} agent. Begin your work.`;
                        agentSystemMessage = undefined;
                        // Match durable spawning: no parent package tools when
                        // the selected definition declares no extra tools.
                        agentToolNames = agentDef.tools ?? [];
                        agentIsSystem = agentDef.system ?? false;
                        if (!agentTitleIsExplicit) agentTitle = agentDef.title;
                        agentId = agentDef.id ?? agentDef.name;
                        agentSplash = agentDef.splash;
                        agentSplashMobile = agentDef.splashMobile;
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

                    let agentDef: ResolvedAgentDefinition | null = null;
                    if (resolvedAgentName) {
                        agentDef = await resolveAgentConfigInline(resolvedAgentName);
                        if (!agentDef) {
                            return `[SYSTEM: spawn_agent failed — agent "${resolvedAgentName}" not found. Use ps_list_agents to see available agents.]`;
                        }
                    }
                    if (agentDef) {
                        if (agentDef.system && agentDef.creatable === false) {
                            return `[SYSTEM: spawn_agent failed — agent "${resolvedAgentName}" is a worker-managed system agent and cannot be spawned from a session. ` +
                                `If it is missing, the workers likely need to be restarted.]`;
                        }
                        if (args.tool_names !== undefined) {
                            return `[SYSTEM: spawn_agent failed — tool_names cannot override a bound named-agent definition. Use a custom task without agent_name, or remove tool_names.]`;
                        }
                        if (args.system_message !== undefined) {
                            return `[SYSTEM: spawn_agent failed — system_message cannot override a bound named-agent definition. Put the bounded assignment in task instead.]`;
                        }
                        // The named definition owns its startup requirement.
                        applyAgentDef(agentDef);
                    }
                    if (args.lock_title === true && !agentTitle) {
                        return "[SYSTEM: spawn_agent failed: lock_title=true requires a title or a named agent with a default title.]";
                    }

                    // Spawned children inherit the parent lineage's EFFECTIVE
                    // owner instead of any system flag: the nearest owned
                    // ancestor's user, or — when the lineage is system (system
                    // sessions are ownerless by design) — the concrete SYSTEM
                    // user principal. Owning the child by the System user lets
                    // it resolve the admin-stored System GitHub Copilot key
                    // through the ordinary per-owner credential path while
                    // staying a normal, deletable, manageable session
                    // (deliberately NOT is_system — that flag blocks deletion
                    // and pins it into the system tree). Read via the
                    // authoritative CMS rows, not in-memory flags, so it
                    // survives worker restarts.
                    let inheritedOwner: import("./cms.js").UserPrincipal | null = null;
                    let spawnedParentLifetimeId: string | null = null;
                    if (catalog) {
                        // A lineage that cannot be read, or a parent that is not there, refuses the spawn: never ownerless.
                        inheritedOwner = await resolveEffectiveSpawnOwner(
                            async (id) => {
                                const row = await catalog!.getSession(id);
                                if (id === input.sessionId && typeof row?.lifetimeId === "string" && row.lifetimeId.length > 0) {
                                    spawnedParentLifetimeId = row.lifetimeId;
                                }
                                return row;
                            },
                            input.sessionId,
                        );
                    }

                    if (agentModel && !agentModel.includes(":")) {
                        return `[SYSTEM: spawn_agent failed — model "${agentModel}" is not allowed. ` +
                            `When overriding a sub-agent model, first call list_available_models and then use the exact provider:model value from that list. ` +
                            `If you are unsure, omit model so the sub-agent inherits your current model.]`;
                    }
                    // A root-only agent never runs as anyone's child; the worker refuses it again at bind.
                    if (agentDef?.rootOnly === true) {
                        return `[SYSTEM: spawn_agent failed — AGENT_ROOT_ONLY: the agent ${resolvedAgentName} runs only as a top-level session. No child was created.]`;
                    }
                    // A named child in an owner-bound tree inherits owner-bound sessions: the same eligibility check as a root create.
                    if (agentDef) {
                        try {
                            await sessionManager.assertRunAsMeChildAgent(input.sessionId, agentDef);
                        } catch (error: any) {
                            if (error?.code === "IDENTITY_SESSION_DENIED") return `[SYSTEM: spawn_agent failed — ${error.message} No child was created.]`;
                            throw error;
                        }
                    }
                    const composition = toolCompositionTurn
                        ? await sessionManager.captureSpawnTools(input.sessionId, input.config, args.grant, args.tools, agentDef,
                            args.tool_names !== undefined) : null;

                    // Session workspaces: a record is checked here, on the
                    // parent's worker, so a bad folder fails at spawn and not
                    // on the child's first turn. The child id is assigned
                    // first because the provider attaches per session.
                    let childSessionIdForWorkspace: string | undefined;
                    if (args.workspace && args.workspace !== "none") {
                        childSessionIdForWorkspace = randomUUID();
                        // The check below attaches without the sandbox tag:
                        // an unread parent row is not taken as a Worker parent.
                        if (catalog && !(await sandboxKindDecidedForFolders(input.sessionId, catalogSessionRow, catalog, sessionManager))) {
                            return `[SYSTEM: spawn_agent failed — WORKSPACE_UNAVAILABLE: ${UNDECIDED_SANDBOX_KIND_MESSAGE}.]`;
                        }
                        if (catalogSessionRow?.toolsSandboxKind === "dedicated" || catalogSessionRow?.toolsSandboxKind === "shared") {
                            const refused = await refuseManagedHomeSubFolder(sessionManager.getWorkspaceProvider(), {
                                sessionId: childSessionIdForWorkspace, owner: catalogSessionRow.owner,
                            }, workspaceFolderRefs(args.workspace));
                            if (refused) return `[SYSTEM: spawn_agent failed — ${refused.code}: ${refused.message}]`;
                        }
                        const checked = await checkWorkspaceForSpawn(sessionManager.getWorkspaceProvider(), {
                            sessionId: childSessionIdForWorkspace,
                            rootSessionId: catalogSessionRow?.rootSessionId ?? input.sessionId,
                            workspace: args.workspace,
                            revision: 1,
                            workerNodeId: workerNodeId ?? os.hostname(),
                            turnIndex: 0,
                        });
                        if (!checked.ok) {
                            return `[SYSTEM: spawn_agent failed — ${checked.code}: ${checked.message}]`;
                        }
                    }

                    // v1.0.49: same-name duplicate spawns are allowed. The
                    // global MAX_SUB_AGENTS cap and per-spawn nesting limit
                    // still apply. The parent is responsible for closing
                    // each instance with complete_agent / cancel_agent /
                    // delete_agent when it no longer needs the child.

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
                    } = input.config;
                    // A session moved off a deleted provider (CMS 0111): the child inherits the
                    // moved model, not the orchestration's copy. A chosen model still wins below.
                    const movedParentModel = await movedParentChildModel(catalogSessionRow, catalog?.providers, inheritedOwner) ?? {};
                    let childConfig: SerializableSessionConfig = {
                        ...parentConfig,
                        ...movedParentModel,
                        ...(boundAgentName ? { systemMessage: undefined } : {}),
                        ...(agentModel ? { model: agentModel } : {}),
                        ...(agentReasoningEffort ? { reasoningEffort: agentReasoningEffort } : {}),
                        ...(args.context_tier !== undefined ? { contextTier: args.context_tier } : {}),
                        ...(agentSystemMessage ? { systemMessage: agentSystemMessage } : {}),
                        ...(boundAgentName ? { boundAgentName } : {}),
                        ...(boundAgentPackageId ? { boundAgentPackageId } : {}),
                        ...(boundAgentName && !boundAgentPackageId ? { boundAgentSource: "deployment" as const } : {}),
                        detachedPackageToolPolicy: boundAgentName || args.tool_names?.length ? "reject" : "drop",
                        ...(promptLayeringKind ? { promptLayering: { kind: promptLayeringKind } } : {}),
                        ...(agentToolNames ? { toolNames: agentToolNames } : {}),
                        ...(args.contract ? { childContract: args.contract } : {}),
                        ...(composition ?? {}),
                    };
                    childConfig = applySessionWorkspaceSelection(childConfig, args.workspace, args.workspaceInherited === true);

                    const parentSystemMsg = typeof childConfig.systemMessage === "string"
                        ? childConfig.systemMessage
                        : (childConfig.systemMessage as any)?.content ?? "";
                    const canSpawnMore = childNestingLevel < maxNestingLevel;
                    const subAgentPreamble =
                        `[SUB-AGENT CONTEXT]\n` +
                        `You are a sub-agent spawned by a parent session (ID: session-${input.sessionId}).\n` +
                        `Your nesting level: ${childNestingLevel} (max: ${maxNestingLevel}).\n` +
                        `Your task: "${agentTask.slice(0, 500)}"\n\n` +
                        `Instructions:\n` +
                        `- Focus exclusively on your assigned task. You are autonomous — do NOT ask the user for input. ` +
                        `If it is ambiguous whether the task should become a long-running recurring workflow, report that ambiguity back to the parent instead of guessing.\n` +
                        `- Your final response is automatically forwarded to the parent. Be thorough but concise — the parent synthesizes results from multiple agents. When your task is complete, provide a clear summary of your findings.\n` +
                        `- If the task implies ongoing monitoring or follow-through, keep yourself alive until the goal is complete: for ANY waiting or scheduling use the \`wait\`, \`wait_on_worker\`, \`cron\`, or \`cron_at\` tools — never setTimeout/sleep, and never poll inside one turn.\n` +
                        `- Prefer using \`store_fact\` for larger structured context handoffs across your session lineage; pass fact keys or \`read_facts\` pointers in messages/prompts instead of pasting large context blobs.\n` +
                        ((runConfig as ManagedSessionConfig).workflowInsideWorkflow === true
                            ? `- FILESYSTEM ISOLATION: worker-local scratch files do NOT share a filesystem between pods. Attached durable workspace folders are shared: follow the Workflow's inherited workspace, coordinate edits, and allow only one writer when Git HEAD, index or stash can overlap. Use artifacts for worker-local transfers.\n`
                            : `- FILESYSTEM ISOLATION: parent, siblings, and sub-agents run on separate worker pods and do NOT share a filesystem — the artifact store is the only shared byte channel (\`write_artifact({fromFile})\` → \`read_artifact({toFile})\`; never inline file bytes through messages). Include returned artifact:// links in your response.\n`) +
                        `- Model overrides: call list_available_models first and use only an exact provider:model value it returns.\n` +
                        `- Worker-managed system agents are not valid spawn targets; if one is missing, report that the workers likely need to be restarted.\n` +
                        (canSpawnMore
                            ? `- If your parent task explicitly asks for sub-agents or fan-out, delegate within runtime limits (${maxNestingLevel - childNestingLevel} nesting level(s) remaining); otherwise use judgment and avoid unnecessary fan-out. ` +
                              `After spawning, finish the turn normally and let qualifying child updates wake you according to contract.wakeOn. ` +
                              `Do not schedule wait or cron solely to poll check_agents; use wait_for_agents only when you need an explicit synchronization barrier.\n`
                            : `- You CANNOT spawn sub-agents — you are at the maximum nesting depth. Handle everything directly.\n`);
                    childConfig.systemMessage = subAgentPreamble + (parentSystemMsg ? "\n\n" + parentSystemMsg : "");

                    const sdkClient = await getInlineClient();
                    const normalizedModel = childConfig.model
                        ? await sessionManager.normalizeModelRefForSession(
                            input.sessionId,
                            childConfig.model,
                            { requireQualified: Boolean(agentModel) },
                        )
                        : undefined;
                    if (normalizedModel) {
                        childConfig.model = normalizedModel;
                        const resolvedModel = await sessionManager.resolveModelSwitchConfigForSession(
                            input.sessionId,
                            normalizedModel,
                            agentReasoningEffort,
                            args.context_tier,
                        );
                        if (resolvedModel.reasoningEffort !== undefined) {
                            childConfig.reasoningEffort = resolvedModel.reasoningEffort ?? undefined;
                        }
                        if (resolvedModel.contextTier !== undefined) {
                            childConfig.contextTier = resolvedModel.contextTier ?? undefined;
                        }
                    }

                    bridgeStep("spawn_agent", "creating the child session");
                    const inheritedSandbox = typeof sessionManager.resolveChildToolsSandboxForSpawn === "function"
                        ? await sessionManager.resolveChildToolsSandboxForSpawn(input.sessionId, {
                            childOwner: inheritedOwner ?? null,
                            ...(spawnedParentLifetimeId ? { parentLifetimeId: spawnedParentLifetimeId } : {}),
                        })
                        : {};
                    if (inheritedSandbox.toolsSandbox?.kind === "dedicated") {
                        if (!childConfig.workspace && childConfig.workspaceDefaults === undefined) {
                            const parentResolvedDefaults = (runConfig as ManagedSessionConfig).resolvedWorkspaceDefaults
                                ?? (runConfig as ManagedSessionConfig).workspaceAttach?.capturedDefaults;
                            if (parentResolvedDefaults) {
                                childConfig.workspaceDefaults = structuredClone(parentResolvedDefaults);
                            }
                        }
                    }
                    const childSessionPayload = {
                        ...(childSessionIdForWorkspace ? { sessionId: childSessionIdForWorkspace } : {}),
                        parentSessionId: input.sessionId,
                        identityAccess: { sessionId: input.sessionId },
                        nestingLevel: childNestingLevel,
                        // S2RT-F3: the budget is counted again, atomically with the creation (child-budget.ts).
                        ...spawnAgentCreationBudget(agentIsSystem, MAX_SUB_AGENTS),
                        ...childModelCreationOptions(childConfig),
                        ...(childConfig.workspace ? { workspace: childConfig.workspace } : {}),
                        ...(childConfig.workspaceDefaults !== undefined ? { workspaceDefaults: childConfig.workspaceDefaults } : {}),
                        ...(childConfig.workingDirectory ? { workingDirectory: childConfig.workingDirectory } : {}),
                        systemMessage: childConfig.systemMessage,
                        boundAgentName: childConfig.boundAgentName,
                        boundAgentPackageId: childConfig.boundAgentPackageId,
                        boundAgentSource: childConfig.boundAgentSource,
                        detachedPackageToolPolicy: childConfig.detachedPackageToolPolicy,
                        promptLayering: childConfig.promptLayering,
                        toolNames: childConfig.toolNames,
                        ...(childConfig.toolGrant ? { toolGrant: childConfig.toolGrant } : {}),
                        ...(childConfig.toolCeiling ? { toolCeiling: childConfig.toolCeiling } : {}),
                        waitThreshold: childConfig.waitThreshold,
                        agentId,
                        // Explicit owner takes the cms_set_session_owner path
                        // (lazily registering the user row); when null, the CMS
                        // falls back to copying the direct parent's owner row.
                        ...(inheritedOwner ? { owner: inheritedOwner } : {}),
                    };
                    const childSession = inheritedSandbox.toolsSandbox
                        ? await sdkClient._createSessionWithToolsSandbox({
                            ...childSessionPayload,
                            toolsSandbox: inheritedSandbox.toolsSandbox,
                            resolvedToolsSandboxProfile: inheritedSandbox.resolvedToolsSandboxProfile,
                        })
                        : await sdkClient.createSession(childSessionPayload);
                    createdChildSessionId = childSession.sessionId;

                    if (catalog) {
                        if (composition?.toolGrant) await catalog.recordEvents(input.sessionId, [{
                            eventType: "session.tools_granted", data: {
                                childSessionId: childSession.sessionId, agent: agentDef?.name ?? null,
                                tools: composition.toolGrant.tools, sources: composition.toolGrant.toolSources,
                                packages: composition.toolGrant.packagePins, owner: composition.toolGrant.owner,
                            },
                        }]);
                        const meta: Record<string, any> = {};
                        if (agentTitle) {
                            meta.title = (agentTitleIsExplicit || agentIsSystem)
                                ? agentTitle
                                : `${agentTitle}: ${childSession.sessionId.slice(0, 8)}`;
                            if (args.lock_title !== undefined) {
                                const prefix = !agentIsSystem ? agentDef?.title : undefined;
                                meta.title = buildStoredSessionTitle(
                                    { agentId, title: prefix ? `${prefix}: ${childSession.sessionId.slice(0, 8)}` : meta.title },
                                    meta.title,
                                    prefix ? [prefix] : [],
                                );
                            }
                        }
                        if (args.lock_title !== undefined) meta.titleLocked = args.lock_title;
                        if (agentId) meta.agentId = agentId;
                        if (agentSplash) meta.splash = agentSplash;
                        if (agentSplashMobile) meta.splashMobile = agentSplashMobile;
                        if (Object.keys(meta).length > 0) {
                            // A requested lock must be durable before the child's
                            // first prompt can trigger title summarization.
                            const capturedMeta = meta;
                            bridgeStep("spawn_agent", "naming the child session");
                            await (args.lock_title === true ? cmsRetryCritical : cmsRetryBestEffort)(
                                `runTurn.spawn.updateSession meta session=${childSession.sessionId}`,
                                () => catalog!.updateSession(childSession.sessionId, capturedMeta),
                                (msg) => activityCtx.traceInfo(msg),
                            );
                        }

                        const contractJson = buildContractJson(args.contract, input.sessionId, childSession.sessionId);
                        if (contractJson) {
                            bridgeStep("spawn_agent", "recording the child's contract");
                            await cmsRetryCritical(
                                `runTurn.spawn.upsertChildOutcome contract child=${childSession.sessionId}`,
                                () => catalog!.upsertChildOutcome({
                                    childSessionId: childSession.sessionId,
                                    parentSessionId: input.sessionId,
                                    contractJson,
                                }),
                                (msg) => activityCtx.traceInfo(msg),
                            );
                        }
                    }

                    // Stamped: a spawned child's opening task is written by
                    // THIS agent, not by whoever later reads the child's
                    // transcript. Unstamped it renders as their own "You:".
                    bridgeStep("spawn_agent", "sending the child its task");
                    await childSession.send(agentTask, {
                        ...bootstrapTurnOptions(bootstrapRequiredTool),
                        sender: { kind: "agent", sessionId: input.sessionId, display: `${runConfig.agentIdentity || "agent"} · task` },
                    });

                    if (catalog) {
                        await cmsRetryBestEffort(
                            `runTurn.spawn.recordEvent agent_spawned session=${input.sessionId}`,
                            () => catalog!.recordEvents(input.sessionId, [{
                                eventType: "session.agent_spawned",
                                data: { childSessionId: childSession.sessionId, agentId: agentId || undefined, task: agentTask.slice(0, 500) },
                            }], workerNodeId),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }

                    const childOrchId = `session-${childSession.sessionId}`;
                    return `[SYSTEM: Sub-agent spawned successfully.\n` +
                        `  Agent ID: ${childOrchId}\n` +
                        `  ${resolvedAgentName ? `Agent: ${resolvedAgentName}\n  ` : ``}Task: "${agentTask.slice(0, 200)}"\n` +
                        `  The agent is now running autonomously. Continue your work in this SAME turn and keep following the user's remaining steps. ` +
                        `Do NOT stop just because the child started. If your plan says to pause, call wait or wait_for_agents explicitly. ` +
                        `You can also use check_agents to poll status, ` +
                        `or message_agent to send instructions.]`;
                } catch (err: any) {
                    if (err?.code === "CHILD_LIMIT" && !createdChildSessionId) {
                        return `[SYSTEM: spawn_agent failed — ${err.message}]`;
                    }
                    return `[SYSTEM: spawn_agent failed: ${err?.message || String(err)}${createdChildSessionId
                        ? ` Child session ${createdChildSessionId} already exists; do not repeat this spawn. Rename it in the portal, then use message_agent with the original task, or use delete_agent before retrying.` : ""}]`;
                }
            },
            setSessionModel: async (args: {
                model?: string;
                title?: string;
                reasoning_effort?: import("./model-providers.js").ReasoningEffort | null;
                context_tier?: import("./model-providers.js").ContextTier | null;
            }) => {
                const requestedModel = String(args.model || "").trim();
                const failure = (message: string) => requestedModel
                    ? `[SYSTEM: set_session_model failed: ${message}]`
                    : `Error: ${message}`;
                let titleUpdated = false;
                try {
                    if (args.model !== undefined && !requestedModel) return failure("model must not be empty.");
                    if (!requestedModel && args.title === undefined) return failure("at least one of model or title is required.");
                    if (!requestedModel && args.reasoning_effort !== undefined) return failure("reasoning_effort requires model.");
                    if (!requestedModel && args.context_tier !== undefined) return failure("context_tier requires model.");
                    let titleUpdate: { title?: string; titleLocked: boolean } | undefined;
                    if (args.title !== undefined) {
                        if (typeof args.title !== "string" || (args.title !== "" && !args.title.trim())) {
                            return failure("title must be nonempty text, or exactly an empty string to unlock.");
                        }
                        if (!catalog) return failure("session title storage is unavailable.");
                        const row = await cmsRetryCritical(
                            `runTurn.setSessionTitle.getSession session=${input.sessionId}`,
                            () => catalog.getSession(input.sessionId),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                        if (!row) return failure("session no longer exists.");
                        if (row.isSystem) return failure("SESSION_TITLE_REFUSED: system sessions cannot rename themselves.");
                        if (row.sessionKind === "workflow" || await insideWorkflow()) {
                            return failure("SESSION_TITLE_REFUSED: Workflow sessions and their agent children cannot rename themselves.");
                        }
                        if (args.title === "") {
                            titleUpdate = { titleLocked: false };
                        } else {
                            const agentDef = row.agentId ? await resolveAgentConfigInline(row.agentId) : null;
                            const agentTitles = agentDef?.title ? [agentDef.title] : [];
                            const prefix = getNamedAgentTitlePrefix(row, agentTitles) ?? agentDef?.title;
                            if (row.agentId && !prefix) return failure("named-agent title prefix is unavailable; the title was not changed.");
                            const title = buildStoredSessionTitle(
                                prefix ? { ...row, title: `${prefix}: ${row.title || ""}` } : row,
                                args.title,
                                agentTitles,
                            );
                            if (!title) return failure("title must not be empty.");
                            titleUpdate = { title, titleLocked: true };
                        }
                    }
                    if (requestedModel && !storeUrl) return failure("no storeUrl is configured.");
                    const resolved = requestedModel ? await sessionManager.resolveModelSwitchConfigForSession(
                        input.sessionId,
                        requestedModel,
                        "reasoning_effort" in args ? args.reasoning_effort ?? null : undefined,
                        "context_tier" in args ? args.context_tier ?? null : undefined,
                    ) : undefined;
                    if (titleUpdate) {
                        bridgeStep("set_session_model", "saving the title");
                        await cmsRetryCritical(
                            `runTurn.setSessionTitle.updateSession session=${input.sessionId}`,
                            () => catalog!.updateSession(input.sessionId, titleUpdate!),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                        titleUpdated = true;
                    }
                    if (!resolved) return args.title === "" ? "Session title unlocked; its text is unchanged." : "Session title updated and locked.";

                    const sdkClient = new PilotSwarmClient(internalClientConfig());
                    try {
                        await startInternalClient(sdkClient);
                        bridgeStep("set_session_model", "queueing the model switch");
                        await (sdkClient as any).duroxideClient.enqueueEvent(
                            `session-${input.sessionId}`,
                            "messages",
                            JSON.stringify({
                                type: "cmd",
                                cmd: "set_model",
                                id: `set-model-tool-${randomUUID()}`,
                                args: {
                                    model: resolved.model,
                                    ...(resolved.reasoningEffort !== undefined ? { reasoningEffort: resolved.reasoningEffort } : {}),
                                    ...(resolved.contextTier !== undefined ? { contextTier: resolved.contextTier } : {}),
                                    source: "tool",
                                },
                            }),
                        );
                    } finally {
                        await sdkClient.stop().catch(() => {});
                    }

                    const effortText = resolved.reasoningEffort ? `:${resolved.reasoningEffort}` : "";
                    return `[SYSTEM: Model switch accepted. Stop this turn now; the runtime will automatically continue on ${resolved.model}${effortText}.]`;
                } catch (err: any) {
                    return failure(`${err?.message || String(err)}${titleUpdated ? " The title change was saved." : ""}`);
                }
            },
            regenerateContext: async (args: { handoff?: string; instructions?: string }) => {
                try {
                    if (!storeUrl) return "[SYSTEM: regenerate_context failed: no storeUrl is configured.]";
                    const sdkClient = new PilotSwarmClient(internalClientConfig());
                    try {
                        await startInternalClient(sdkClient);
                        bridgeStep("regenerate_context", "queueing the regeneration");
                        await (sdkClient as any).duroxideClient.enqueueEvent(
                            `session-${input.sessionId}`,
                            "messages",
                            JSON.stringify({
                                type: "cmd",
                                cmd: "regenerate",
                                id: `regenerate-tool-${randomUUID()}`,
                                args: {
                                    ...(args.handoff ? { handoff: String(args.handoff).slice(0, 4_000) } : {}),
                                    ...(args.instructions ? { instructions: String(args.instructions).slice(0, 4_000) } : {}),
                                    source: "tool",
                                },
                                // Owner-gate evidence: the runTurn activity input's
                                // authoritative sender, stamped server-side — the
                                // cmd handler refuses non-owner turns on shared
                                // sessions. Never an LLM-supplied value.
                                ...((input as any).sender ? { sender: (input as any).sender } : {}),
                            }),
                        );
                    } finally {
                        await sdkClient.stop().catch(() => {});
                    }
                    return "[SYSTEM: Regeneration accepted. Finish this turn cleanly NOW — at the next boundary the runtime archives your transcript, distills a resume package, and rebuilds your context. Durable state (facts, artifacts, children, schedule) is untouched.]";
                } catch (err: any) {
                    return `[SYSTEM: regenerate_context failed: ${err?.message || String(err)}]`;
                }
            },
            regenerateAgent: async (args: { agent_id: string; handoff?: string; instructions?: string }) => {
                try {
                    const child = await resolveManagedChild(args.agent_id);
                    const sdkClient = await getInlineClient();
                    await assertTargetOrchestrationSupported(
                        sdkClient._getDuroxideClient(),
                        child.orchId,
                        child.sessionId,
                        "regenerate_agent",
                    );
                    bridgeStep("regenerate_agent", "queueing the regeneration");
                    await enqueueGuardedSessionEvent({
                        markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                        instanceId: child.orchId,
                        sessionId: child.sessionId,
                        send: () => sdkClient._getDuroxideClient().enqueueEvent(
                            child.orchId,
                            "messages",
                            JSON.stringify({
                                type: "cmd",
                                cmd: "regenerate",
                                id: `regenerate-parent-${randomUUID()}`,
                                args: {
                                    ...(args.handoff ? { handoff: String(args.handoff).slice(0, 4_000) } : {}),
                                    ...(args.instructions ? { instructions: String(args.instructions).slice(0, 4_000) } : {}),
                                    source: "parent",
                                },
                                // Parent-of gate evidence: the child's handler accepts
                                // source "parent" only when this id equals its own
                                // carried parentSessionId.
                                requestedBy: input.sessionId,
                            }),
                        ),
                    });
                    return `[SYSTEM: Regeneration requested for sub-agent ${child.orchId}. It applies at the child's next turn boundary; check_agents will reflect the rebirth. Continue your work in this SAME turn.]`;
                } catch (err: any) {
                    return `[SYSTEM: regenerate_agent failed: ${err?.message || String(err)}]`;
                }
            },
            messageAgent: async (
                args: { agent_id: string; message: string; contract_patch?: Record<string, unknown>; deliver?: MessageAgentDelivery },
                call?: { toolCallId?: string },
            ) => {
                try {
                    // Your own sub-agent, or a session your workflow's agent state runs (R12): you may message it, stamped as you.
                    let descendant: Awaited<ReturnType<typeof resolveWorkflowDescendant>> = null;
                    let child: { orchId: string; sessionId: string; sessionKind: string; isSystem: boolean };
                    try {
                        child = await resolveManagedChild(args.agent_id);
                    } catch (error) {
                        descendant = await resolveWorkflowDescendant(args.agent_id);
                        if (!descendant) throw error;
                        child = descendant;
                    }
                    // Defense in depth; the child must share the caller's identity tree (fail closed).
                    await checkSessionInteraction(catalog as any, input.sessionId, child.sessionId, { action: "message_agent", failClosed: true, kind: "send" });
                    if (child.sessionKind === "workflow") {
                        return `[SYSTEM: message_agent refused — ${child.orchId} is a workflow session; it runs a workflow graph and takes no messages. `
                            + `Use cancel_agent or delete_agent to stop it.]`;
                    }
                    if (descendant && args.contract_patch) {
                        return `[SYSTEM: message_agent refused — ${child.orchId} runs a state of your workflow, not a sub-agent you spawned; `
                            + `contract_patch applies to your own sub-agents only. Send the message without it.]`;
                    }
                    if (catalog && args.contract_patch) {
                        const existing = await catalog.getChildOutcome(child.sessionId);
                        const contractJson = appendContractPatchJson(existing?.contractJson ?? null, args.contract_patch, input.sessionId, child.sessionId);
                        if (contractJson) {
                            bridgeStep("message_agent", "recording the contract patch");
                            await cmsRetryCritical(
                                `runTurn.message.upsertChildOutcome contract child=${child.sessionId}`,
                                () => catalog!.upsertChildOutcome({
                                    childSessionId: child.sessionId,
                                    parentSessionId: input.sessionId,
                                    contractJson,
                                }),
                                (msg) => activityCtx.traceInfo(msg),
                            );
                        }
                    }
                    const queue = async () => {
                        const sdkClient = await getInlineClient();
                        await assertTargetOrchestrationSupported(
                            sdkClient._getDuroxideClient(),
                            child.orchId,
                            child.sessionId,
                            "message_agent",
                        );
                        bridgeStep("message_agent", "queueing the message");
                        await enqueueGuardedSessionEvent({
                            markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                            instanceId: child.orchId,
                            sessionId: child.sessionId,
                            send: () => sdkClient._getDuroxideClient().enqueueEvent(
                                child.orchId,
                                "messages",
                                // A workflow state's session is told who wrote (the controlling parent agent); an own sub-agent's
                                // message is its parent agent's (FU-9: never merged with a person's words).
                                JSON.stringify({ prompt: args.message,
                                    sender: agentSender(input.sessionId, descendant ? "controlling parent agent" : "parent agent") }),
                            ),
                        });
                    };
                    if (args.deliver === "now") {
                        const caller = await parentControlCaller();
                        bridgeStep("message_agent", "steering the child");
                        return await withManagementClient((client) => steerChildTurn(client, {
                            childSessionId: child.sessionId,
                            agentLabel: child.orchId,
                            text: args.message,
                            requestId: parentControlRequestId("steer", input.sessionId, call?.toolCallId || randomUUID()),
                            caller,
                            parentSessionId: input.sessionId,
                            queue,
                        }));
                    }
                    await queue();
                    return `[SYSTEM: Message sent to sub-agent ${child.orchId}: "${args.message.slice(0, 200)}". ` +
                        `Continue your work in this SAME turn. If you are waiting on the child, call wait_for_agents explicitly rather than stopping here.]`;
                } catch (err: any) {
                    return `[SYSTEM: message_agent failed: ${err?.message || String(err)}]`;
                }
            },
            checkAgents: async (args?: { full?: boolean }) => {
                // A DELTA report — see check-agents-report.ts for the why.
                // The memo of what this parent last saw is a CMS event, so it
                // survives a worker move and never touches orchestrator state.
                // Any failure to read it falls back to the full report.
                try {
                    const children = (await loadDirectChildSessions()).filter(child => !child.isSystem);
                    if (children.length === 0) {
                        return `[SYSTEM: No sub-agents have been spawned yet.]`;
                    }
                    let memo: CheckAgentsMemo | null = null;
                    if (!args?.full && catalog) {
                        try {
                            const recent = await catalog.getSessionEventsBefore(input.sessionId, Number.MAX_SAFE_INTEGER, 5, [CHECK_AGENTS_MEMO_EVENT]);
                            const latest = recent.reduce<any>((best, e) => (!best || e.seq > best.seq ? e : best), null);
                            memo = latest?.data && typeof latest.data === "object" ? latest.data as CheckAgentsMemo : null;
                        } catch {
                            memo = null;
                        }
                    }
                    const report = buildCheckAgentsReport(children, memo, { full: args?.full === true });
                    if (catalog) {
                        // A memo from an ended attempt would turn its retry's first report into a delta it never saw.
                        bridgeStep("check_agents", "recording what it reported");
                        // Fire-and-forget: a lost memo only costs one extra full report next time.
                        void cmsRetryBestEffort(
                            `runTurn.checkAgents memo session=${input.sessionId}`,
                            () => catalog!.recordEvents(input.sessionId, [{
                                eventType: CHECK_AGENTS_MEMO_EVENT,
                                data: { at: new Date().toISOString(), perChild: report.perChild },
                            }]),
                            (msg) => activityCtx.traceInfo(msg),
                        ).catch(() => {});
                    }
                    return report.text;
                } catch (err: any) {
                    return `[SYSTEM: check_agents failed: ${err?.message || String(err)}]`;
                }
            },
            resolveWaitForAgents: async (agentIds?: string[]) => {
                if (agentIds && agentIds.length > 0) {
                    const sdkClient = await getInlineClient();
                    const entries = await loadDirectChildRowsCoalesced(sdkClient);
                    const byOrchId = new Map<string, { orchId: string; isSystem: boolean }>();
                    for (const entry of entries) {
                        const sessionId = entry.fromCatalog ? entry.row.sessionId : entry.info.sessionId;
                        const isSystem = Boolean(entry.fromCatalog ? entry.row.isSystem : entry.info.isSystem);
                        const orchId = `session-${sessionId}`;
                        byOrchId.set(orchId, { orchId, isSystem });
                    }
                    return agentIds.map((agentId) => {
                        const targetOrchId = agentId.startsWith("session-") ? agentId : `session-${agentId}`;
                        const child = byOrchId.get(targetOrchId);
                        if (!child) {
                            throw new Error(
                                `agent "${targetOrchId}" not found. Known agents: ${formatKnownChildOrchIds(entries)}`,
                            );
                        }
                        if (child.isSystem) {
                            throw new Error(`agent "${targetOrchId}" is a worker-managed system agent and is not a controllable spawned sub-agent`);
                        }
                        return child.orchId;
                    });
                }
                const children = (await loadDirectChildSessions()).filter(child => !child.isSystem);
                const running = children.filter(child => child.status === "running").map(child => child.orchId);
                return running.length > 0 ? running : children.map(child => child.orchId);
            },
            listSessions: async (args?: { include_system?: boolean; owner_query?: string; owner_kind?: string; query?: string; session_id?: string; agent_id?: string; state?: string; parent_session_id?: string; group_id?: string; include_children?: boolean; updated_since?: string;  limit?: number }) => {
                try {
                    const sdkClient = await getInlineClient();
                    const effectiveArgs = sanitizeAutonomousSystemSessionFilters(args);
                    const limit = Math.max(1, Math.min(100, Number(effectiveArgs?.limit) || 50));
                    const query = String(effectiveArgs?.query || "").trim().toLowerCase();
                    const exactSessionId = String(effectiveArgs?.session_id || "").replace(/^session-/, "");
                    const agentId = String(effectiveArgs?.agent_id || "").trim();
                    const state = String(effectiveArgs?.state || "").trim().toLowerCase();
                    const parentSessionId = String(effectiveArgs?.parent_session_id || "").replace(/^session-/, "");
                    const groupFilterRaw = effectiveArgs?.group_id;
                    const groupFilter = typeof groupFilterRaw === "string" ? groupFilterRaw.trim() : undefined;
                    const includeChildren = effectiveArgs?.include_children === true;
                    const updatedSince = Date.parse(String(effectiveArgs?.updated_since || ""));
                    // Identity sessions: a managed caller sees no identity rows; a caller inside an identity tree
                    // sees only its own tree. A failed identity lookup fails the listing (catch below), and a caller
                    // whose identity cannot be established (missing, deleted, no lookup) is refused before any row is
                    // read: it never lists as the default identity.
                    const callerIdentity = (await catalog?.getSessionIdentity?.(input.sessionId)) ?? null;
                    if (!callerIdentity) throw new Error("list_sessions refused: the calling session's identity could not be established.");
                    const sessions = filterIdentityVisibleSessions(await sdkClient.listSessions(), callerIdentity).filter((session: any) => matchesSessionOwnerFilters(session, {
                        includeSystem: effectiveArgs?.include_system === true,
                        ownerQuery: effectiveArgs?.owner_query,
                        ownerKind: effectiveArgs?.owner_kind,
                    })).filter((session: any) => {
                        if (!includeChildren && session.parentSessionId) return false;
                        if (exactSessionId && session.sessionId !== exactSessionId) return false;
                        if (agentId && session.agentId !== agentId) return false;
                        if (state && String(session.status || "").toLowerCase() !== state) return false;
                        if (parentSessionId && session.parentSessionId !== parentSessionId) return false;
                        if (groupFilter === "null" && session.viewerGroupId) return false;
                        if (groupFilter && groupFilter !== "null" && session.viewerGroupId !== groupFilter) return false;
                        if (Number.isFinite(updatedSince)) {
                            const updatedAt = sessionTimestampMillis(session.updatedAt ?? session.lastActiveAt ?? session.createdAt);
                            if (!Number.isFinite(updatedAt) || updatedAt < updatedSince) return false;
                        }
                        if (query) {
                            const haystack = [
                                session.sessionId,
                                session.title,
                                session.agentId,
                                formatSessionOwnerLabel(session),
                            ].map((part) => String(part || "").toLowerCase()).join(" ");
                            if (!haystack.includes(query)) return false;
                        }
                        return true;
                    }).slice(0, limit);
                    if (sessions.length === 0) {
                        return "[SYSTEM: Active sessions (0). No sessions matched the requested filters.]";
                    }
                    const lines = sessions.map((s: any) =>
                        `  - ${s.sessionId}${s.sessionId === input.sessionId ? " (this session)" : ""}\n` +
                        `    Title: ${s.title ?? "(untitled)"}\n` +
                        `    Owner: ${formatSessionOwnerLabel(s)}\n` +
                        `    Agent: ${s.agentId ?? "generic"}\n` +
                        `    Group: ${s.viewerGroupId ?? "none"}\n` +
                        `    Created: ${formatSessionTimestamp(s.createdAt)}\n` +
                        `    Updated: ${formatSessionTimestamp(s.updatedAt)}\n` +
                        `    Status: ${s.status}, Iterations: ${s.iterations ?? 0}\n` +
                        `    Parent: ${s.parentSessionId ?? "none"}`
                    );
                    return `[SYSTEM: Active sessions (${sessions.length}):\n${lines.join("\n")}]`;
                } catch (err: any) {
                    return `[SYSTEM: list_sessions failed: ${err?.message || String(err)}]`;
                }
            },
            sendSessionMessage: async (args: { session_id: string; subject: string; body: string; reason?: string; expects_response?: boolean; expires_at?: string }) => {
                try {
                    if (isReadOnlyTuner()) return `[SYSTEM: send_session_message is disabled for read-only agent-tuner sessions.]`;
                    const targetSessionId = String(args.session_id || "").replace(/^session-/, "");
                    if (!targetSessionId) return `[SYSTEM: send_session_message failed: session_id is required.]`;
                    if (targetSessionId === input.sessionId) return `[SYSTEM: send_session_message failed: target session is this session.]`;
                    if (!args.subject?.trim() || !args.body?.trim()) return `[SYSTEM: send_session_message failed: subject and body are required.]`;
                    if (args.body.length > 8192) return `[SYSTEM: send_session_message failed: body exceeds 8 KB.]`;
                    if (!catalog) return `[SYSTEM: send_session_message failed: CMS catalog is unavailable.]`;
                    const sdkClient = await getInlineClient();
                    const allowedReasons = new Set(["help", "guidance", "fact-request", "status-request", "handoff"]);
                    const reason = allowedReasons.has(String(args.reason || "")) ? args.reason as any : undefined;
                    const { requestId } = await sendInternalSessionMessage({
                        catalog,
                        duroxideClient: sdkClient._getDuroxideClient(),
                        beforeEnqueue: () => bridgeStep("send_session_message", "queueing the message"),
                    }, {
                        fromSessionId: input.sessionId,
                        toSessionId: targetSessionId,
                        subject: args.subject,
                        body: args.body,
                        reason,
                        expectsResponse: args.expects_response === true,
                        expiresAt: args.expires_at,
                    });
                    return `[SYSTEM: Cross-session message queued. Request ID: ${requestId}. Target: session-${targetSessionId}.]`;
                } catch (err: any) {
                    return `[SYSTEM: send_session_message failed: ${err?.message || String(err)}]`;
                }
            },
            replySessionMessage: async (args: { request_id: string; session_id: string; body: string; verdict?: string }) => {
                try {
                    if (isReadOnlyTuner()) return `[SYSTEM: reply_session_message is disabled for read-only agent-tuner sessions.]`;
                    const targetSessionId = String(args.session_id || "").replace(/^session-/, "");
                    if (!targetSessionId || !args.request_id || !args.body?.trim()) return `[SYSTEM: reply_session_message failed: request_id, session_id, and body are required.]`;
                    if (!catalog) return `[SYSTEM: reply_session_message failed: CMS catalog is unavailable.]`;
                    const sdkClient = await getInlineClient();
                    const allowedVerdicts = new Set(["answered", "declined", "blocked", "stale"]);
                    const verdict = allowedVerdicts.has(String(args.verdict || "")) ? args.verdict as any : "answered";
                    await replyInternalSessionMessage({
                        catalog,
                        duroxideClient: sdkClient._getDuroxideClient(),
                        beforeEnqueue: () => bridgeStep("reply_session_message", "queueing the reply"),
                    }, {
                        requestId: args.request_id,
                        fromSessionId: input.sessionId,
                        toSessionId: targetSessionId,
                        verdict,
                        body: args.body,
                    });
                    return `[SYSTEM: Cross-session reply queued for request ${args.request_id}. Target: session-${targetSessionId}.]`;
                } catch (err: any) {
                    return `[SYSTEM: reply_session_message failed: ${err?.message || String(err)}]`;
                }
            },
            completeAgent: async (args: { agent_id: string; result?: Record<string, unknown> }) => {
                try {
                    const child = await resolveManagedChild(args.agent_id);
                    let builtOutcome: ReturnType<typeof buildResultJson> | null = null;
                    if (catalog) {
                        const existing = await catalog.getChildOutcome(child.sessionId).catch(() => null);
                        const hasExistingResult = Boolean(normalizeJsonObject(existing?.resultJson?.current));
                        if (args.result || (existing?.contractJson && !hasExistingResult)) {
                            builtOutcome = buildResultJson(args.result, child, existing?.contractJson ?? null, existing?.resultJson ?? null, "success", "completed_without_result");
                        }
                        if (builtOutcome?.strictBlocked) {
                            return `[SYSTEM: complete_agent blocked by strict contract validation for ${child.orchId}: ${builtOutcome.violations.map(v => v.message || v.code).join("; ")}]`;
                        }
                    }
                    if (catalog && builtOutcome && child.sessionKind !== "workflow") {
                        bridgeStep("complete_agent", "recording the result");
                        await cmsRetryCritical(
                            `runTurn.complete.upsertChildOutcome result child=${child.sessionId}`,
                            () => catalog!.upsertChildOutcome({
                                childSessionId: child.sessionId,
                                parentSessionId: input.sessionId,
                                resultJson: builtOutcome!.resultJson,
                                verdict: builtOutcome!.verdict,
                                summary: builtOutcome!.summary,
                                completedAt: new Date(),
                            }),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }
                    const sdkClient = await getInlineClient();
                    await assertTargetOrchestrationSupported(
                        sdkClient._getDuroxideClient(),
                        child.orchId,
                        child.sessionId,
                        "complete_agent",
                    );
                    const cmdId = `done-inline-${Date.now()}`;
                    const command = { type: "cmd", cmd: "done", id: cmdId, args: { reason: "Completed by parent" }, requestedBy: input.sessionId };
                    // S7-DX2: a workflow child's command goes through the store first, as the orchestration's path sends it.
                    bridgeStep("complete_agent", "applying the command");
                    if (!await workflowChildCommandApplied(activityCtx, child.sessionId, command)) {
                        // G1 residual: the end is marked on the child before its command is queued (session-end-mark.ts).
                        // The mark and its command are one step for the fence, so it never leaves a mark without its command.
                        bridgeStep("complete_agent", "queueing the command");
                        await enqueueGuardedSessionEvent({
                            markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                            instanceId: child.orchId,
                            sessionId: child.sessionId,
                            beforeSend: async () => {
                                if (catalog) await recordSessionEndRequested(catalog, child.sessionId, command, input.sessionId);
                            },
                            send: () => sdkClient._getDuroxideClient().enqueueEvent(child.orchId, "messages", JSON.stringify(command)),
                        });
                    }
                    return `[SYSTEM: Graceful completion requested for sub-agent ${child.orchId}. ` +
                        `Use check_agents or wait_for_agents to observe final completion.]`;
                } catch (err: any) {
                    return `[SYSTEM: complete_agent failed: ${err?.message || String(err)}]`;
                }
            },
            cancelAgent: async (args: { agent_id: string; reason?: string; partial_result?: Record<string, unknown> }) => {
                try {
                    const child = await resolveManagedChild(args.agent_id);
                    let builtOutcome: ReturnType<typeof buildResultJson> | null = null;
                    if (catalog) {
                        const existing = await catalog.getChildOutcome(child.sessionId).catch(() => null);
                        const hasExistingResult = Boolean(normalizeJsonObject(existing?.resultJson?.current));
                        if (args.partial_result || (existing?.contractJson && !hasExistingResult)) {
                            builtOutcome = buildResultJson(args.partial_result, child, existing?.contractJson ?? null, existing?.resultJson ?? null, "cancelled", "completed_without_result");
                        }
                    }
                    if (catalog && builtOutcome && child.sessionKind !== "workflow") {
                        bridgeStep("cancel_agent", "recording the partial result");
                        await cmsRetryCritical(
                            `runTurn.cancel.upsertChildOutcome partial child=${child.sessionId}`,
                            () => catalog!.upsertChildOutcome({
                                childSessionId: child.sessionId,
                                parentSessionId: input.sessionId,
                                resultJson: builtOutcome!.resultJson,
                                verdict: builtOutcome!.verdict,
                                summary: builtOutcome!.summary,
                                completedAt: new Date(),
                            }),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }
                    const sdkClient = await getInlineClient();
                    await assertTargetOrchestrationSupported(
                        sdkClient._getDuroxideClient(),
                        child.orchId,
                        child.sessionId,
                        "cancel_agent",
                    );
                    const cmdId = `cancel-inline-${Date.now()}`;
                    const command = { type: "cmd", cmd: "cancel", id: cmdId, args: { reason: args.reason ?? "Cancelled by parent" }, requestedBy: input.sessionId };
                    // S7-DX2: a workflow child's command goes through the store first, as the orchestration's path sends it.
                    bridgeStep("cancel_agent", "applying the command");
                    if (!await workflowChildCommandApplied(activityCtx, child.sessionId, command)) {
                        // G1 residual: the end is marked on the child before its command is queued (session-end-mark.ts).
                        // The mark and its command are one step for the fence, so it never leaves a mark without its command.
                        bridgeStep("cancel_agent", "queueing the command");
                        await enqueueGuardedSessionEvent({
                            markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                            instanceId: child.orchId,
                            sessionId: child.sessionId,
                            beforeSend: async () => {
                                if (catalog) await recordSessionEndRequested(catalog, child.sessionId, command, input.sessionId);
                            },
                            send: () => sdkClient._getDuroxideClient().enqueueEvent(child.orchId, "messages", JSON.stringify(command)),
                        });
                    }
                    return `[SYSTEM: Graceful cancellation requested for sub-agent ${child.orchId}. ` +
                        `Use check_agents or wait_for_agents to observe final termination.${args.reason ? ` Reason: ${args.reason}` : ""}]`;
                } catch (err: any) {
                    return `[SYSTEM: cancel_agent failed: ${err?.message || String(err)}]`;
                }
            },
            stopAgentTurn: async (args: { agent_id: string; reason?: string }, call?: { toolCallId?: string }) => {
                try {
                    const child = await resolveManagedChild(args.agent_id);
                    const caller = await parentControlCaller();
                    bridgeStep("stop_agent_turn", "stopping the child's turn");
                    return await withManagementClient((client) => stopChildTurn(client, {
                        childSessionId: child.sessionId,
                        agentLabel: child.orchId,
                        reason: args.reason?.trim() || "Stopped by parent agent",
                        requestId: parentControlRequestId("stop", input.sessionId, call?.toolCallId || randomUUID()),
                        caller,
                        parentSessionId: input.sessionId,
                    }));
                } catch (err: any) {
                    return `[SYSTEM: stop_agent_turn failed: ${err?.message || String(err)}]`;
                }
            },
            deleteAgent: async (args: { agent_id: string; reason?: string }) => {
                try {
                    const child = await resolveManagedChild(args.agent_id, { includeLiveStatus: true });
                    const sdkClient = await getInlineClient();
                    const childVersion = await readTargetOrchestrationVersion(sdkClient._getDuroxideClient(), child.orchId);
                    if (isRetiredSessionOrchestrationVersion(childVersion) || child.status === "completed" || child.status === "failed" || child.status === "cancelled") {
                        bridgeStep("delete_agent", "deleting the child");
                        await sdkClient.deleteSession(child.sessionId, { identityAccess: { sessionId: input.sessionId } });
                        return `[SYSTEM: Sub-agent ${child.orchId} has been deleted.${args.reason ? ` Reason: ${args.reason}` : ""}]`;
                    }
                    const cmdId = `delete-inline-${Date.now()}`;
                    const command = { type: "cmd", cmd: "delete", id: cmdId, args: { reason: args.reason ?? "Deleted by parent" }, requestedBy: input.sessionId };
                    // S7-DX2: a workflow child's delete is applied in the store, as the orchestration's path sends it.
                    bridgeStep("delete_agent", "applying the delete");
                    if (!await workflowChildCommandApplied(activityCtx, child.sessionId, command)) {
                        bridgeStep("delete_agent", "queueing the delete");
                        await enqueueGuardedSessionEvent({
                            markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                            instanceId: child.orchId,
                            sessionId: child.sessionId,
                            send: () => sdkClient._getDuroxideClient().enqueueEvent(child.orchId, "messages", JSON.stringify(command)),
                        });
                    }
                    return `[SYSTEM: Graceful deletion requested for sub-agent ${child.orchId}. ` +
                        `It will cancel its descendants first and then delete itself.${args.reason ? ` Reason: ${args.reason}` : ""}]`;
                } catch (err: any) {
                    return `[SYSTEM: delete_agent failed: ${err?.message || String(err)}]`;
                }
            },
            // ── Canvas (every agent session) ────────────────────────────
            //
            // The methods live in canvas-operations.ts, which needs no turn.
            // Every agent session gets the canvas bridge — root, sub-agent,
            // and sub-sub-agent alike — and has its own canvases. Through
            // session_id it may also write to an ANCESTOR agent's canvas
            // (an explicit id, or "parent"); resolveCanvasTarget enforces the
            // rule, so siblings, children, strangers and Workflow sessions
            // are refused.
            ...createCanvasOperations({
                catalog: catalog ?? null,
                artifactStore: artifactStore ?? null,
                factStore: factStore ?? null,
                writerSessionId: input.sessionId,
                workerNodeId,
                agentIdentity: runConfig.agentIdentity ?? null,
                mode: "agent",
                fence: bridgeStep,
            }),
            findCanvasApp: async (args: { query?: string; limit?: number }) => findCanvasApp({ factStore }, args),
        } as const;

        // Cooperative cancellation: poll for lock steal (the latch and fresh reader are activity-scoped, above).
        cancelPoll = setInterval(() => {
            if (activityCtx.isCancelled()) {
                traceWarn(`[runTurn] activity cancelled for ${input.sessionId} turn ${input.turnIndex ?? 0} (its lock was lost, or the session was cancelled or deleted); aborting the turn`);
                faultPoint("turn.control.cancel-observed");
                try { session?.abort?.(); } catch {}
                latchCancelled(true);
                if (cancelPoll) { clearInterval(cancelPoll); cancelPoll = null; }
            }
        }, 2_000);

            // Build onEvent callback: write each non-ephemeral event to CMS as it fires.
            // We track every in-flight CMS recordEvents promise so we can flush them
            // before posting `session.turn_completed`. Without this barrier the
            // turn_completed insert can race ahead of the SDK's `assistant.message`
            // insert and CMS will assign the smaller `seq` to turn_completed,
            // breaking event-ordering invariants downstream (see cms-seq-nodemap).
            const pendingEventWrites: Promise<unknown>[] = [];
            const trackEventWrite = (promise: Promise<unknown> | undefined | null) => {
                if (!promise || typeof (promise as Promise<unknown>).then !== "function") return;
                pendingEventWrites.push((promise as Promise<unknown>).catch(() => {}));
            };
            const eventBatcher = catalog
                ? new TurnEventBatcher({
                    windowMs: TURN_EVENT_BATCH_WINDOW_MS,
                    maxBatchSize: TURN_EVENT_BATCH_MAX_SIZE,
                    maxWriteSliceSize: TURN_EVENT_BATCH_MAX_SLICE_SIZE,
                    writeBatch: async (events) => {
                        let lastErr: unknown = null;
                        const ok = await cmsRetryBestEffort(
                            `runTurn.onEvent recordEvents (${events.length} events) session=${input.sessionId}`,
                            async () => {
                                try {
                                    await catalog.recordEvents(input.sessionId, events, workerNodeId);
                                    return true;
                                } catch (err) {
                                    lastErr = err;
                                    throw err;
                                }
                            },
                            (msg) => activityCtx.traceInfo(msg),
                        );
                        if (ok !== true) {
                            throw lastErr ?? new Error("recordEvents batch write failed");
                        }
                    },
                    writeSingle: async (event) => {
                        await catalog.recordEvents(input.sessionId, [event], workerNodeId);
                    },
                    onError: (err, events) => {
                        activityCtx.traceInfo(
                            `[runTurn.onEvent] dropped ${events.length} event(s) (${events.map((e) => e.eventType).join(",")}) for session=${input.sessionId}: ${(err as any)?.message ?? err}`,
                        );
                    },
                })
                : null;
            const drainPendingEventWrites = async () => {
                if (eventBatcher) await eventBatcher.flush();
                const pending = pendingEventWrites.splice(0);
                if (pending.length > 0) await Promise.allSettled(pending);
            };
            const closePendingEventWrites = async () => {
                if (eventBatcher) await eventBatcher.close();
                const pending = pendingEventWrites.splice(0);
                if (pending.length > 0) await Promise.allSettled(pending);
            };
            activeEventBatcher = eventBatcher;
            activeDrainPendingEventWrites = drainPendingEventWrites;
            activeClosePendingEventWrites = closePendingEventWrites;
            // The CLI's model.* trace events are recorded only while the
            // debug.enable_model_event_logging feature is on for the session
            // owner. Resolved once per turn from the in-memory feature cache.
            const recordModelEvents = modelEventLoggingEnabled(
                sessionManager.getFeatureFlagCache?.() ?? null,
                catalogSessionRow?.owner ?? null,
            );
            const EPHEMERAL_TYPES = new Set([
                // Streaming fragments and live ticks (shared with the turn
                // result filter in managed-session.ts). Tool-call argument
                // fragments are among them: the assembled call is persisted
                // separately as tool.execution_start, so recording them only
                // bloats the CMS stream and floods the client event buffer
                // (starving the milestone-only sequence view).
                ...STREAMING_EVENT_TYPES,
                "user.message", // Already recorded explicitly above — skip the SDK's duplicate
                // Persisted ATOMICALLY by the drawCanvas bridge method (derive
                // + write + record in one awaited, serialized section). The
                // handler's emit is the live-push half only; recording it here
                // too would double-insert every revision.
                "session.canvas_updated",
                // Same contract as canvas_updated: the showCanvas bridge
                // records it durably itself; the emit is live-push only.
                "session.canvas_presented",
                // Same contract for data ticks: the updateCanvas bridge method
                // records the event (payload inline) inside the serialized
                // section — the generic path must not double-insert it.
                "session.canvas_data",
            ]);
            const liveTurnEnabled = process.env.PILOTSWARM_LIVE_TURN === "1"
                && Boolean(catalog)
                && typeof (catalog as any)?.publishLive === "function";
            const liveTurnPublisher = liveTurnEnabled
                ? new LatestValuePublisher<LiveTurnPayload>(
                    (payload) => (catalog as any).publishLive(
                        input.sessionId,
                        "turn",
                        { snapshot: payload },
                        workerNodeId || "",
                    ),
                    (error) => activityCtx.traceInfo(
                        `[runTurn.live] publish failed for ${input.sessionId}: ${(error as any)?.message ?? error}`,
                    ),
                )
                : null;
            // Native task progress is independent of streaming assistant text.
            // This queue is intentionally never drained on the model path: a
            // stalled live-plane write must not hold the worker turn open.
            const nativeTasksPublisher = typeof catalog?.publishLive === "function"
                ? new LatestValuePublisher<NativeTasksPayload>(
                    payload => catalog.publishLive!(input.sessionId, "native-tasks", { snapshot: { ...payload } }, workerNodeId || ""),
                    error => activityCtx.traceInfo(`[runTurn.nativeTasks] publish failed for ${input.sessionId}: ${(error as any)?.message ?? error}`),
                )
                : null;
            // Deployed check DS-3: the turn's own words (its prompt as recorded, without a trailing system context block),
            // for the Copilot runtime's session.title_changed event when the model's prompt began with runtime notes.
            const turnOwnWords = input.config?.systemContextInPrompt ? splitSystemContextBlock(input.prompt ?? "").prompt : (input.prompt ?? "");
            let workflowRequiredToolNames = new Set<string>();
            const onEvent = catalog
                ? (event: { eventType: string; data: unknown }) => {
                    observeToolCompletion(event);
                    if (event.eventType === "tool.execution_start" && workflowAgentChild && workflowAgentTools && catalog.workflowStore) {
                        const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
                        if (typeof data.toolName === "string" && workflowRequiredToolNames.has(data.toolName)) {
                            const visit = workflowTurnVisit ? workflowTurnVisit.nodeExecutionId : workflowAgentTools.nodeExecutionId;
                            if (visit) pendingWorkflowToolCalls.push(catalog.workflowStore().recordAgentToolCall({
                                childSessionId: input.sessionId, nodeExecutionId: visit, toolName: data.toolName,
                            }).catch(error => {
                                activityCtx.traceInfo(`[runTurn] required tool-call evidence was not saved for ${input.sessionId}: ${errorMessage(error)}`);
                            }));
                        }
                    }
                    if (event.eventType === "assistant.live_tick") {
                        if (liveTurnPublisher) liveTurnPublisher.enqueue(event.data as LiveTurnPayload);
                        return;
                    }
                    if (event.eventType === "session.native_tasks_tick") {
                        nativeTasksPublisher?.enqueue(event.data as NativeTasksPayload);
                        return;
                    }
                    if (EPHEMERAL_TYPES.has(event.eventType)) return;
                    if (!recordModelEvents && MODEL_EVENT_TYPES_RECORDED_WHEN_LOGGING.has(event.eventType)) return;
                    let persistedEvent = summarizeSdkSystemPromptEchoEvent(event.eventType === "session.input_required_started"
                        ? { ...event, data: { ...(event.data as Record<string, unknown>), ...(input.turnIndex != null ? { questionIteration: input.turnIndex + 1 } : {}) } }
                        : event);
                    // DS-3: a runtime note is never what the session is named; the turn's own words are.
                    if (persistedEvent) persistedEvent = sessionTitleChangedForRecord(persistedEvent, turnOwnWords);
                    if (!persistedEvent) return;
                    // A workflow agent node's session keeps its whole base instructions (finding 8): once per distinct text, as an
                    // artifact of its Workflow, named in the summary event; the transcript still records only the summary.
                    // The kept text has its secrets hidden, and only the Workflow's owner reads it (review SF-3).
                    const echoed = workflowAgentChild && artifactStore && workflowLineage?.agentRoot ? sdkSystemPromptEchoContent(event) : null;
                    if (echoed !== null && artifactStore && workflowLineage?.agentRoot) {
                        const kept = workflowBaseInstructionsText(echoed);
                        const ref = workflowBaseInstructionsRef(workflowLineage.agentRoot.workflowSessionId, kept);
                        persistedEvent = { ...persistedEvent, data: { ...(persistedEvent.data as Record<string, unknown>), baseInstructions: ref } };
                        trackEventWrite(keepWorkflowBaseInstructions(artifactStore, ref, kept).then(() => undefined, (error: unknown) => {
                            activityCtx.traceInfo(`[runTurn] session=${input.sessionId} base instructions not kept: ${errorMessage(error)}`);
                        }));
                    }
                    if (event.eventType === "session.wait_started") {
                        const data = (event.data ?? {}) as { reason?: string };
                        void cmsRetryBestEffort(
                            `runTurn.onEvent updateSession state=waiting session=${input.sessionId}`,
                            () => catalog.updateSession(input.sessionId, {
                                state: "waiting",
                                waitReason: data.reason ?? null,
                                lastActiveAt: new Date(),
                            }),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    } else if (event.eventType === "session.input_required_started") {
                        const data = (event.data ?? {}) as { question?: string };
                        void cmsRetryBestEffort(
                            `runTurn.onEvent updateSession state=input_required session=${input.sessionId}`,
                            () => catalog.updateSession(input.sessionId, {
                                state: "input_required",
                                waitReason: data.question ?? null,
                                lastActiveAt: new Date(),
                            }),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }
                    if (event.eventType === "assistant.usage" || event.eventType === "assistant.turn_start") {
                        // Both carry the bound model; usage is emitted per API
                        // call, so the last one seen is the model that served
                        // the turn's final iteration.
                        const eventModel = (normalizeEventData(event.data as Record<string, unknown> | undefined) ?? {}).model;
                        if (typeof eventModel === "string" && eventModel) {
                            turnTelemetry.observedModel = eventModel;
                        }
                    }
                    if (event.eventType === "assistant.usage") {
                        const usageUpsert = buildUsageSummaryUpsert(event.data);
                        if (usageUpsert) {
                            turnTelemetry.tokensInput += usageUpsert.tokensInputIncrement ?? 0;
                            turnTelemetry.tokensOutput += usageUpsert.tokensOutputIncrement ?? 0;
                            turnTelemetry.tokensCacheRead += usageUpsert.tokensCacheReadIncrement ?? 0;
                            turnTelemetry.tokensCacheWrite += usageUpsert.tokensCacheWriteIncrement ?? 0;
                        }
                    } else if (event.eventType === "tool.execution_start") {
                        turnTelemetry.toolCalls += 1;
                        const eventData = normalizeEventData(event.data as Record<string, unknown> | undefined);
                        const toolName = typeof eventData?.toolName === "string"
                            ? eventData.toolName
                            : typeof eventData?.name === "string"
                                ? eventData.name
                                : undefined;
                        if (toolName) turnTelemetry.toolNames.add(toolName);
                    } else if (event.eventType === "tool.execution_complete" && isFailureToolCompletion(event.data)) {
                        turnTelemetry.toolErrors += 1;
                    }
                    // Task summaries are a redundant UI projection. The
                    // original tool/lifecycle events coalesce through
                    // eventBatcher and flush at the post-turn barrier;
                    // a stuck projection write must not delay turn commit.
                    if (event.eventType === "native.task_updated") {
                        void cmsRetryBestEffort(
                            `runTurn.onEvent recordEvent ${persistedEvent.eventType} session=${input.sessionId}`,
                            () => catalog.recordEvents(input.sessionId, [persistedEvent], workerNodeId),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    } else {
                        eventBatcher?.enqueue(persistedEvent);
                    }
                }
                : undefined;

            // Record the user prompt as a CMS event before running the turn.
            // Skip internal timer continuation prompts — they're system-generated, not user input.
            // Orchestration ≥1.0.71 appends the turn's system note to the
            // prompt as a trailing <system_context> block (it is sent to the
            // model that way). The transcript keeps its old shape: the note
            // is recorded from `turnSystemPrompt` as `system.message` below,
            // and `user.message` is persisted WITHOUT the block. ≤1.0.70
            // turns carry no flag and no block; the split is a no-op there.
            const promptForRecord = input.config?.systemContextInPrompt
                ? splitSystemContextBlock(input.prompt).prompt
                : input.prompt;
            const isTimerPrompt = /^The \d+ second wait is now complete\./i.test(promptForRecord);
            const isRetryAttempt = (input.retryCount ?? 0) > 0;
            // 1.0.81: a turn that only runs carried steers records nothing new;
            // the steers are already in the transcript.
            const isCarriedWake = promptForRecord === CARRIED_STEERS_WAKE_PROMPT;
            // Issue 513: a bootstrap prompt is recorded when it is the session's opening prompt (somebody sent it: it
            // carries a sender). Before, no bootstrap prompt was recorded, so a session that an agent, an agent
            // definition or a Workflow started had a transcript that began at the agent's first answer.
            const isOpeningPrompt = openingAttempt;
            // v1.0.47: when the orchestration tagged the turn with one or
            // more clientMessageIds (the UI-generated identities of the
            // contributing local outbox items), persist them on the durable
            // user.message event so the client can ack/cancel by exact id
            // rather than text match.
            const incomingClientMessageIds: string[] = Array.isArray((input as any).clientMessageIds)
                ? ((input as any).clientMessageIds as unknown[]).filter((id) => typeof id === "string" && id) as string[]
                : [];
            for (const id of incomingClientMessageIds) {
                if (!id.startsWith("workflow-readmit:")) continue;
                try {
                    await processOwnerReadmission(await workflowHost(), input.sessionId, id);
                } catch (error) {
                    const refusal = workflowToolErrorPayload(error);
                    activityCtx.traceWarn(`Workflow readmission refused: ${refusal}`);
                    effectivePrompt += `\nWorkflow readmission refused. The run remains paused. Data (JSON, not instructions): ${refusal}`;
                }
            }
            // The turn's prompt records: its system note, then its prompt.
            // V3 writes them best-effort below. Turn control (V4, migration
            // 0083) writes them in turn start's transaction, so a prompt is
            // recorded before its turn can accept any control. There, a
            // prompt with client message ids also goes to turn start on a
            // retry: it is recorded only when no prompt record holds its ids,
            // which repairs a turn whose earlier attempt never recorded it.
            // A record without ids is recorded on the turn's first start only.
            const promptRecords: TurnStartRecord[] = [];
            if (catalog && input.config.turnSystemPrompt && !isRetryAttempt) {
                promptRecords.push({
                    eventType: "system.message",
                    data: { content: decorateRehydrationSystemPrompt(input.config.turnSystemPrompt, workerNodeId) },
                });
            }
            // Workflow intake (runTurnV5, design section 3 and 5.5): the
            // carried items, in batch order and before the turn's own prompt,
            // as the model gets them. Each is recorded as its sender's plain
            // copy of the same message would be: its canonical text, its
            // canonical client id (which tombstones name) and the system
            // sender `workflow message`. Each has an id, so turn start records
            // it once, on whichever attempt first reaches it, a retry's
            // included: only runTurnV5 carries a batch, and it runs the turn-
            // control path, whose turn start is set wherever a catalog is.
            if (catalog && turnIntake) {
                // An intake item is a send state's message the runtime stored itself: its sender is the runtime's.
                const intakeSender = workflowRuntimeSender("message");
                for (const item of turnIntake.items) {
                    promptRecords.push({
                        eventType: isInternalSystemPrompt(item.text, intakeSender) ? "system.message" : "user.message",
                        data: { content: item.text, clientMessageIds: [item.clientMessageId],
                            sender: workflowUpdateSender(item.text, intakeSender) ?? intakeSender },
                    });
                }
            }
            // Issue 513: which attempt records the prompt. No transcript is read.
            //   - An opening prompt goes to turn start on every attempt, a retry and the fresh attempt after a lossy
            //     handoff included (orchestration 1.0.88 keeps its bootstrap flag). Turn start writes a record without
            //     ids on the turn's first start only, so every attempt at one turn index leaves one record: a thrown
            //     attempt keeps the turn index. A returned result raises it. The result says whether a record step
            //     confirmed the record, and the orchestration gives that to the next attempt (promptRecorded): an
            //     attempt that returned before its turn start leaves it unset, and the retry records the prompt.
            //     Without turn control the first attempt alone records it.
            //   - Any other prompt, as before: a first attempt records it, and a retry only with client message ids
            //     under turn control. A later attempt that 1.0.87 or older built has no flag and follows this rule.
            // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
            const recordsPrompt = isOpeningPrompt
                ? input.promptRecorded !== true && (!isRetryAttempt || Boolean(tc))
                : !isRetryAttempt || (Boolean(tc) && incomingClientMessageIds.length > 0);
            if (catalog && !isTimerPrompt && (!input.bootstrap || isOpeningPrompt) && !isCarriedWake && promptForRecord
                && recordsPrompt) {
                const eventData: Record<string, unknown> = { content: promptForRecord };
                if (incomingClientMessageIds.length > 0) {
                    eventData.clientMessageIds = incomingClientMessageIds;
                }
                // Security model: structured sender identity (server-stamped
                // at the API edge) rides the durable user.message event so
                // UIs can render attribution chips without parsing [FROM:]
                // markers out of the prompt text.
                if ((input as any).sender && typeof (input as any).sender === "object") {
                    eventData.sender = (input as any).sender;
                }
                // Review SF-1: a turn the queue merged from messages of different senders reaches this activity with no
                // sender and every message's client id (orchestration queue decide(); constituent senders are not passed).
                // It is recorded as what it is: several messages, of no one sender. The UI shows it neutrally, never as one
                // person's words and never as a workflow card.
                const merged = mergedTurnMessages((input as any).sender, incomingClientMessageIds);
                if (merged !== null) eventData.mergedMessages = merged;
                // A workflow's message (batch 7, w-4) is recorded as the workflow's: sender kind "workflow", its name, and
                // the header's type, so the portal and the terminal show it with a workflow badge. Only the record changes;
                // the queue payload (and the orchestration that reads it) keeps its system sender. Only a message the
                // runtime queued with its own sender is (SF-2); the same text from anyone else keeps their sender.
                const stampedSender = (input as any).sender;
                const workflowSender = workflowUpdateSender(promptForRecord, stampedSender);
                if (workflowSender) eventData.sender = workflowSender;
                // Image attachment refs ride the durable user.message event so
                // transcripts can render thumbnails; bytes stay in the store.
                const eventAttachments = sanitizePromptAttachmentRefs(input.attachments);
                if (eventAttachments.length > 0) {
                    eventData.attachments = eventAttachments;
                }
                // Issue 513: the marker tells a reader of the events (and the UI) the session's opening prompt
                // from a later message of the same sender.
                if (isOpeningPrompt) {
                    eventData.bootstrap = true;
                    openingRecordOffered = true;
                }
                promptRecords.push({
                    eventType: isInternalSystemPrompt(promptForRecord, stampedSender) ? "system.message" : "user.message",
                    data: eventData,
                });
            }
            if (!tc) {
                for (const record of promptRecords) {
                    trackEventWrite(cmsRetryBestEffort(
                        `runTurn.recordEvent ${record.eventType} session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [record], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    ));
                }
                // Issue 513: without turn control the write above is the record step.
                if (openingRecordOffered) openingRecorded = true;
            }

            // Mark session as "running" in CMS before the turn, and publish the
            // in-flight turn index so stopSessionTurn() can address the
            // turn-scoped stop queue (stopTurn.<turnIndex>).
            if (catalog) {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla CmsRun
                await cmsRetryBestEffort(
                    `runTurn.preTurn updateSession state=running session=${input.sessionId}`,
                    () => catalog!.updateSession(input.sessionId, {
                        state: "running",
                        lastActiveAt: new Date(),
                    }),
                    (msg) => activityCtx.traceInfo(msg),
                );
                if (!tc) {
                    await cmsRetryBestEffort(
                        `runTurn.preTurn setActiveTurnIndex session=${input.sessionId} turn=${input.turnIndex ?? 0}`,
                        () => catalog!.setActiveTurnIndex(input.sessionId, input.turnIndex ?? 0),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
            }

            // The turn-to-visit fence (RT-1..RT-3): the turn visit, read after the turn started (so a Stop recorded after the read
            // binds to this turn), a read that fails failing the turn (it is retried); and the controls such a turn takes: a
            // Stop that names another visit of the session (its request id, workflow-cycle-stop:<nx>) is not this turn's.
            const readWorkflowTurnVisit = async (): Promise<WorkflowTurnVisit | null> => workflowFenceStore
                ? cmsRetryCritical(`runTurn.turnVisit session=${input.sessionId}`,
                    () => workflowFenceStore.readTurnVisit(input.sessionId, incomingClientMessageIds), (msg) => activityCtx.traceInfo(msg))
                : null;
            // A read that fails fails the turn (it is retried), never applies every Stop (formal deviation D2); a Stop that is
            // not this turn's gets its outcome (too_late) now, so a turn that fails later is not ended as stopped by it (D3).
            const admitTurnControls = async (controls: TurnControl[]): Promise<TurnControl[]> => {
                const visit = workflowTurnVisit?.nodeExecutionId ?? null;
                if (!workflowFenceStore || !workflowTurnVisit || !tc || !controls.some((c) => c.kind === "stop")) return controls;
                const ids = await cmsRetryCritical(`runTurn.stopVisits session=${input.sessionId}`,
                    () => workflowFenceStore.readControlRequestIds(input.sessionId, controls.filter((c) => c.kind === "stop").map((c) => c.seq)),
                    (msg) => activityCtx.traceInfo(msg));
                const kept: TurnControl[] = [];
                for (const c of controls) {
                    const target = c.kind === "stop" ? workflowVisitOfStopRequestId(ids.get(c.seq) ?? null) : null;
                    if (target === null || target === visit) {
                        kept.push(c);
                        continue;
                    }
                    await cmsRetryCritical(`runTurn.stopNotForTurn session=${input.sessionId} seq=${c.seq}`,
                        () => workflowFenceStore.recordStopNotForTurn(input.sessionId, c.seq, tc.turn), (msg) => activityCtx.traceInfo(msg));
                    activityCtx.traceInfo(`[turn-control] session=${input.sessionId} seq=${c.seq} stop for visit ${target} is not this turn's (${visit ?? "none"})`);
                }
                return kept;
            };
            const decidedTurnVisit = (): string | null =>
                workflowTurnVisit?.nodeExecutionId && !workflowTurnVisit.open ? workflowTurnVisit.nodeExecutionId : null;
            // Issue I1 (reviews R3-2, R4-1): the turn's fixed visit (a continued session's turn visit, or a session: new step's
            // own visit, which readTurnVisit does not give) is read again ordered after any decision in flight: readTurnVisit's
            // plain read can see an open visit while a decision of it commits (a retry whose earlier attempt's completion was
            // still committing when its worker was lost). A turn whose visit is decided does not run; a read that fails or
            // times out fails the turn (it is retried). The visit chosen and the Stops' routing do not change.
            const decidedAtAdmission = async (): Promise<string | null> => {
                const decided = decidedTurnVisit();
                if (decided) return decided;
                const visit = workflowTurnVisit ? workflowTurnVisit.nodeExecutionId : oneShotVisit();
                return visit && await storedTurnVisitDecided() === true ? visit : null;
            };

            // ── Turn control T3: turn start (replaces setActiveTurnIndex) ──
            // Not best-effort: without it no control could reach this turn,
            // so a failure throws and the turn retries (plan P21).
            if (tc) {
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
                const started = await cmsRetryCritical(
                    `runTurn.preTurn turnStart session=${input.sessionId} turn=${tc.turn}`,
                    () => {
                        // TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
                        if (lockCut()) return Promise.resolve(null);
                        return catalog!.turnStart(input.sessionId, tc.turn, promptRecords, workerNodeId, tc.attemptId, true);
                    },
                    (msg) => activityCtx.traceInfo(msg),
                );
                if (started === null) return { type: "cancelled" } as TurnResult;
                tc.started = true;
                // Issue 513: turn start took the opening prompt's record. It wrote it, or this turn index had started
                // before, and that start wrote it.
                // TLA+: docs/formal/session-orchestration/OpeningPrompt.tla Attempt
                if (openingRecordOffered) openingRecorded = true;
                await faultPointAsync("turn.control.after-start", { sessionId: input.sessionId });
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
                if ("stale" in started) {
                    throw new Error(`runTurn: a newer turn of session ${input.sessionId} already started; turn ${tc.turn} is stale`);
                }
                workflowTurnVisit = await readWorkflowTurnVisit();
                if (workflowAgentTools && workflowTurnVisit?.nodeExecutionId) workflowAgentTools.nodeExecutionId = workflowTurnVisit.nodeExecutionId;
                // RT-D2 (C1): the end's fence is the visit this admission uses, set before any path can end the turn.
                tc.visitFence = workflowTurnVisit ? { visit: workflowTurnVisit.nodeExecutionId } : null;
                const decided = await decidedAtAdmission();
                let start = 0;
                if (lifecycle && (started.stopped || started.controls.length > 0)) {
                    // The saved cursor is read only when needed. A session
                    // without a store saves nothing (D4): cursor 0.
                    start = savedControlCursor(readTurnCommitFile(sessionDirOf())?.result, tc.turn);
                }
                const open = await admitTurnControls(started.controls.filter((c) => c.seq > start));
                const openStop = open.find((c) => c.kind === "stop");
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla TStart
                if (started.stopped || openStop || decided) {
                    session.closeWorkflowTools();
                    // A Stop reached this turn before the model ran: end it
                    // without a model run. Carried steers are taken by the
                    // stopped turn (D6). A continued session's turn whose visit
                    // is decided is ended the same way (the fence: its Stop
                    // may have found no turn and is not sent again).
                    // Review TH-4 (#382): a cancelled activity ends neither way. It returns cancelled, read again after the
                    // event drain, so it takes no carried steers and records no turn not run at admission.
                    if (lockCut()) return { type: "cancelled" } as TurnResult;
                    await session.endSandboxCommandsOfTurn?.({ turnIndex: tc.turn, turnName: input.turnName, mayAct: () => !lockCut() });
                    await drainPendingEventWrites();
                    if (lockCut()) return { type: "cancelled" } as TurnResult;
                    tc.earlyStop = true;
                    tc.startCursor = start;
                    tc.carriedTaken = tc.carried.length > 0;
                    notRunAtAdmission = Boolean(decided);
                    activityCtx.traceInfo(decided && !started.stopped && !openStop
                        ? `[turn-control] session=${input.sessionId} turn=${tc.turn} not run: its workflow visit ${decided} is decided`
                        : `[turn-control] session=${input.sessionId} turn=${tc.turn} stopped at turn start`);
                    return { type: "stopped", reason: openStop?.text
                        || (decided ? `The workflow already ended cycle ${decided}; this turn was not run.` : "Stopped by user") } as TurnResult;
                }
                // Fold carried steers (before the prompt; they replace the
                // carried-steers wake prompt) and steers accepted for this
                // turn before it started (after the prompt). Never recorded again.
                if (tc.carried.length > 0) {
                    tc.carriedText = tc.carried.map((c) => c.text).join("\n\n");
                    tc.carriedTaken = true;
                }
                const openSteers = open.filter((c) => c.kind === "steer");
                if (openSteers.length > 0) {
                    tc.foldedSteerText = openSteers.map((c) => c.text).join("\n\n");
                    start = Math.max(start, ...openSteers.map((c) => c.seq));
                }
                effectivePrompt = foldTurnControlText(effectivePrompt, tc.carriedText, tc.foldedSteerText);
                tc.startCursor = start;
                tc.live = new LiveTurnControl({
                    sessionId: input.sessionId,
                    turn: tc.turn,
                    start,
                    ...(workflowTurnVisit ? { admit: admitTurnControls } : {}),
                    abort: (reason) => sessionManager.abortWarmSessionTurn(input.sessionId, {
                        reason,
                        ...(input.turnIndex != null ? { expectedTurnIndex: input.turnIndex } : {}),
                        // A Stop also ends the commands this turn started.
                        cancelTurnTasks: true,
                    }),
                    record: async (eventType, data) => {
                        await catalog!.recordEvents(input.sessionId, [{ eventType, data }], workerNodeId);
                    },
                    trace: (message) => activityCtx.traceInfo(message),
                });
                void sessionManager.getTurnControlHub?.()?.register(tc.live);
            } else if (workflowFenceStore) {
                // No turn control: no Stop reaches a turn, but a turn whose visit is decided still does not run (the fence).
                workflowTurnVisit = await readWorkflowTurnVisit();
                if (workflowAgentTools && workflowTurnVisit?.nodeExecutionId) workflowAgentTools.nodeExecutionId = workflowTurnVisit.nodeExecutionId;
                const decided = await decidedAtAdmission();
                if (decided) {
                    session.closeWorkflowTools();
                    // Review TH-4 (#382): as above, a cancelled activity returns cancelled.
                    if (lockCut()) return { type: "cancelled" } as TurnResult;
                    await session.endSandboxCommandsOfTurn?.({ turnIndex: input.turnIndex ?? 0, turnName: input.turnName, mayAct: () => !lockCut() });
                    await drainPendingEventWrites();
                    if (lockCut()) return { type: "cancelled" } as TurnResult;
                    notRunAtAdmission = true;
                    activityCtx.traceInfo(`[runTurn] session=${input.sessionId} not run: its workflow visit ${decided} is decided`);
                    return { type: "stopped", reason: `The workflow already ended cycle ${decided}; this turn was not run.` } as TurnResult;
                }
            }
            // Issue I1, review D-2: a later cycle whose earlier cycles' conversation was lost after their report (recorded when
            // their turn ended, before this one started) is told so instead of being told those cycles are above.
            if (workflowFenceStore && workflowTurnVisit?.nodeExecutionId && !workflowTurnVisit.inherited
                && effectivePrompt.includes(WORKFLOW_AGENT_CYCLE_MEMORY_WORDS)) {
                const visit = workflowTurnVisit.nodeExecutionId;
                const lost = await cmsRetryCritical(`runTurn.cyclesLost session=${input.sessionId}`,
                    () => workflowFenceStore.readAgentCyclesLostBefore(input.sessionId, visit), (msg) => activityCtx.traceInfo(msg));
                if (lost && lost.lost.length > 0) {
                    lostCycles = lost;
                    effectivePrompt = withLostCycles(effectivePrompt);
                    activityCtx.traceInfo(`[runTurn] session=${input.sessionId}: cycle ${lost.cycle} is told cycles ${lost.lost.join(",")} were lost`);
                }
            }

            activityCtx.traceInfo(`[runTurn] invoking ManagedSession.runTurn for ${input.sessionId}`);

            // Record turn_started CMS event
            if (catalog) {
                trackEventWrite(cmsRetryBestEffort(
                    `runTurn.recordEvent turn_started session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.turn_started",
                        data: { iteration: input.turnIndex ?? 0 },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                ));
            }

            // ── Image attachments: resolve refs → blobs, vision-gated ────────
            // Bytes are fetched HERE (inside the activity) so the durable wire
            // carries only refs. Every drop is explicit: an omission note is
            // appended to the prompt and a runtime.attachment_dropped event is
            // recorded — the model is never sent a payload it cannot see, and
            // the operator is never silently ignored.
            // Images held with stashed prompts come first, matching the
            // order the stashed text is folded in above.
            const requestedAttachments = sanitizePromptAttachmentRefs([
                ...(Array.isArray(input.stashedAttachments) ? input.stashedAttachments : []),
                ...(Array.isArray(input.attachments) ? input.attachments : []),
            ]);
            const turnAttachmentBlobs: Array<{ data: string; mimeType: string; displayName?: string }> = [];
            if (requestedAttachments.length > 0) {
                const droppedAttachments: Array<{ filename: string; contentType: string; reason: string }> = [];
                let visionInfo: Awaited<ReturnType<SessionManager["getModelVisionInfo"]>> | null = null;
                let visionLookupError: string | undefined;
                try {
                    // Consult the catalog on the session's OWN client — the
                    // same token the blobs will ride out on. Deployments that
                    // run sessions on per-user/system Copilot keys have no
                    // meaningful default token (it may be a seed sentinel).
                    const runWorkspaceAttach = (runConfig as ManagedSessionConfig).workspace
                        || (runConfig as ManagedSessionConfig).workspaceAttach?.homeIsWorkingFolder
                        ? (runConfig as ManagedSessionConfig).workspaceAttach
                        : undefined;
                    const visionWorkspaceRoot = runWorkspaceAttach?.root;
                    // The model this turn runs on (catalog-adopted), not the orchestration's copy.
                    visionInfo = await sessionManager.getModelVisionInfo(runConfig.model, {
                        sessionId: input.sessionId,
                        ...(visionWorkspaceRoot ? { workspaceRoot: visionWorkspaceRoot } : {}),
                    });
                    if (visionInfo?.lookupError) {
                        visionLookupError = visionInfo.lookupError;
                    }
                } catch (err: any) {
                    // A refusal of this session's own credential refuses the whole turn; the images are never checked
                    // on another credential and the turn does not continue without them.
                    if (err instanceof IdentitySessionError) throw err;
                    visionLookupError = err?.message ?? String(err);
                }
                if (visionLookupError) {
                    const failedModel = visionInfo?.modelId || runConfig.model || "current model";
                    traceWarn(`[runTurn] vision-capability lookup failed for ${failedModel}: ${visionLookupError}`);
                    for (const ref of requestedAttachments) {
                        droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "vision_check_failed" });
                    }
                } else if (!visionInfo?.vision) {
                    for (const ref of requestedAttachments) {
                        droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "no_vision_support" });
                    }
                } else {
                    const perImageCap = Math.min(ATTACHMENT_MAX_BYTES, visionInfo.maxImageBytes || Number.POSITIVE_INFINITY);
                    const maxImages = Math.min(requestedAttachments.length, visionInfo.maxImages || requestedAttachments.length);
                    let totalBytes = 0;
                    for (const ref of requestedAttachments) {
                        if (turnAttachmentBlobs.length >= maxImages) {
                            droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "too_many_images" });
                            continue;
                        }
                        const mediaTypeOk = IMAGE_ATTACHMENT_CONTENT_TYPES.has(ref.contentType)
                            && (!visionInfo.supportedMediaTypes || visionInfo.supportedMediaTypes.includes(ref.contentType));
                        if (!mediaTypeOk) {
                            droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "type_rejected" });
                            continue;
                        }
                        if (!artifactStore) {
                            droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "store_unavailable" });
                            continue;
                        }
                        try {
                            const download = await artifactStore.downloadArtifact(input.sessionId, ref.filename);
                            const body: Buffer = download.body;
                            if (body.length > perImageCap || totalBytes + body.length > ATTACHMENTS_MAX_TOTAL_BYTES) {
                                droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "size_exceeded" });
                                continue;
                            }
                            totalBytes += body.length;
                            turnAttachmentBlobs.push({
                                data: body.toString("base64"),
                                mimeType: download.contentType || ref.contentType,
                                displayName: ref.filename,
                            });
                        } catch (err: any) {
                            activityCtx.traceInfo(`[runTurn] attachment fetch failed for ${ref.filename}: ${err?.message ?? err}`);
                            droppedAttachments.push({ filename: ref.filename, contentType: ref.contentType, reason: "fetch_failed" });
                        }
                    }
                }
                if (droppedAttachments.length > 0) {
                    const modelLabel = visionInfo?.modelId || runConfig.model || "current model";
                    const noteLines = droppedAttachments.map((d) => {
                        if (d.reason === "no_vision_support") {
                            return `[image attachment '${d.filename}' omitted — model '${modelLabel}' does not support image input]`;
                        }
                        if (d.reason === "vision_check_failed") {
                            return `[image attachment '${d.filename}' omitted — vision capability check failed for model '${modelLabel}']`;
                        }
                        return `[image attachment '${d.filename}' omitted — ${d.reason.replace(/_/g, " ")}]`;
                    });
                    effectivePrompt = `${effectivePrompt}\n\n${noteLines.join("\n")}`;
                    if (catalog) {
                        trackEventWrite(cmsRetryBestEffort(
                            `runTurn.recordEvent attachment_dropped session=${input.sessionId}`,
                            () => catalog!.recordEvents(input.sessionId, droppedAttachments.map((d) => ({
                                eventType: "runtime.attachment_dropped",
                                data: {
                                    ...d,
                                    modelId: visionInfo?.modelId ?? null,
                                },
                            })), workerNodeId),
                            (msg) => activityCtx.traceInfo(msg),
                        ));
                    }
                    activityCtx.traceInfo(
                        `[runTurn] dropped ${droppedAttachments.length}/${requestedAttachments.length} image attachment(s): `
                        + droppedAttachments.map((d) => `${d.filename}(${d.reason})`).join(", "),
                    );
                }
            }

            // Session workspaces (section 4.10): an optional extra folder that
            // could not be attached is left out of this turn; say so.
            const extrasUnavailable = (runConfig as ManagedSessionConfig).workspaceAttach?.extrasUnavailable ?? [];
            const extrasAttached = (runConfig as ManagedSessionConfig).workspaceAttach?.extras ?? [];
            // One that was missing in this handle's last turn and is back now:
            // a warm CLI still lists the folders it started with.
            const extrasBack = typeof session?.noteExtraAvailability === "function"
                ? session.noteExtraAvailability(extrasUnavailable.map((missing) => missing.name), extrasAttached.map((extra) => extra.name))
                : [];
            const homeAway = (runConfig as ManagedSessionConfig).workspaceHomeAway;
            // The portal asks for these folders itself, and shows which one is missing.
            if (homeAway) turnDefaults = turnCapturedDefaults;
            const availabilityNotes = [
                ...(homeAway ? [`Your own folder${turnWorkspace ? ` (root "${turnWorkspace.root}"${turnWorkspace.folder ? `, folder "${turnWorkspace.folder}"` : ""})` : ""} is not available in this turn `
                    + `(${homeAway.code}: ${homeAway.message}). ${homeAway.inPod
                        ? "The session's sandbox has it since its start, but commands that use it can fail. "
                        : "This turn runs in an empty folder of the session's sandbox, with no extra folders: files written there are gone after the sandbox stops. "}`
                    + "Tell the user if the task needs their folder."] : []),
                ...extrasUnavailable.map((missing) => `Extra folder "${missing.name}" (root ${missing.root}${missing.folder ? `, folder ${missing.folder}` : ""}) is not available this turn: `
                    + `${missing.code}: ${missing.message}. Do not use its path in this turn.`),
                ...extrasAttached.filter((extra) => extrasBack.includes(extra.name))
                    .map((extra) => `Extra folder "${extra.name}" is available again at ${extra.path}.`),
            ];
            if (availabilityNotes.length > 0) {
                const note = availabilityNotes.join("\n");
                const split = splitSystemContextBlock(effectivePrompt);
                effectivePrompt = appendSystemContextBlock(split.prompt, split.note ? `${split.note}\n\n${note}` : note);
            }

            // The record's folders this turn opened, recorded when they change
            // and before the model runs, so the portal's Workspace tab can
            // serve them during this turn.
            const openedAttach = (runConfig as ManagedSessionConfig).workspaceAttach;
            const openedRecord = runConfig.workspace;
            if (openedRecord && openedAttach && typeof session?.getRecordedOpened === "function") {
                const extraPaths = Object.fromEntries((openedAttach.extras ?? [])
                    .filter((extra) => Object.prototype.hasOwnProperty.call(openedRecord.extra ?? {}, extra.name))
                    .map((extra) => [extra.name, extra.path]));
                await noteWorkspaceOpened(session, input.sessionId, input.workspaceRevision ?? 1, { path: openedAttach.path, extraPaths }, (msg) => activityCtx.traceInfo(msg));
            }

            // Section 4.11: even an empty resolution is durable. It proves a
            // real turn completed with no provider folders, rather than that
            // defaults have not been resolved yet.
            if (workspaceConfig.workspaceDefaults !== null && typeof session?.getRecordedDefaults === "function") {
                await noteWorkspaceDefaults(session, input.sessionId, input.workspaceRevision ?? 1, turnDefaults,
                    turnCapturedDefaults, (msg) => activityCtx.traceInfo(msg));
            }

            // Session workspaces (section 4.6): the repo agents and skills this
            // handle adopted, recorded when new or changed; the model is told
            // in this turn's system-context block.
            if ((runConfig as ManagedSessionConfig).workspaceAttach && typeof session?.getRecordedAdoption === "function") {
                const isManagedAdoption = catalogSessionRow?.toolsSandboxKind === "dedicated" || catalogSessionRow?.toolsSandboxKind === "shared";
                const note = await noteWorkspaceAdoption(session, input.sessionId, input.workspaceRevision ?? 1, (msg) => activityCtx.traceInfo(msg), isManagedAdoption);
                if (note) {
                    const split = splitSystemContextBlock(effectivePrompt);
                    effectivePrompt = appendSystemContextBlock(split.prompt, split.note ? `${split.note}\n\n${note}` : note);
                    if (catalog) {
                        await cmsRetryBestEffort(
                            `runTurn.recordEvent workspace-adoption-note session=${input.sessionId}`,
                            () => catalog!.recordEvents(input.sessionId, [{
                                eventType: "system.message",
                                data: { content: note, workspaceAdoption: true },
                            }], workerNodeId),
                            (msg) => activityCtx.traceInfo(msg),
                        );
                    }
                }
            }

            // F-C3: a root session's system-only turn (a child digest, a wake) whose model answers nothing ends completed.
            const quietSystemOnly = isQuietSystemOnlyTurn({
                prompt: input.prompt, bootstrap: input.bootstrap, parentSessionId: input.parentSessionId, requiredTool: input.requiredTool,
                systemContextInPrompt: input.config?.systemContextInPrompt === true, stashedPrompts: (input as any).stashedPrompts,
                foldedText: Boolean(tc?.carriedText || tc?.foldedSteerText), intake: turnIntake !== null,
                attachments: requestedAttachments.length,
            });
            // Owner "No response" dump (2026-11-06): so does a root session's turn that answers only workflow notices that
            // say they need no answer.
            const quietWorkflowNotice = !quietSystemOnly && isQuietWorkflowNoticeTurn({
                prompt: input.prompt, parentSessionId: input.parentSessionId, requiredTool: input.requiredTool,
                systemContextInPrompt: input.config?.systemContextInPrompt === true, sender: (input as any).sender,
                stashedPrompts: (input as any).stashedPrompts, foldedText: Boolean(tc?.carriedText || tc?.foldedSteerText),
                intakeTexts: turnIntake ? turnIntake.items.map(item => item.text) : null, attachments: requestedAttachments.length,
            });
            const quietEmptyAnswer = quietSystemOnly || quietWorkflowNotice;
            // Owner decision Q2 (workflow/agent-reminder.ts): an agent state's own child is reminded inside its turn
            // when the turn would end with nothing pending. The gate ManagedSession asks: no cron or cron_at schedule is
            // active (this session's published status, unless the turn queued a cancel), then the store checks the step
            // and records the reminder (recordAgentReminder).
            const reminderStore = workflowAgentChild && workflowRequestTurn && catalog?.workflowStore ? catalog.workflowStore() : null;
            const stepReminder: TurnOptions["stepReminder"] | undefined = reminderStore
                ? {
                    check: async ({ scheduleCancelled }) => {
                        if (!scheduleCancelled && !resetsWorkflowSchedule()) {
                            const { duroxideClient } = await workflowBridgeHost();
                            if (publishedScheduleActive(await duroxideClient.getStatus(`session-${input.sessionId}`))) {
                                return { remind: false, reason: "schedule" };
                            }
                        }
                        // A continued session's turn is reminded only of its own visit (RT-3): the turn visit read at its start.
                        const record = await reminderStore.recordAgentReminder({ childSessionId: input.sessionId, turn: input.turnIndex ?? 0,
                            ...(workflowTurnVisit ? { visit: workflowTurnVisit.nodeExecutionId } : {}) });
                        activityCtx.traceInfo(`[runTurn] session=${input.sessionId} step reminder: ` + (record.recorded
                            ? `${record.repeat ? "again " : ""}${record.n} of ${record.max} for step ${record.nodeExecutionId}` : `none (${record.reason})`));
                        if (!record.recorded) return { remind: false, reason: record.reason };
                        await Promise.all(pendingWorkflowToolCalls);
                        const requiredTools = await reminderStore.readAgentRequiredTools(record.nodeExecutionId);
                        const missingTools = await reminderStore.readAgentMissingTools(record.nodeExecutionId);
                        return { remind: true, n: record.n, max: record.max, stateId: record.stateId,
                            ...(record.cycle ? { cycle: record.cycle } : {}), requiredTools, missingTools };
                    },
                }
                : undefined;
            // One turn's tool call counts (the decide per-turn cap), shared by the first run and every recovery re-run.
            const toolCallCounts = new Map<string, number>();
            const runTurnWithPrompt = async (targetSession: any, prompt: string) => {
                throwIfDrainCut("before the model run");
                // Workflow intake (runTurnV5, design 5.5; exposure protocol
                // revision 2, section 4): the carried items come before
                // whatever prompt this attempt finally sends, after any stash
                // or bootstrap replacement: the first run's and each recovery
                // re-run's alike, each admitted by the store before its send.
                // A refused run sends that prompt without them. The model
                // session says when a request that includes them is about to
                // be issued (review W2-WIT1). Each run keeps its own evidence
                // (review of c1bda7a2, W1). The activity's cancellation outlives
                // every run and the poll (review of c1bda7a2, W2): read again
                // before a run starts and by the model session immediately
                // before each of its sends, a cancelled activity starts no run
                // and sends nothing.
                const notes = await readSessionNotesOnce();
                const visit = workflowTurnVisit ? workflowTurnVisit.nodeExecutionId : workflowAgentTools?.nodeExecutionId;
                // After the decision of this step, the turn starts no command in the sandbox. This holds also for an agent that
                // the agent of the step started. If the agent of the step goes on, the turns after the decision are free.
                const agentRoot = workflowLineage?.agentRoot;
                const inSandbox = catalogSessionRow?.toolsSandboxKind === "dedicated" || catalogSessionRow?.toolsSandboxKind === "shared";
                const stepOfCommands = workflowAgentChild ? visit
                    : agentRoot && inSandbox && (!workflowAgentSessionContinues(agentRoot)
                        || (await catalog?.workflowStore?.().readNodeExecution(agentRoot.nodeExecutionId))?.state === "pending") ? agentRoot.nodeExecutionId : null;
                const requiredTools = visit && workflowAgentChild && catalog?.workflowStore
                    ? await catalog.workflowStore().readAgentRequiredTools(visit) : [];
                workflowRequiredToolNames = new Set(requiredTools);
                const missingTools = visit && requiredTools.length && catalog?.workflowStore
                    ? await catalog.workflowStore().readAgentMissingTools(visit) : [];
                const requirements = requiredTools.length
                    ? `\n\n[WORKFLOW: Before completing this cycle with an outcome, call each required tool: ${requiredTools.join(", ")}. `
                        + `Not called in this cycle: ${missingTools.length ? missingTools.join(", ") : "none"}. `
                        + "If a required tool is unavailable, complete with error execution_failed and say why.]"
                    : "";
                const notedPrompt = (notes.text ? `${notes.text}\n\n${prompt}` : prompt) + requirements;
                const modelPrompt = turnIntake ? composeIntakePrompt(notedPrompt, turnIntake) : notedPrompt;
                let intakeAdmission: NonNullable<TurnOptions["intakeAdmission"]> | undefined;
                if (turnIntake) {
                    const run: NonNullable<typeof intakeRun> = { included: false, refused: null };
                    intakeRun = run;
                    // The activity's cancellation, latched: once read true it stays so for every later run and send of this
                    // activity, and its tail returns cancelled, as when the poll observes it.
                    const eligible = () => !lockCut();
                    if (!eligible()) {
                        traceWarn(`[runTurn] activity cancelled for ${input.sessionId}; this run of the attempt does not start, and nothing is sent`);
                        return { type: "error", message: INTAKE_ENDED_BEFORE_SEND_MESSAGE } as TurnResult;
                    }
                    // Review PRR-2: a refused intake omits only its Workflow items; the session's notes stay in the prompt (they are
                    // marked read when this turn succeeds).
                    intakeAdmission = intakeAdmissionFor(notedPrompt, run, eligible);
                }
                // Again right before the send: the lookups above await, and the drain can cancel the attempt meanwhile.
                throwIfDrainCut("before the send");
                // Review SF-3 (#382): so can a lost lock or a terminal cancel; a cancelled activity starts no run.
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunCut
                if (lockCut()) {
                    traceWarn(`[runTurn] activity cancelled for ${input.sessionId} before the send; this run does not start, and nothing is sent`);
                    return { type: "cancelled" } as TurnResult;
                }
                const ran = await targetSession.runTurn(modelPrompt, {
                    ...(intakeAdmission ? { intakeAdmission } : {}),
                    mayStillSend: () => !lockCut(),
                    onEvent,
                    trace: traceWarn,
                    liveTurn: liveTurnEnabled,
                    modelSummary,
                    bootstrap: input.bootstrap,
                    ...(quietEmptyAnswer ? { quietEmptyAnswer: true } : {}),
                    ...(quietWorkflowNotice ? { quietEmptyAnswerKind: "workflow_notice" as const } : {}),
                    // PR 270: a Workflow agent session's turn ends as an error on a session.error, even after text.
                    ...(workflowAgentChild ? { sessionErrorEndsTurn: true } : {}),
                    requiredTool: input.requiredTool,
                    ...(workflowAgentChild ? { workflowRequiredTools: requiredTools } : {}),
                    ...(stepReminder ? { stepReminder } : {}),
                    cycleOrigin: input.cycleOrigin,
                    ...((input as any).sender !== undefined ? { messageSender: (input as any).sender } : {}),
                    turnIndex: input.turnIndex,
                    ...(input.turnName ? { turnName: input.turnName } : {}),
                    ...(input.earlierTurnNames ? { earlierTurnNames: input.earlierTurnNames } : {}),
                    ...(tc ? { turnAttempt: tc.attemptId } : {}),
                    ...(stepOfCommands ? { workflowStep: stepOfCommands } : {}),
                    toolCallCounts,
                    controlToolBridge,
                    ...(turnAttachmentBlobs.length > 0 ? { attachments: turnAttachmentBlobs } : {}),
                    ...(tc?.live ? { turnControl: tc.live } : {}),
                });
                if (!((ran.type === "error" || ran.type === "stopped") && ran.notRun)) {
                    promptSent = true;
                    conversationLost = ran.type === "error" && (ran.transportLoss === true || isLiveSessionLostErrorMessage(ran.message)
                        || isToolCallTranscriptCorruptionErrorMessage(ran.message));
                }
                // A run that returns after this worker began shutting down is not trusted, whatever it reports: the shutdown
                // aborts running sessions, and an aborted run can return as completed. Its turn result is neither written
                // back nor committed. A later attempt runs the turn again unless another attempt already saved a result (a
                // workspace session gets the partial-changes note). Events already recorded and the run's tool effects
                // remain. A genuine completion that returns this late is dropped the same way, as a crash at that moment
                // would drop it.
                if ((sessionManager.shutdownCount?.() ?? 0) !== shutdownsAtStart) {
                    sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
                    traceWarn(`[runTurn] session=${input.sessionId}: this worker began shutting down during the model run `
                        + `(it returned ${ran.type}); the attempt's result is not saved`);
                    throw new Error(TURN_CUT_BY_SHUTDOWN_MESSAGE);
                }
                throwIfDrainCut("after the model run");
                // Review RT-F1: a model run aborted after a turn-control failure that did not settle (or, review R2-2 of
                // issue I1, a run a Stop settled by force) is not reused or saved live: its warm session is dropped
                // (destroyed, so the CLI stops and flushes) before the snapshot is committed and the session lock is released.
                const unsettled = (targetSession as { takeUnsettledRun?: () => boolean }).takeUnsettledRun;
                if (typeof unsettled === "function" && unsettled.call(targetSession)) {
                    runForcedSettled = true;
                    traceWarn(`[runTurn] session=${input.sessionId}: the model run did not settle after its abort; dropping its warm session`);
                    try {
                        // Review R3-3: bounded, so the session lock is released even when the CLI does not answer the disconnect.
                        activeSession = null;
                        await sessionManager.invalidateWarmSession(input.sessionId, { lockHeld: true, destroyDeadlineMs: DROPPED_TURN_DESTROY_DEADLINE_MS });
                    } catch (err: any) {
                        // Review RT-F1-L1: the unsettled session is never committed or reused. invalidateWarmSession forgets
                        // the handle whatever fails; this attempt fails (retryable) so nothing of it is saved.
                        throw new Error(`The model run aborted after a turn-control failure did not settle, and its warm session `
                            + `could not be dropped cleanly: ${err?.message ?? err}. The turn is retried.`);
                    }
                }
                return ran;
            };

            if (tc) await faultPointAsync("turn.control.before-send", { sessionId: input.sessionId });
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunOk, RunErr, RunStop, RunDead
            let result = await runTurnWithPrompt(session, effectivePrompt);

            // Issue I1 (reviews R1-3, R2-1): a turn whose Workflow visit is decided (its result was recorded in this turn, in
            // any of its runs, or its visit closed meanwhile) is not replayed after a lost live session or a corrupted
            // transcript: the replay would run the visit's task again with its tools open. Each recovery checks before it
            // resets anything, and again just before its model run. The turn ends as stopped instead, as a Stop would end it:
            // nothing of it is committed (the next turn starts from the last committed snapshot), and it is not retried. A
            // store that cannot be read fails the turn (it is retried, and the turn-start fence reads the visit again).
            const visitDecidedNow = async (): Promise<boolean> => visitDecidedThisTurn || await storedTurnVisitDecided() === true;
            const notRunAgain = async (why: string): Promise<TurnResult> => {
                // Review TH-3 (#382): a cancelled activity drops no warm session and is not recorded as not run again: its
                // tail returns cancelled, and a lost lock's retry decides the visit afresh.
                if (lockCut()) return { type: "cancelled" } as TurnResult;
                notRunAgainRan = true;
                traceWarn(`[runTurn] session=${input.sessionId}: the turn's workflow visit is decided; it is not run again after: ${why}`);
                activeSession = null;
                await sessionManager.invalidateWarmSession(input.sessionId, { lockHeld: true, destroyDeadlineMs: DROPPED_TURN_DESTROY_DEADLINE_MS }).catch((err: any) =>
                    traceWarn(`[runTurn] warm-session invalidation failed (non-fatal): ${err?.message ?? err}`));
                return { type: "stopped", reason: "The workflow step's result is recorded; the rest of its turn was lost with its "
                    + "Copilot session, so the turn was not run again." } as TurnResult;
            };
            const replayable = (): boolean => result.type === "error" && (result as any).transportLoss !== true
                && (isLiveSessionLostErrorMessage((result as any).message) || isToolCallTranscriptCorruptionErrorMessage((result as any).message));
            // Review SF-3 (#382): a cancelled activity recovers nothing (no warm-session drop, no new run); its tail returns cancelled.
            if (!lockCut() && replayable() && await visitDecidedNow()) result = await notRunAgain((result as any).message);

            if (result.type === "error" && isLiveSessionLostErrorMessage((result as any).message) && !lockCut()) {
                activityCtx.traceInfo(
                    `[runTurn] live Copilot session lost for ${input.sessionId}; invalidating warm session and attempting recovery`,
                );

                activeSession = null;
                await sessionManager.invalidateWarmSession(input.sessionId, { lockHeld: true }).catch((err: any) => {
                    activityCtx.traceInfo(`[runTurn] warm-session invalidation failed (non-fatal): ${err?.message ?? err}`);
                });

                if (catalog) {
                    await drainPendingEventWrites();
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent system.message-recovery session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "system.message",
                            data: {
                                content:
                                    "The runtime recovered this session after the worker lost the live Copilot session. " +
                                    "Some very recent in-memory state may have been lost.",
                            },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }

                try {
                    session = await sessionManager.getOrCreate(input.sessionId, runConfig, {
                        turnIndex: input.turnIndex,
                        transcriptEpoch: input.transcriptEpoch ?? 0,
                        trace,
                        lockHeld: true,
                        ...(workflowAgentTools ? { workflowAgentTools } : {}),
                    });
                    activeSession = session;
                } catch (err: any) {
                    if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
                        return await returnToolsSandboxRefusal(err);
                    }
                    const recoveryMessage = err?.message || String(err);
                    const fatalMessage = isMissingSessionStateErrorMessage(recoveryMessage)
                        ? buildUnrecoverableSessionLossMessage(
                            input.sessionId,
                            stripMissingSessionStatePrefix(recoveryMessage),
                        )
                        : buildUnrecoverableSessionLossMessage(input.sessionId, recoveryMessage);
                    activityCtx.traceInfo(`[runTurn] unrecoverable session loss for ${input.sessionId}: ${fatalMessage}`);
                    return await failForMissingState(fatalMessage);
                }

                // The first run got all of this, and its conversation is lost: the prompt with the held prompts, the folder notes and the steers.
                const recoveredPrompt = mergePromptSections([SESSION_RECOVERY_NOTICE, effectivePrompt]) || effectivePrompt;
                // Turn control: the lost conversation took any steers applied
                // to it; count from the start again so turn end carries them.
                tc?.live?.conversationLost();
                result = await visitDecidedNow()
                    ? await notRunAgain("a lost live Copilot session")
                    : await runTurnWithPrompt(session, recoveredPrompt);

                if (result.type === "error" && isLiveSessionLostErrorMessage((result as any).message)) {
                    const fatalMessage = buildUnrecoverableSessionLossMessage(input.sessionId, (result as any).message);
                    activityCtx.traceInfo(`[runTurn] recovery re-run still reported lost session for ${input.sessionId}: ${fatalMessage}`);
                    return await failForMissingState(fatalMessage);
                }
            }

            // Issue 329: the turn lost its Copilot runtime (the process exited, or its connection closed or was
            // disposed). The warm session can never run again: drop it now, so no later turn or teardown on this
            // worker reuses it. The commit below leaves the turn sentinel dirty (session-lifecycle runTurnCommit), and
            // the orchestration's connection-closed retry resumes on a fresh runtime from the last committed snapshot.
            // Review S1: ManagedSession's typed flag decides it; the text only shapes the message the frozen
            // orchestrations' connection-closed check reads.
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunDead
            if (result.type === "error" && (result as any).transportLoss === true) {
                const lostMessage = transportLossMessage(String((result as any).message));
                traceWarn(`[runTurn] session=${input.sessionId}: the Copilot runtime connection was lost; dropping the warm session (${lostMessage})`);
                activeSession = null;
                await sessionManager.invalidateWarmSession(input.sessionId, {
                    lockHeld: true,
                    destroyDeadlineMs: TRANSPORT_LOSS_DESTROY_DEADLINE_MS,
                }).catch((err: any) => {
                    traceWarn(`[runTurn] warm-session invalidation after a transport loss failed (non-fatal): ${err?.message ?? err}`);
                });
                result = { ...result, message: lostMessage } as TurnResult;
            }

            // The live-session recovery's own run may have reported the result (review R2-1), unless the activity is cancelled.
            if (!lockCut() && replayable() && await visitDecidedNow()) result = await notRunAgain((result as any).message);

            const transcriptCorrupted = result.type === "error" && isToolCallTranscriptCorruptionErrorMessage((result as any).message);
            if (transcriptCorrupted) throwIfDrainCut("before a transcript reset");
            // Review SF-3/SF-4 (#382): a cancelled activity (a lost lock or a terminal cancel) never resets the stored session
            // state (the reset deletes the store snapshot a retry resolves from) and starts no new run; its tail returns
            // cancelled.
            if (transcriptCorrupted && !lockCut()) {
                const transcriptError = (result as any).message;
                activityCtx.traceInfo(
                    `[runTurn] corrupted live Copilot transcript for ${input.sessionId}; resetting stored session state and attempting fresh-session replay`,
                );

                activeSession = null;
                await sessionManager.resetSessionState(input.sessionId, { lockHeld: true }).catch((err: any) => {
                    activityCtx.traceInfo(`[runTurn] stored-session reset failed (non-fatal): ${err?.message ?? err}`);
                });

                await drainPendingEventWrites();
                await recordLossyHandoffEvent(
                    catalog,
                    input.sessionId,
                    workerNodeId,
                    {
                        cause: "corrupted_tool_call_transcript_during_run_turn",
                        message:
                            "The runtime detected an inconsistent live Copilot transcript and recreated a fresh session to replay the pending turn.",
                        detail: transcriptError,
                        error: transcriptError,
                        recoveryMode: "fresh_session_replay",
                        nextStep: "replay_pending_turn_with_recreated_copilot_session",
                        ...(input.turnIndex != null ? { iteration: input.turnIndex } : {}),
                    },
                    (failureMessage) => activityCtx.traceInfo(`[runTurn] ${failureMessage}`),
                );

                if (catalog) {
                    await cmsRetryBestEffort(
                        `runTurn.recordEvent system.message-corrupted-transcript session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "system.message",
                            data: {
                                content:
                                    "The runtime recreated this session after the live Copilot transcript became inconsistent. " +
                                    "Some recent in-memory work may be missing or partially executed.",
                            },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }

                try {
                    session = await measureLifecycle("hydration", () => sessionManager.getOrCreate(input.sessionId, runConfig, {
                        turnIndex: 0,
                        transcriptEpoch: input.transcriptEpoch ?? 0,
                        trace,
                        lockHeld: true,
                        ...(workflowAgentTools ? { workflowAgentTools } : {}),
                    }), () => "lossy_handoff");
                    activeSession = session;
                } catch (err: any) {
                    if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
                        return await returnToolsSandboxRefusal(err);
                    }
                    const recoveryMessage = err?.message || String(err);
                    const fatalMessage =
                        `Live Copilot transcript became inconsistent for ${input.sessionId}, and fresh-session recovery failed. ${recoveryMessage}`;
                    activityCtx.traceInfo(`[runTurn] unrecoverable corrupted transcript for ${input.sessionId}: ${fatalMessage}`);
                    // Review TH-7 (#382): a cancelled activity returns no fatal result.
                    if (lockCut()) return { type: "cancelled" } as TurnResult;
                    return { type: "error", message: fatalMessage } as TurnResult;
                }

                const recoveredPrompt = mergePromptSections([CORRUPTED_TRANSCRIPT_REPLAY_NOTICE, effectivePrompt]) || effectivePrompt;
                // Turn control: the lost conversation took any steers applied
                // to it; count from the start again so turn end carries them.
                tc?.live?.conversationLost();
                result = await visitDecidedNow()
                    ? await notRunAgain("an inconsistent live Copilot transcript")
                    : await runTurnWithPrompt(session, recoveredPrompt);
            }

            if (
                input.parentSessionId
                && result.type === "completed"
                && typeof result.content === "string"
                && /^QUESTION FOR PARENT:/i.test(result.content.trim())
            ) {
                result = {
                    ...result,
                    type: "wait",
                    seconds: 60,
                    reason: "waiting for parent answer",
                    content: result.content.trim(),
                } as TurnResult;
            }
            activityCtx.traceInfo(`[runTurn] ManagedSession.runTurn completed for ${input.sessionId} type=${result.type}`);

            // Drain event writes before the atomic post-turn writeback records
            // session.turn_completed.
            //
            // Ordering matters here: every per-event CMS write fired by the
            // SDK's onEvent callback (assistant.message, tool calls, usage,
            // etc.) must land in `session_events` with a smaller `seq` than
            // `session.turn_completed`, otherwise downstream consumers that
            // walk events in seq order (e.g. cms-seq-nodemap) see the turn
            // close before its own assistant.message.
            //
            // `runTurn` resolves once the SDK has emitted its final events,
            // but the corresponding `recordEvents` calls were dispatched
            // fire-and-forget. We therefore:
            //   1. Sleep 100ms to let any straggler onEvent callbacks fire
            //      and enqueue their CMS write (quiesce window).
            //   2. Drain `pendingEventWrites` and await all of them with
            //      allSettled — failed writes were already logged inline,
            //      we only need the ordering guarantee.
            //   3. Await the turn_completed insert so subsequent activity
            //      logic and any immediate CMS readers see a consistent tail.
            //
            // The 100ms is a deliberate, bounded pause. If it ever needs to
            // grow, prefer a real "SDK turn fully flushed" signal over a
            // larger sleep.
            if (catalog) {
                await new Promise((resolve) => setTimeout(resolve, 100));
                await closePendingEventWrites();
                // Deliberately do not await the live publisher here: an
                // ephemeral database write must never extend the durable turn
                // commit path. Its in-flight promise retains the publisher
                // long enough to deliver the final latest-value snapshot.
            }

            if (tc?.live) {
                tc.live.retire();
                sessionManager.getTurnControlHub?.()?.unregister(tc.live);
            }
            // A drain cut is not saved (see drainCut), and neither is a lost lock's cancelled result (runTurnCommit): the
            // retry runs the turn again. Review TH-7 (#382): this is the T-1 boundary, so it reads the cancellation now, not
            // the poll's last sample; a cancellation after this point leaves the result to the commit.
            throwIfDrainCut("before the CMS writeback");
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla CutBeforeSave
            if (lockCut()) return { type: "cancelled" };
            if (tc) await faultPointAsync("turn.control.before-writeback", { sessionId: input.sessionId });
            throwIfDrainCut("at the CMS writeback");

            // ── Activity-level writeback: sync turn result → CMS ──
            // This lets listSessions() read entirely from CMS without
            // hitting duroxide for every session's customStatus.
            if (catalog) {
                const statusMap: Record<string, string> = {
                    completed: "idle", // orchestration decides idle vs completed; default to idle
                    wait: "waiting",
                    cron: "running",
                    input_required: "input_required",
                    error: "error",
                    cancelled: "idle",
                    stopped: "idle",
                    spawn_agent: "running",
                    message_agent: "running",
                    check_agents: "running",
                    wait_for_agents: "waiting",
                    list_sessions: "running",
                    complete_agent: "running",
                    cancel_agent: "running",
                    delete_agent: "running",
                };
                const liveStatus = statusMap[result.type] ?? "idle";
                const updates: import("./cms.js").SessionRowUpdates = {
                    state: liveStatus,
                    lastActiveAt: new Date(),
                };
                if (result.type === "error") {
                    updates.lastError = (result as any).message ?? null;
                    updates.waitReason = null;
                } else if (result.type === "wait") {
                    updates.waitReason = (result as any).reason ?? null;
                    updates.lastError = null;
                } else if (result.type === "input_required") {
                    updates.waitReason = (result as any).question ?? null;
                    updates.lastError = null;
                } else {
                    updates.waitReason = null;
                    updates.lastError = null;
                }
                const turnEndedAt = new Date();
                const sandboxTurn = sandboxTurnIdNow();
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla Wb
                const writebackHasControls = await cmsRetryBestEffort(
                    `runTurn.postTurn completeTurnWriteback state=${updates.state} session=${input.sessionId}`,
                    () => catalog!.completeTurnWriteback({
                        sessionId: input.sessionId,
                        // The session's bound agent. This was hardcoded null,
                        // which left session_turn_metrics.agent_id empty on
                        // every row ever written: fleet rollups papered over it
                        // by COALESCE-ing back through `sessions`, the hourly
                        // bucket proc's p_agent_id filter silently matched
                        // nothing, and per-agent attribution in dashboards read
                        // "not reported". runConfig carries the resolved
                        // identity (including the catalog self-heal for older
                        // sessions created before agentIdentity existed).
                        agentId: runConfig.agentIdentity ?? fallbackAgentIdentity ?? null,
                        model: turnTelemetry.observedModel ?? runConfig.model ?? null,
                        reasoningEffort: runConfig.reasoningEffort ?? null,
                        turnIndex: input.turnIndex ?? 0,
                        startedAt: turnStartedAt,
                        endedAt: turnEndedAt,
                        durationMs: Math.max(0, turnEndedAt.getTime() - turnStartedAt.getTime()),
                        tokensInput: turnTelemetry.tokensInput,
                        tokensOutput: turnTelemetry.tokensOutput,
                        tokensCacheRead: turnTelemetry.tokensCacheRead,
                        tokensCacheWrite: turnTelemetry.tokensCacheWrite,
                        toolCalls: turnTelemetry.toolCalls,
                        toolErrors: turnTelemetry.toolErrors,
                        toolNames: Array.from(turnTelemetry.toolNames).sort(),
                        resultType: result.type,
                        errorMessage: result.type === "error" ? ((result as any).message ?? null) : null,
                        workerNodeId: workerNodeId ?? null,
                        state: updates.state ?? "idle",
                        lastActiveAt: (updates.lastActiveAt as Date | undefined) ?? turnEndedAt,
                        lastError: updates.lastError ?? null,
                        waitReason: updates.waitReason ?? null,
                        currentIteration: input.turnIndex ?? 0,
                        ...(tc ? { attemptId: tc.attemptId } : {}),
                        ...(sandboxTurn !== undefined ? { sandboxTurnId: sandboxTurn } : {}),
                    }),
                    (msg) => activityCtx.traceInfo(msg),
                );
                if (tc) {
                    // P15: false skips T8; true or a failed write (undefined) runs it.
                    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Wb
                    tc.hasControls = writebackHasControls;
                    await faultPointAsync("turn.control.after-writeback", { sessionId: input.sessionId });
                }

                // A turn that began after the session was flagged "waiting on your approval" and finished
                // without asking again clears the flag. A turn that asked again re-flags it after it began.
                if (result.type !== "error" && result.type !== "cancelled" && result.type !== "stopped" && typeof catalog!.identityTokenStore === "function") {
                    try {
                        await catalog!.identityTokenStore().clearWaiting?.(input.sessionId, { before: turnStartedAt.getTime() });
                    } catch { /* the flag is advisory; a later wake or revoke clears it */ }
                }

                // ── settle the provider budget ───────────────────────
                //
                // Separate from the metrics writeback above on purpose: this
                // is the ACCOUNTING write, and it must be exactly once. Its
                // idempotence lives in the ledger's (session, turn) primary
                // key, so an activity retry that re-runs this whole block
                // charges nothing twice.
                //
                // It is settled against the provider ADMITTED at the top of
                // this turn, never re-resolved here: if a provider was
                // deleted while the model was working, the tokens were still
                // spent on the credential that was admitted, and that is what
                // the ledger should say.
                if (catalog?.providers) {
                    await cmsRetryBestEffort(
                        `runTurn.postTurn settleTurn session=${input.sessionId}`,
                        async () => {
                            const facts = await catalog!.providers!.sessionChargeFacts(input.sessionId);
                            await catalog!.providers!.settleTurn({
                                sessionId: input.sessionId,
                                turnIndex: input.turnIndex ?? 0,
                                providerName: admittedProvider.name,
                                modelQualified: admittedProvider.modelRef
                                    ?? runConfig.model ?? input.config.model ?? null,
                                ownerUserId: facts.ownerUserId,
                                chargeClass: admittedProvider.name
                                    ? (facts.isSystem ? "system" : "user")
                                    : "unattributed",
                                agentId: runConfig.agentIdentity ?? fallbackAgentIdentity ?? null,
                                tokensInput: turnTelemetry.tokensInput,
                                tokensOutput: turnTelemetry.tokensOutput,
                                tokensCacheRead: turnTelemetry.tokensCacheRead,
                                tokensCacheWrite: turnTelemetry.tokensCacheWrite,
                            });
                        },
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
            }

            return result;
            };

        // Session workspaces: every result from here on comes from a turn
        // that got past the workspace check (see WorkspaceAttachCarrier).
        // A body that throws (a rejected model run, a cut) while the drain cancelled the attempt marks the cut before the
        // session lock is released, so the idle release and the eviction sweep skip the session.
        const runBody = async (): Promise<TurnResult> => {
            try {
                return await executeTurnBody();
            } catch (error) {
                // Review TH-7 (#382): a fresh read, for its side effect only. A lost lock the poll had not yet sampled
                // still marks the cut before the session lock is released, so no graceful release or sweep takes the
                // unsaved dir. The error is handled as before.
                lockCut();
                if (drainCut()) {
                    sessionManager.markTurnCut?.(input.sessionId, turnGeneration);
                    throw error;
                }
                // Issue 329 (review S3): a body that threw because its Copilot runtime connection is gone (the warm
                // session's runtime exited, or the SDK's disconnect wording) drops the warm session like a returned
                // transport loss, and fails with the connection-closed wording so the orchestration takes that retry,
                // not the generic one. Nothing was committed, so the sentinel stays dirty for the retry to re-hydrate.
                const message = (error as any)?.message ?? String(error);
                const lost = sessionManager.get?.(input.sessionId)?.runtimeLost === true
                    || isCopilotTransportLossMessage(message);
                if (!lost) throw error;
                traceWarn(`[runTurn] session=${input.sessionId}: the turn threw after its Copilot runtime connection was lost; dropping the warm session (${message})`);
                activeSession = null;
                await sessionManager.invalidateWarmSession(input.sessionId, {
                    lockHeld: true,
                    destroyDeadlineMs: TRANSPORT_LOSS_DESTROY_DEADLINE_MS,
                }).catch((err: any) => {
                    traceWarn(`[runTurn] warm-session invalidation after a transport loss failed (non-fatal): ${err?.message ?? err}`);
                });
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla RunDead
                throw new Error(transportLossMessage(message));
            } finally {
                // Review S5 (#376): a bridge call still in flight after the attempt's body ends takes no further step.
                controlBridgeClosed = true;
                // Flush and close any buffered turn events on every exit/error path so no timer stays armed.
                await activeClosePendingEventWrites?.().catch(() => {});
                activeEventBatcher?.dispose();
            }
        };
        const fullBodyResult: TurnResult = (runConfig as ManagedSessionConfig).workspaceAttach
            ? { ...(await runBody()), workspaceAttached: true }
            : await runBody();
        // Whole-PR review P-9: the model run has returned, so the reply limit has nothing left to stop.
        if (replySettleTimer) { clearTimeout(replySettleTimer); replySettleTimer = null; }
        // All calls of the turn have returned now. A command in a sandbox does not keep its turn open, so the next cycle could meet it.
        await (endSandboxCommands as (() => Promise<void>) | null)?.();

        // The result is stored durably twice: as this activity's result (the
        // orchestration history) and in .ps-turn-commit.json (the session
        // snapshot). Keep only the events the orchestration reads; the CMS
        // already has every event from onEvent (issue #121).
        const bodyResult: TurnResult = withIntakeWitness(keepOrchestrationTurnEvents(resetsWorkflowSchedule()
            ? { ...fullBodyResult, queuedActions: [{ type: "cron", action: "cancel" },
                ...("queuedActions" in fullBodyResult ? fullBodyResult.queuedActions ?? [] : [])] }
            : fullBodyResult));
        const sizeWarning = turnResultSizeWarning(bodyResult);
        if (sizeWarning) traceWarn(`[runTurn] session=${input.sessionId} ${sizeWarning}`);

        // ── Session lifecycle protocol commit (proposal §3.2) ───────────
        // The turn and its snapshot durability are one activity completion:
        // no observable state exists where the turn "happened" but its
        // snapshot doesn't. runTurnCommit decides what is saved: it skips a user-stopped turn, a cancelled attempt (its
        // retry runs the turn again) and a turn that lost its Copilot runtime (issue 329: the retry re-hydrates on a
        // fresh runtime), and commits every other result, an errored one included. The
        // layout guard skips paths where no snapshottable session exists:
        // the SDK writes workspace.yaml on session create, so a dir without
        // it (fake test clients, failed creates — possibly containing only
        // our own sentinel) has nothing the store could meaningfully hold,
        // and committing it would fail the whole turn.
        const lifecycleSessionDir = lifecycle
            ? path.join(sessionManager.getSessionStateDir(), input.sessionId)
            : null;
        // Turn control: the cursor the conversation provably holds.
        const liveCursor = tc ? Math.max(tc.startCursor, tc.live?.cursor ?? 0) : 0;
        if (lifecycle && lifecycleSessionDir && fs.existsSync(path.join(lifecycleSessionDir, "workspace.yaml"))) {
            // T7: the save carries the cursor only when it is not 0.
            let toSave: TurnResult = tc && liveCursor > 0 && bodyResult.type !== "stopped"
                ? { ...bodyResult, controlCursor: { turn: tc.turn, cursor: liveCursor } } as TurnResult
                : bodyResult;
            // Review O-L1 (C1): a continued session's turn saves the visit fence it read at T3, so a turn end from this saved
            // result (a retry, or an adopted racing winner) fences with exactly that visit.
            if (tc?.visitFence) toSave = { ...toSave, turnVisitFence: { turn: tc.turn, visit: tc.visitFence.visit } } as TurnResult;
            if (conversationLost && toSave.type === "error") toSave = { ...toSave, conversationLost: true };
            throwIfDrainCut("before the snapshot commit");
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Cas, Unp
            const committed = await runTurnCommit(lifecycle, lifecycleBaseVersion, toSave);
            if (committed.published && promptSent && !conversationLost) await sessionManager.sandboxRestartNoteSaved?.(input.sessionId);
            if (committed.published || committed.alreadyCommitted) {
                // Review SF-1 (#382): the local dir now holds a committed snapshot (this attempt's, or a racing winner's it
                // restored), so a cancellation latched during or after the commit leaves nothing unsaved: it marks nothing,
                // and a mark it already set is cleared. A drain cut never reaches this point (it throws before the commit).
                turnSaved = true;
                sessionManager.clearTurnCut?.(input.sessionId);
            }
            if (tc) await faultPointAsync("turn.control.after-commit", { sessionId: input.sessionId });
            if (!committed.published && catalog) {
                // Store-wins: the snapshot was NOT advanced — a user stop, a
                // cancelled attempt, a lost Copilot runtime (transport_loss),
                // or a discarded/foreign turn superseded this one at the store.
                // The turn's result still returns; record the memory loss so it
                // is operator-visible (never a bare heartbeat). Best-effort (P7).
                const reason = committed.unpublishedReason ?? "superseded";
                // TLA+: docs/formal/session-consistency/TurnConsistency.tla Unp
                await cmsRetryBestEffort(
                    `runTurn.recordEvent snapshot-unpublished session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.snapshot_unpublished",
                        data: {
                            reason,
                            // The accepted-loss contract must be diagnosable: this
                            // turn's model memory did NOT reach the store, and (for
                            // a supersede) here is what won the base — so operators
                            // can tell a foreign writer / restore race / discarded
                            // turn apart, not just "loss happened".
                            modelMemoryCommitted: false,
                            baseVersion: lifecycleBaseVersion,
                            turnKey: input.snapshot?.turnKey,
                            ...(input.turnIndex != null ? { turnIndex: input.turnIndex } : {}),
                            // Review S11 (#376): whether this turn's conversation was created fresh with nothing saved
                            // (the sentinel's freshChain), and its epoch: the next turn's witness on any worker.
                            freshChain: lifecyclePreambleFresh && !lifecyclePreambleLossy && !lossyReplayed,
                            transcriptEpoch: input.transcriptEpoch ?? 0,
                            ...(committed.observedStoreVersion != null ? { observedStoreVersion: committed.observedStoreVersion } : {}),
                            ...(committed.observedStoreTurnKey ? { observedStoreTurnKey: committed.observedStoreTurnKey } : {}),
                            ...(bodyResult?.type ? { resultType: bodyResult.type } : {}),
                            message: reason === "stopped"
                                ? "User-stopped turn: snapshot not committed (intentional discard)."
                                : reason === "cancelled"
                                // Review C-2 (#382): the activity cannot tell a lost lock (its retry runs the turn again)
                                // from a terminal cancel or delete (nothing runs it again), so the message promises neither.
                                ? "The turn's activity was cancelled: its model memory was not committed. If the activity's lock "
                                    + "was lost, the turn runs again from the last committed snapshot; a cancelled or deleted "
                                    + "session does not run it again."
                                : reason === "transport_loss"
                                ? "The turn lost its Copilot runtime connection: snapshot not committed; the retry resumes from the last committed snapshot on a fresh runtime."
                                : reason === "not_run"
                                ? "The turn ended before its model ran: there is nothing to save."
                                : reason === "foreign_cancelled_winner"
                                ? "An older worker build committed a cancelled attempt of this turn first: this turn's model "
                                    + "memory was not committed, and its control cursor and carried steers were not credited. "
                                    + "The next turn continues from the committed snapshot. Stop every worker before an upgrade."
                                : "Turn snapshot superseded: the store advanced off this turn's base before it committed; the next turn rehydrates the winner.",
                        },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            // Issue I1, review D-2: the turn of a continued visit its agent decided ended without its snapshot (its reply stopped
            // at the limit or by force, its Copilot session or its worker lost, its snapshot not saved). The visit records that
            // its conversation is lost before this turn ends, so before the next cycle's turn starts and reads it. A turn not run
            // at admission counts only for the visit whose own prompt it carries: an earlier attempt of it reported and was lost.
            // Review TH-5 (#382): a cancelled attempt (a lost lock) of a direct prompt leaves the record to its retry, which is
            // not run at admission and records it; a retry admitted before the report runs and may save the conversation. An
            // inherited prompt's retry cannot record it, so the cancelled attempt does (as session_lost). The user chose this
            // trade-off: a false notice if that retry saves the conversation, rather than no notice if it does not.
            // Issue #433 (review P-5b of #382): a foreign_cancelled_winner commit is alreadyCommitted: true and published: false.
            // Because this attempt returns its own non-cancelled result with no further retry, it records session_lost here for
            // both direct and inherited prompts whenever this attempt decided the visit (the store holds the older build's
            // cancelled attempt, not this attempt's conversation).
            const lossFence = memoryLossFence as { store: WorkflowStore; visit: () => WorkflowTurnVisit | null } | null;
            const lossVisit = lossFence?.visit() ?? null;
            const cancelledAttempt = committed.unpublishedReason === "cancelled";
            const foreignCancelledWinner = committed.unpublishedReason === "foreign_cancelled_winner";
            if (!committed.published && (!committed.alreadyCommitted || foreignCancelledWinner)
                && lossFence && lossVisit?.nodeExecutionId
                && !(cancelledAttempt && !lossVisit.inherited)
                && (visitDecidedThisTurn || notRunAgainRan || (notRunAtAdmission && !lossVisit.inherited))) {
                const reason: WorkflowAgentMemoryLossReason = replyLimitHit ? (runForcedSettled ? "forced_stop" : "reply_limit")
                    : notRunAgainRan || notRunAtAdmission || cancelledAttempt || foreignCancelledWinner
                        || committed.unpublishedReason === "transport_loss" ? "session_lost"
                        : committed.unpublishedReason === "stopped" ? "stopped" : "not_committed";
                const visit = lossVisit.nodeExecutionId;
                await cmsRetryBestEffort(`runTurn.memoryLost session=${input.sessionId}`,
                    () => lossFence.store.recordAgentCycleMemoryLost({ nodeExecutionId: visit, childSessionId: input.sessionId, reason }),
                    (msg) => activityCtx.traceInfo(msg));
            }
            if (catalog && committed.sizeBytes != null) {
                await cmsRetryBestEffort(
                    `runTurn.commitSummary session=${input.sessionId}`,
                    () => catalog!.upsertSessionMetricSummary(input.sessionId, {
                        snapshotSizeBytes: committed.sizeBytes,
                        ...(committed.rawSizeBytes != null ? { rawSizeBytes: committed.rawSizeBytes } : {}),
                    }),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Adopt
            if (committed.alreadyCommitted && committed.storedResult !== undefined) {
                // A racing attempt of this same turn won the CAS. Its
                // snapshot was restored (restore-not-replay, §3.2 r1–r3) —
                // return ITS result so the recorded outcome matches the
                // durable lineage instead of this attempt's divergent body.
                activityCtx.traceInfo(
                    `[runTurn] session=${input.sessionId} racing attempt committed v${committed.version} first; ` +
                    `adopting its stored result`,
                );
                const adopted: TurnResult = {
                    ...keepOrchestrationTurnEvents(committed.storedResult as TurnResult),
                    snapshotVersion: committed.version,
                    ...((runConfig as ManagedSessionConfig).workspaceAttach ? { workspaceAttached: true } : {}),
                };
                // Workflow intake: the winner's own witness, or none; never this losing attempt's.
                adoptedSavedResult = true;
                // The winner's result, cursor and visit fence (O-L1); T8 writes the same outcomes.
                if (tc) {
                    const winnerFence = savedTurnVisitFence(committed.storedResult, tc.turn);
                    if (winnerFence !== undefined) tc.visitFence = winnerFence;
                }
                return tc ? await finishTurnControl(adopted, savedControlCursor(committed.storedResult, tc.turn), { alwaysEnd: true }) : adopted;
            }
            const saved: TurnResult = { ...toSave, snapshotVersion: committed.version } as TurnResult;
            // Not published (stopped, cancelled, a lost runtime, superseded or replaced by an older build's cancelled
            // commit): nothing of this turn's model memory survives, so its cursor is not credited, and for the replaced
            // commit (review SF-2) neither are its carried steers.
            return tc ? await finishTurnControl(saved, committed.published ? liveCursor : 0,
                { noCarriedCredit: committed.unpublishedReason === "foreign_cancelled_winner" }) : saved;
        }
        // An attempt that never ran the model says nothing about the conversation of an earlier one.
        if (bodyResult.type !== "cancelled" && promptSent && !conversationLost) await sessionManager.sandboxRestartNoteSaved?.(input.sessionId);
        return tc ? await finishTurnControl(bodyResult, liveCursor) : bodyResult;
            } finally {
                if (cancelPoll) { clearInterval(cancelPoll); cancelPoll = null; }
                if (cutTaskCancel) await cutTaskCancel;
            }
            }, { trace });
            if (!finalTurnResult) {
                throw new Error("runTurn completed without a turn result");
            }
            finalTurnResult = await withOpeningRecord(withIntakeWitness(finalTurnResult));
            // Stage 2.1 (F3): the notes this turn read are consumed with its success.
            const readNotes = sessionNotes.read?.ids ?? [];
            if (readNotes.length && !sessionNotes.skipConsume && !["error", "cancelled", "stopped"].includes(finalTurnResult.type) && catalog?.workflowStore) {
                await catalog.workflowStore().sessionDefinitions.consumeNotes(input.sessionId, readNotes)
                    .catch((error: any) => traceWarn(`[runTurn] could not mark the Workflow Definition notes of ${input.sessionId} read: ${error?.message ?? error}`));
            }
            return finalTurnResult;
        } catch (err: any) {
            // A transient lineage read failure (before any effect) is thrown, so the orchestration retries it.
            if (err instanceof IdentitySessionError && err.retryable) throw err;
            // An owner-bound refusal does not change on retry: the parent gets the message as a failed child update.
            // So does a step-kind refusal of a queued agent-step turn.
            const stepKindRefused = err instanceof WorkflowStoreError && err.code === WORKFLOW_STEP_KIND_NOT_ALLOWED;
            if (err instanceof PackageToolBindingError || err instanceof BoundAgentPackageUnavailableError || err instanceof IdentitySessionError || stepKindRefused) {
                const message = err.message || String(err);
                activityCtx.traceInfo(`[runTurn] deterministic ${stepKindRefused ? "step-kind policy" : err instanceof IdentitySessionError ? "owner-bound" : "package-tool binding"} failure: ${message}`);
                finalTurnResult = withIntakeWitness({ type: "error", message, retryable: false } as TurnResult);
                return finalTurnResult;
            }
            // Catch any escaping ToolsSandboxError / ToolsSandboxProviderError
            // from any point in runTurnHandler (pre-model or during turn execution) and convert it
            // into a structured error TurnResult; database errors still throw unchanged.
            if (isToolsSandboxProviderError(err) || isToolsSandboxError(err)) {
                const message = err.message || String(err);
                const retryable = err.retryable === true;
                activityCtx.traceInfo(`[runTurn] ToolsSandbox refusal (${err.code}, retryable=${retryable}): ${message}`);
                finalTurnResult = await withOpeningRecord(withIntakeWitness({
                    type: "error",
                    message,
                    retryable,
                    events: [],
                } as TurnResult));
                return finalTurnResult;
            }
            if (isSessionLockAcquireTimeoutError(err)) {
                const message = err.message || String(err);
                activityCtx.traceInfo(`[runTurn] ${message}`);
                if (catalog) {
                    await cmsRetryBestEffort(
                        `runTurn.lockTimeout recordEvent session.error session=${input.sessionId}`,
                        () => catalog!.recordEvents(input.sessionId, [{
                            eventType: "session.error",
                            data: { message, errorType: "session_lock_timeout" },
                        }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                    await cmsRetryBestEffort(
                        `runTurn.lockTimeout updateSession state=error session=${input.sessionId}`,
                        () => catalog!.updateSession(input.sessionId, {
                            state: "error",
                            lastError: message,
                            waitReason: null,
                            lastActiveAt: new Date(),
                        }),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
                // Issue 513: a lock that is not acquired ran no record step; the result says only what the input said.
                finalTurnResult = await withOpeningRecord(withIntakeWitness({ type: "error", message } as TurnResult));
                return finalTurnResult;
            }
            turnSpan.recordException(err);
            turnSpan.setStatus({ code: SpanStatusCode.ERROR, message: err?.message || String(err) });
            throw err;
        } finally {
            if (replySettleTimer) clearTimeout(replySettleTimer);
            if (tc?.live) {
                tc.live.retire();
                sessionManager.getTurnControlHub?.()?.unregister(tc.live);
            }
            // Observation probe for multi-worker tests: this attempt's body is over.
            if (tc) faultPoint("turn.control.activity-end");
            if (turnTelemetry.modelSummary) {
                turnSpan.setAttribute("pilotswarm.model_summary", turnTelemetry.modelSummary);
            }
            turnSpan.setAttribute("pilotswarm.tokens_input", turnTelemetry.tokensInput);
            turnSpan.setAttribute("pilotswarm.tokens_output", turnTelemetry.tokensOutput);
            turnSpan.setAttribute("pilotswarm.tokens_cache_read", turnTelemetry.tokensCacheRead);
            turnSpan.setAttribute("pilotswarm.tokens_cache_write", turnTelemetry.tokensCacheWrite);
            turnSpan.setAttribute("pilotswarm.tool_calls", turnTelemetry.toolCalls);
            turnSpan.setAttribute("pilotswarm.tool_errors", turnTelemetry.toolErrors);
            if (turnTelemetry.toolNames.size > 0) {
                turnSpan.setAttribute("pilotswarm.tool_names", Array.from(turnTelemetry.toolNames).sort().join(","));
            }
            if (finalTurnResult) {
                turnSpan.setAttribute("pilotswarm.turn_result", finalTurnResult.type);
                if (finalTurnResult.type === "error") {
                    turnSpan.setStatus({
                        code: SpanStatusCode.ERROR,
                        message: (finalTurnResult as any).message || "turn failed",
                    });
                }
            }
            turnSpan.end();
            if (cancelPoll) clearInterval(cancelPoll);
            const clientToStop: PilotSwarmClient | null = inlineSdkClient;
            if (clientToStop) {
                try { await (clientToStop as any).stop(); } catch {}
            }
        }
    };
    const observeRunTurn = async (
        turnControlPath: boolean,
        activityCtx: any,
        input: Parameters<typeof runTurnImpl>[2],
        turnIntake: IntakeTurnField | null = null,
        workflowRequestTurn = false,
        toolCompositionTurn = false,
        signalsTurn = false,
    ) => {
        const usage: RuntimeMetricUsage = { tokensInput: 0, tokensOutput: 0, tokensCacheRead: 0, tokensCacheWrite: 0 };
        const finish = runtimeMetrics().startTurn();
        let result: TurnResult | null = null;
        try {
            result = await runTurnImpl(turnControlPath, activityCtx, input, usage, turnIntake, workflowRequestTurn, toolCompositionTurn, signalsTurn);
            return result;
        } finally {
            let cancelled = false;
            try { cancelled = result === null && Boolean(activityCtx.isCancelled?.()); } catch {}
            finish(result, usage, cancelled);
        }
    };
    const runTurnHandler = (activityCtx: any, input: Parameters<typeof runTurnImpl>[2]) => observeRunTurn(false, activityCtx, input);
    const runTurnV4Handler = (activityCtx: any, input: Parameters<typeof runTurnImpl>[2]) => observeRunTurn(true, activityCtx, input);
    registerHandoffActivity(runtime, "runTurn", runTurnHandler);
    // Keep the historical epoch activity for replay. 1.0.75 uses a renamed,
    // capability-tagged alias; the tag filter performs actual worker routing.
    registerHandoffActivity(runtime, "runTurn2", runTurnHandler);
    // Session turn control (1.0.81): the V4 names run the turn-control path.
    registerTurnControlActivity(runtime, "runTurn", runTurnV4Handler);
    registerTurnControlActivity(runtime, "runTurn2", runTurnV4Handler);
    // Workflow intake (1.0.83, the latest version): the V5 names run the turn-control path with the invocation the input's
    // `intake` field carries, checked whole first; each is a workflow request turn.
    const runTurnV5Handler = async (activityCtx: any, input: Parameters<typeof runTurnImpl>[2] & { intake?: unknown }) =>
        observeRunTurn(true, activityCtx, input, parseIntakeTurnField(input.intake), true);
    registerWorkflowIntakeTurnActivity(runtime, "runTurn", runTurnV5Handler);
    registerWorkflowIntakeTurnActivity(runtime, "runTurn2", runTurnV5Handler);
    const runTurnV6Handler = async (activityCtx: any, input: Parameters<typeof runTurnImpl>[2] & { intake?: unknown }) =>
        observeRunTurn(true, activityCtx, input, parseIntakeTurnField(input.intake), true, true);
    registerToolCompositionTurnActivity(runtime, "runTurn", runTurnV6Handler);
    registerToolCompositionTurnActivity(runtime, "runTurn2", runTurnV6Handler);
    const runTurnV7Handler = async (activityCtx: any, input: Parameters<typeof runTurnImpl>[2] & { intake?: unknown }) =>
        observeRunTurn(true, activityCtx, input, parseIntakeTurnField(input.intake), true, true, true);
    registerSignalsTurnActivity(runtime, "runTurn", runTurnV7Handler);
    registerSignalsTurnActivity(runtime, "runTurn2", runTurnV7Handler);
    runtime.registerActivity("captureSpawnToolsV1", async (activityCtx: any, input: {
        parentSessionId: string; parentConfig?: SerializableSessionConfig; childConfig: SerializableSessionConfig;
        parentContext?: { transcriptEpoch: number; workspaceRevision: number; turnIndex?: number };
        grant?: import("./tool-grant.js").CapabilityToolGrant; tools?: import("./tool-grant.js").ToolCeiling;
        agent: ResolvedAgentDefinition | null; legacyToolNames?: boolean;
    }) => {
        // I9 Check 4: enforce stored-chain effectiveLevel at the top of the capture activity (covering warm and cold
        // parents alike) so orchestration/agents.ts stays byte-identical with no orchestration version bump.
        const store = catalog?.workflowStore?.();
        const lineage = store ? await store.readWorkflowLineage(input.parentSessionId) : null;
        if (store) {
            if (lineage?.deleted) throw new CapabilityGrantError("The parent session was deleted. No child was created.");
            const { childNestingLevel, maxNestingLevel } = lineage === null
                ? { childNestingLevel: SESSION_MAX_NESTING_LEVEL + 1, maxNestingLevel: SESSION_MAX_NESTING_LEVEL }
                : spawnNesting(0, SESSION_MAX_NESTING_LEVEL, lineage);
            if (childNestingLevel > maxNestingLevel) {
                const callerLevel = lineage !== null && Number.isSafeInteger(lineage.level) ? lineage.level : null;
                const insideWorkflow = Boolean(lineage?.agentRoot || lineage?.hasWorkflow);
                throw new CapabilityGrantError(spawnNestingRefusalReason(callerLevel, maxNestingLevel, insideWorkflow));
            }
        }
        return sessionManager.captureSpawnTools(input.parentSessionId, input.childConfig, input.grant, input.tools, input.agent,
            input.legacyToolNames === true, async () => {
                const parent = await catalog?.getSession(input.parentSessionId);
                if (!parent || parent.deletedAt) throw new CapabilityGrantError("The parent session is unavailable. No child was created.");
                // Older scheduled captures lack parentConfig; never substitute the child's config or an unrestricted default.
                const config = input.parentConfig ?? await catalog?.getSessionCreationConfig?.(input.parentSessionId);
                if (!config) throw new CapabilityGrantError("The parent's configuration is unavailable. No child was created.");
                const turnIndex = input.parentContext?.turnIndex ?? parent.currentIteration ?? 0;
                const transcriptEpoch = input.parentContext?.transcriptEpoch ?? parent.transcriptEpoch ?? 0;
                if (turnIndex <= 0 && (fs.existsSync(path.join(sessionManager.getSessionStateDir(), input.parentSessionId))
                    || await sessionStore?.exists(input.parentSessionId, transcriptEpoch))) {
                    throw new CapabilityGrantError("The parent's turn index is unavailable. Its saved conversation was not changed; no child was created.");
                }
                const runConfig: ManagedSessionConfig = buildRunTurnConfig(config, os.hostname(), parent.agentId ?? undefined);
                runConfig.workflowMilestoneTurn = true;
                runConfig.toolCompositionTurn = true;
                if (!runConfig.workspace && (input.parentContext?.workspaceRevision ?? 0) > 0) runConfig.workspaceCleared = true;
                if (parent.model) {
                    if (parent.reasoningEffort != null && !isReasoningEffort(parent.reasoningEffort)) {
                        throw new CapabilityGrantError("The parent's reasoning effort is invalid. No child was created.");
                    }
                    if (parent.contextTier != null && parent.contextTier !== "default" && parent.contextTier !== "long_context") {
                        throw new CapabilityGrantError("The parent's context tier is invalid. No child was created.");
                    }
                    runConfig.model = parent.model;
                    runConfig.reasoningEffort = parent.reasoningEffort ?? undefined;
                    runConfig.contextTier = parent.contextTier ?? undefined;
                }
                const boundAgent = resolveBoundAgentBackfill(runConfig, parent.agentId, userAgents);
                if (boundAgent) {
                    runConfig.boundAgentName = boundAgent;
                    if (!runConfig.promptLayering) runConfig.promptLayering = { kind: "app-agent" };
                }
                runConfig.isCrawler = resolveCrawlerRole(runConfig.agentIdentity, runConfig.boundAgentName, userAgents, systemAgents);
                runConfig.isHarvester = runConfig.isCrawler;
                const workflowAgentTools = await applyWorkflowToolContext(runConfig, lineage, store);
                if (store && !isSystemWorkflowManagerSession({
                    sessionId: input.parentSessionId,
                    agentIdentity: runConfig.agentIdentity,
                    boundAgentName: runConfig.boundAgentName,
                    agentId: parent.agentId,
                })) {
                    if (parent.workflowRef && !systemWorkflowMarkerForDefinitionName(parent.workflowRef)) {
                        runConfig.workflowContextTrigger = "lasting";
                    }
                    runConfig.workflowContextOwnsCheck = () => store.sessionDefinitions.hasWorkflows(input.parentSessionId);
                }
                const provider = sessionManager.getWorkspaceProvider();
                const unavailable = (failure: { code: string; message: string }) =>
                    new CapabilityGrantError(`The parent's workspace is unavailable (${failure.code}: ${failure.message}). No child was created.`);
                const sandboxed = parent.toolsSandboxKind === "dedicated" || parent.toolsSandboxKind === "shared";
                const folders = await foldersOfSession({
                    sessionId: input.parentSessionId,
                    row: parent,
                    workspace: runConfig.workspace,
                    // On the Worker, the saved default folders of the parent were never read here.
                    saved: sandboxed && config.workspaceDefaults !== undefined ? readDefaultsRecord(config.workspaceDefaults) : undefined,
                    provider,
                    sandboxOf: () => sandboxOfSession(catalog, input.parentSessionId),
                    describeTimeoutMs: clientConfig?.toolsSandboxDescribeTimeoutMs,
                    trace: (message) => activityCtx.traceInfo(`[captureSpawnTools] ${message}`),
                }).catch((error: any) => { throw isToolsSandboxError(error) ? unavailable(error) : error; });
                if (sandboxed) runConfig.resolvedWorkspaceDefaults = capturedWorkspaceDefaultsRecord(folders.defaults);
                if (folders.homeAway) runConfig.workspaceHomeAway = folders.homeAway;
                if (folders.workspace) {
                    if (!(await sandboxKindDecidedForFolders(input.parentSessionId, parent, catalog, sessionManager))) {
                        throw unavailable({ code: "WORKSPACE_UNAVAILABLE", message: UNDECIDED_SANDBOX_KIND_MESSAGE });
                    }
                    const sent: import("./types.js").WorkspaceAttachRequest[] = [];
                    const attached = await attachSessionFolders({ ...folders, workspace: folders.workspace }, {
                        provider, sessionId: input.parentSessionId, row: parent,
                        revision: input.parentContext?.workspaceRevision || 1, workerNodeId: workerNodeId ?? os.hostname(), turnIndex,
                        ...(typeof activityCtx.sessionId === "string" ? { affinityKey: activityCtx.sessionId } : {}),
                        onAttach: (request) => {
                            sent.push(request);
                            sessionManager.holdWorkspaceFolders(input.parentSessionId, sent.map(heldFolderOf));
                        },
                    });
                    if (!attached.ok) {
                        throw attached.extra === undefined ? unavailable(attached)
                            : new CapabilityGrantError(`The parent's required extra folder '${attached.extra}' is unavailable (${attached.code}: ${attached.message}). No child was created.`);
                    }
                    if (attached.missingHome && parent.toolsSandboxKind === "dedicated") runConfig.workspaceHomeAway = attached.missingHome;
                    if (attached.missingHome) activityCtx.traceInfo(`[captureSpawnTools] optional home unavailable: ${attached.missingHome.code} ${attached.missingHome.message}`);
                    if (attached.attach) runConfig.workspaceAttach = attached.attach;
                }
                let epochStart = false;
                if (sessionStore && supportsVersionedSnapshots(sessionStore)) {
                    // Reconcile exactly as a turn does: legacy hydrate cannot open an epoch chain.
                    const preamble = await runTurnPreamble({
                        store: sessionStore, sessionStateDir: sessionManager.getSessionStateDir(), sessionId: input.parentSessionId,
                        transcriptEpoch, expectedVersion: 0, turnKey: `capture-spawn:${input.parentSessionId}:${turnIndex}`,
                        dropWarmSession: () => sessionManager.dropWarmSession(input.parentSessionId),
                        trace: activityTrace(activityCtx, "captureSpawnTools"),
                    });
                    epochStart = preamble.kind === "fresh" && preamble.uncommittedDiscard && turnIndex > 0;
                }
                await sessionManager.getOrCreate(input.parentSessionId, runConfig, {
                    turnIndex, transcriptEpoch, lockHeld: true,
                    ...(epochStart ? { epochStart: true } : {}),
                    trace: activityTrace(activityCtx, "captureSpawnTools"),
                    ...(workflowAgentTools ? { workflowAgentTools } : {}),
                });
        });
    });

    // ── abortTurn ────────────────────────────────────────────
    // Stop-turn fast-path interrupt. Routed on the session affinity key so it
    // lands on the worker owning the warm ManagedSession and runs CONCURRENTLY
    // with the in-flight runTurn activity (stable workerNodeId + free slot).
    // Bypasses the per-session run-turn lock by design; only touches in-memory
    // state and returns its outcome — the orchestration owns CMS bookkeeping.
    runtime.registerActivity("abortTurn", async (
        activityCtx: any,
        input: { sessionId: string; reason?: string; expectedTurnIndex?: number },
    ): Promise<AbortTurnResult> => {
        const reason = input.reason || "Stopped by user";
        activityCtx.traceInfo(
            `[abortTurn] session=${input.sessionId} expectedTurn=${input.expectedTurnIndex ?? "any"}`,
        );
        const result = await sessionManager.abortWarmSessionTurn(input.sessionId, {
            reason,
            ...(input.expectedTurnIndex != null ? { expectedTurnIndex: input.expectedTurnIndex } : {}),
        });
        activityCtx.traceInfo(
            `[abortTurn] session=${input.sessionId} outcome=${result.outcome}${result.detail ? ` (${result.detail})` : ""}`,
        );
        return result;
    });

    // ── hydrateSession ──────────────────────────────────────
    // Still referenced by retained 1.0.82..1.0.86 turn.ts when a carried
    // continue-as-new input arrives with `needsHydration: true`.
    // Legacy <=1.0.57-only activities (`dehydrateSession`,
    // `needsHydrationSession`, `checkpointSession`) were retired alongside
    // orchestration_1_0_26..81; see docs/developer/legacy-orchestration-build.md.
    runtime.registerActivity("hydrateSession", async (
        activityCtx: any,
        input: { sessionId: string },
    ): Promise<void> => {
        const trace = activityTrace(activityCtx, "hydrateSession");
        const finishHydrationMetrics = runtimeMetrics().startLifecycle("hydration");
        let hydrationResult: "completed" | "error" = "error";
        const hydrationSpan = otelTrace.getTracer("pilotswarm-lifecycle").startSpan("session.hydration", {
            attributes: {
                "pilotswarm.session_id": input.sessionId,
                "pilotswarm.worker_node_id": workerNodeId,
            },
        });
        trace(`session=${input.sessionId} start`);
        try {
            try {
                await sessionManager.hydrate(input.sessionId, { trace });
            } catch (error: unknown) {
                trace(`session=${input.sessionId} failed error=${errorMessage(error)}`);
                hydrationSpan.setAttribute("pilotswarm.hydration_result", "error");
                hydrationSpan.recordException(error as Error);
                hydrationSpan.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
                throw error;
            }
            trace(`session=${input.sessionId} complete`);
            hydrationResult = "completed";
            hydrationSpan.setAttribute("pilotswarm.hydration_result", "completed");
            if (catalog) {
                // Best-effort: metric summary and the session.hydrated event are
                // observability only. Never block hydrate on CMS hiccups.
                await cmsRetryBestEffort(
                    `hydrateSession.upsertSummary session=${input.sessionId}`,
                    () => catalog!.upsertSessionMetricSummary(input.sessionId, {
                        hydrationCountIncrement: 1,
                        lastHydratedAt: true,
                    }),
                    (msg) => activityCtx.traceInfo(msg),
                );
                await cmsRetryBestEffort(
                    `hydrateSession.recordEvents session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.hydrated",
                        data: {},
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
        } finally {
            finishHydrationMetrics(hydrationResult);
            hydrationSpan.end();
        }
    });

    // ── destroySession ──────────────────────────────────────
    runtime.registerActivity("destroySession", async (
        activityCtx: any,
        input: { sessionId: string },
    ): Promise<void> => {
        // Session workspaces: complete, cancel and delete release the
        // workspace first (section 4.5). A session without a workspace, or
        // not in memory here, skips it. The files stay.
        const released = await sessionManager.releaseWorkspace(input.sessionId, {
            reason: "destroy",
            workerNodeId: workerNodeId ?? os.hostname(),
        });
        if (released.released) {
            activityCtx.traceInfo?.(`[destroySession] released workspace of ${input.sessionId}: ${released.cancelled} task(s) cancelled${released.detail ? `; ${released.detail}` : ""}`);
            if (catalog) {
                await cmsRetryBestEffort(
                    `destroySession.recordEvent workspace-released session=${input.sessionId}`,
                    () => catalog!.recordEvents(input.sessionId, [{
                        eventType: "session.workspace_released",
                        data: { reason: "destroy", cancelled: released.cancelled, workerNodeId: workerNodeId ?? os.hostname(), ...(released.detail ? { detail: released.detail } : {}) },
                    }], workerNodeId),
                    (msg) => activityCtx.traceInfo?.(msg),
                );
            }
        }
        await sessionManager.destroySession(input.sessionId);
    });

    // ── checkWorkspace (session workspaces, orchestration 1.0.80) ──
    // Session-pinned: the external set command's attach and path check, with
    // the same code as the turn preamble, on the worker that holds the session.
    runtime.registerActivity("checkWorkspace", async (
        activityCtx: any,
        input: { sessionId: string; workspace: import("./types.js").SessionWorkspace; revision: number; turnIndex: number; previous?: import("./types.js").SessionWorkspace | null },
    ): Promise<{ ok: true; path: string | null; extras: Array<{ name: string; path: string; readOnly?: boolean }> } | { ok: false; code: string; message: string }> => {
        const row = catalog
            ? await cmsRetryBestEffort(`checkWorkspace.getSession session=${input.sessionId}`, () => catalog!.getSession(input.sessionId), (msg) => activityCtx.traceInfo?.(msg))
            : null;
        // Only what the change adds or moves: a kept folder is attached by
        // every turn, and one that is down must not block an unrelated change
        // (section 4.10).
        const sameFolderKept = Boolean(input.previous) && sameWorkingFolder(input.previous, input.workspace);
        // The sandbox tag comes from the row: an unread row is not taken as a Worker session.
        if (catalog && !(await sandboxKindDecidedForFolders(input.sessionId, row, catalog, sessionManager))) {
            return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: UNDECIDED_SANDBOX_KIND_MESSAGE };
        }
        const checked = await checkWorkspaceHere({
            sessionId: input.sessionId,
            rootSessionId: (row as any)?.rootSessionId ?? input.sessionId,
            workspace: input.workspace,
            revision: input.revision,
            workerNodeId: workerNodeId ?? os.hostname(),
            turnIndex: input.turnIndex,
            ...(await managedAttachContext(input.sessionId, row)),
        }, {
            extras: changedExtraNames(input.previous ?? null, input.workspace),
            skipWorkingFolder: sameFolderKept,
        });
        // A kept working folder was not checked; report the path this worker
        // attached it at, when the session is here. Only when the handle's
        // last turn ran under the revision before this one: then it attached
        // the record's own working folder. A set with no turn since the last
        // one, or a turn that ran in the person's own folder, attached some
        // other folder. Then the path stays null, and getSessionWorkspace
        // keeps the path an earlier change reported for the same folder.
        if (checked.ok && checked.path === null && sameFolderKept) {
            const attach = sessionManager.getWorkspaceAttach(input.sessionId);
            if (attach && attach.revision === input.revision - 1 && !attach.homeIsWorkingFolder) {
                (checked as { path: string | null }).path = attach.path;
            }
        }
        activityCtx.traceInfo?.(`[checkWorkspace] session=${input.sessionId} ok=${checked.ok}${checked.ok ? ` path=${checked.path} extras=${checked.extras.length}` : ` code=${checked.code}`}`);
        return checked;
    });

    // ── releaseWorkspace (session workspaces, orchestration 1.0.80) ──
    // Session-pinned: runs on the worker that holds the session, before the
    // orchestration releases affinity. The orchestration races it against a
    // cap and releases affinity anyway if it does not finish.
    runtime.registerActivity("releaseWorkspace", async (
        activityCtx: any,
        input: { sessionId: string; reason: string; revision?: number; turnIndex?: number },
    ): Promise<{ released: boolean; cancelled: number; detail?: string }> => {
        const result = await sessionManager.releaseWorkspace(input.sessionId, {
            reason: input.reason,
            workerNodeId: workerNodeId ?? os.hostname(),
            ...(input.revision !== undefined ? { revision: input.revision } : {}),
            ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
            ...(typeof activityCtx?.sessionId === "string" && activityCtx.sessionId ? { affinityKey: activityCtx.sessionId } : {}),
        });
        activityCtx.traceInfo?.(`[releaseWorkspace] session=${input.sessionId} reason=${input.reason} released=${result.released} cancelled=${result.cancelled}${result.detail ? ` detail=${result.detail}` : ""}`);
        if (catalog && result.released) {
            await cmsRetryBestEffort(
                `releaseWorkspace.recordEvent session=${input.sessionId}`,
                () => catalog!.recordEvents(input.sessionId, [{
                    eventType: "session.workspace_released",
                    data: { reason: input.reason, cancelled: result.cancelled, workerNodeId: workerNodeId ?? os.hostname(), ...(result.detail ? { detail: result.detail } : {}) },
                }], workerNodeId),
                (msg) => activityCtx.traceInfo?.(msg),
            );
        }
        return result;
    });

    // ── listModels ──────────────────────────────────────────
    // Always register — the model registry is the authoritative source.
    // Falls back to SDK listModels if a GitHub token is available.
    runtime.registerActivity("listModels", async (
        activityCtx: any,
        _input: Record<string, unknown>,
    ): Promise<string> => {
        activityCtx.traceInfo("[listModels] fetching");
        if (githubToken) {
            const sdk = createCopilotClient({ gitHubToken: githubToken });
            try {
                await sdk.start();
                const models = await sdk.listModels();
                return JSON.stringify(models.map((m: any) => ({ id: m.id })));
            } finally {
                try { await sdk.stop(); } catch {}
            }
        }
        // No GitHub token — return empty (registry models are injected by the tool handler)
        return JSON.stringify([]);
    });

    // ── summarizeSession ────────────────────────────────────
    // Fetches recent conversation from CMS, asks a lightweight LLM
    // for a 3-5 word title, and writes it back to CMS.
    if (catalog) {
        runtime.registerActivity("summarizeSession", async (
            activityCtx: any,
            input: { sessionId: string },
        ): Promise<string> => {
            activityCtx.traceInfo(`[summarizeSession] session=${input.sessionId}`);

            // Never overwrite system session titles (e.g. "Sweeper Agent")
            const session = await catalog.getSession(input.sessionId);
            // A deleted session (its row hidden) or a missing one gets no title, and its retained conversation
            // goes to no model: a turn refused for a deletion reaches this activity before its own delete is drained.
            if (!session) {
                activityCtx.traceInfo(`[summarizeSession] skipping a deleted or missing session`);
                return "";
            }
            if (session?.isSystem) {
                activityCtx.traceInfo(`[summarizeSession] skipping system session`);
                return session.title || "";
            }
            if (session?.titleLocked) {
                activityCtx.traceInfo(`[summarizeSession] skipping locked title`);
                return session.title || "";
            }

            // Named agent sessions have a title prefix (e.g. "Alpha Agent: <shortId>").
            // Detect this so we can preserve the prefix after summarization.
            const agentTitlePrefix = session?.agentId && session?.title?.includes(": ")
                ? session.title.split(": ")[0]
                : null;

            const events = await catalog.getSessionEvents(input.sessionId, undefined, 50);
            if (!events || events.length === 0) return "";

            // Build a condensed conversation transcript
            const lines: string[] = [];
            const userMessages: string[] = [];
            const assistantMessages: string[] = [];
            for (const evt of events) {
                if (evt.eventType === "user.message") {
                    const content = (evt.data as any)?.content;
                    if (content) {
                        const trimmed = String(content).trim();
                        // Canvas actions are wire-format JSON, not prose —
                        // titling a session "canvas-action action send data"
                        // is how one leaked into a session list. Runtime
                        // notices ("[SYSTEM: ...]") are not the user's words.
                        if (trimmed && !trimmed.startsWith("[canvas-action] ") && !/^\[(SYSTEM:|WORKFLOW_UPDATE\b|SANDBOX_CLEANUP_RUN_ENDED\b)/i.test(trimmed)) {
                            lines.push(`User: ${trimmed.slice(0, 200)}`);
                            userMessages.push(trimmed);
                        }
                    }
                } else if (evt.eventType === "assistant.message") {
                    const content = (evt.data as any)?.content;
                    if (content) {
                        const trimmed = String(content).trim();
                        if (trimmed) {
                            lines.push(`Assistant: ${trimmed.slice(0, 200)}`);
                            assistantMessages.push(trimmed);
                        }
                    }
                }
            }
            if (lines.length === 0) return "";

            const persistSummaryTitle = async (
                rawTitle: string,
                source: "llm" | "fallback",
            ): Promise<string | null> => {
                // Defensive cleanup: models occasionally wrap the title in
                // quotes or add trailing punctuation despite instructions.
                // Models sometimes emit HTML-escaped text when the material
                // they summarized was itself escaped, which persisted titles
                // like "PostgreSQL &amp; MySQL". Titles are rendered as plain
                // text everywhere, so decode before storing. (&amp; last, or
                // "&amp;lt;" would collapse to "<".)
                const cleaned = String(rawTitle || "")
                    .trim()
                    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
                    .replace(/[.。!?…\s]+$/g, "")
                    .replace(/&lt;/g, "<")
                    .replace(/&gt;/g, ">")
                    .replace(/&quot;/g, '"')
                    .replace(/&#0?39;|&apos;/g, "'")
                    .replace(/&nbsp;/g, " ")
                    .replace(/&amp;/g, "&")
                    .trim();
                const title = cleaned.slice(0, 60).trim();
                if (!title) return null;
                const finalTitle = agentTitlePrefix ? `${agentTitlePrefix}: ${title}` : title;
                // The reread avoids unnecessary writes; the CMS predicate closes
                // the remaining race with a rename, deletion or system conversion.
                const latest = await catalog.getSession(input.sessionId);
                if (!latest || latest.isSystem || latest.titleLocked) return latest?.title || "";
                if (!await catalog.updateSessionTitleIfUnlocked(input.sessionId, finalTitle)) {
                    return (await catalog.getSession(input.sessionId))?.title || "";
                }
                activityCtx.traceInfo(`[summarizeSession] ${source} title="${finalTitle}"`);
                return title;
            };

            const buildFallbackSummaryTitle = (): string => {
                const sourceText = userMessages[0] || assistantMessages[0] || transcript;
                const cleanedWords = String(sourceText)
                    .replace(/\s+/g, " ")
                    .trim()
                    .split(" ")
                    .map((word) => word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
                    .filter(Boolean);
                if (cleanedWords.length === 0) return "Recent Conversation";
                const desiredWords = Math.min(5, Math.max(3, cleanedWords.length >= 3 ? 3 : cleanedWords.length));
                const summary = cleanedWords.slice(0, desiredWords).join(" ");
                return summary || "Recent Conversation";
            };

            const transcript = lines.join("\n");
            const summaryPrompt = sessionSummaryTitlePrompt(transcript);

            // Use a one-shot CopilotSession to generate the title.
            // Prefer the default provider from the registry (works without GitHub token).
            const defaultProvider = sessionManager.resolveDefaultProvider();
            const sdkVersion = typeof (sessionManager as any).resolveSdkVersionForActivity === "function"
                ? await (sessionManager as any).resolveSdkVersionForActivity(input.sessionId)
                : resolveCopilotSdkVersion();
            const sdk = createCopilotClient(
                { ...(githubToken ? { githubToken, gitHubToken: githubToken } : {}) },
                defaultProvider?.sdkProvider,
                defaultProvider?.toolCatalog,
                sdkVersion,
            );
            let title = "";
            let source: "llm" | "fallback" = "llm";
            // One budget for the whole one-shot: a runtime that stays alive but
            // stops answering must not hold the start, the create or the prompt.
            const deadlineAt = Date.now() + SUMMARIZE_SESSION_TIMEOUT_MS;
            const remainingMs = () => Math.max(0, deadlineAt - Date.now());
            const withinBudget = <T>(work: Promise<T>, what: string): Promise<T> => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                work.catch(() => {});
                return Promise.race([
                    work,
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error(`the title ${what} timed out`)), remainingMs());
                    }),
                ]).finally(() => { if (timer) clearTimeout(timer); });
            };
            try {
                await withinBudget(sdk.start(), "runtime start");
                if (!defaultProvider && !githubToken) {
                    activityCtx.traceInfo("[summarizeSession] no provider and no GitHub token — skipping");
                    return "";
                }
                let sessionOpts: any;
                if (sdkVersion === "v2") {
                    const utilityModel: string | undefined = !defaultProvider && typeof sessionManager.resolveCapiUtilityModel === "function"
                        ? await withinBudget<string | undefined>(sessionManager.resolveCapiUtilityModel(sdk), "utility model lookup").catch(() => undefined)
                        : undefined;
                    const routing = buildCopilotV2SessionModelConfig({
                        model: defaultProvider ? defaultProvider.modelName : (utilityModel || "gpt-4o-mini"),
                        providerId: defaultProvider?.providerId,
                        provider: defaultProvider?.sdkProvider,
                    });
                    sessionOpts = {
                        ...textOnlyCopilotSessionOptions("v2"),
                        ...(routing.model ? { model: routing.model } : {}),
                        github: routing.github,
                        ...(routing.inference ? { inference: routing.inference } : {}),
                        permissions: { onRequest: approvePermissionForSession },
                    };
                } else {
                    sessionOpts = {
                        ...textOnlyCopilotSessionOptions("v1"),
                        onPermissionRequest: approvePermissionForSession,
                        ...(defaultProvider
                            ? { model: defaultProvider.modelName, provider: defaultProvider.sdkProvider }
                            : { model: "gpt-4o-mini" }),
                    };
                }
                const tempSession: any = await withinBudget((sdk as any).createSession(sessionOpts), "session create");
                if (sdkVersion === "v2" && typeof tempSession.sendAndWait === "function") {
                    try {
                        const structured = await tempSession.sendAndWait(
                            { prompt: summaryPrompt },
                            SummaryTitleSchema,
                            remainingMs(),
                        );
                        title = structured.title;
                    } catch (schemaErr: any) {
                        activityCtx.traceInfo(`[summarizeSession] v2 structured responseSchema fallback: ${schemaErr?.message ?? schemaErr}`);
                        if (remainingMs() <= 500) throw schemaErr;
                        title = await sendCopilotPrompt(tempSession, summaryPrompt, remainingMs());
                    }
                } else {
                    title = await sendCopilotPrompt(tempSession, summaryPrompt, remainingMs());
                }
            } catch (err: any) {
                activityCtx.traceInfo(`[summarizeSession] failed: ${err.message}`);
                title = buildFallbackSummaryTitle();
                source = "fallback";
            } finally {
                // The one-shot runtime must not outlive the activity, whatever happened above.
                // A spent budget means the runtime stopped answering: force it instead of
                // waiting up to another stop timeout for a graceful stop.
                if (remainingMs() === 0) {
                    try { await sdk.forceStop(); }
                    catch (err: any) { activityCtx.traceInfo(`[summarizeSession] force-stop failed: ${err?.message ?? err}`); }
                } else {
                    await stopCopilotClient(sdk);
                }
            }
            // Storage failures must fail the activity, not trigger an unguarded
            // fallback or turn a failed write into a successful summary.
            const savedTitle = await persistSummaryTitle(title, source);
            if (savedTitle !== null) return savedTitle;
            return await persistSummaryTitle(buildFallbackSummaryTitle(), "fallback") ?? "";
        });
    }

    // ── resolveAgentConfig ────────────────────────────────────
    // Resolves a loaded agent definition by name. User-creatable agents return
    // creatable=true. Worker-managed system agents return creatable=false so
    // callers can surface a clear error instead of spawning them.
    //
    // Matching, package privacy, and owner shadowing all live in
    // resolveAgentDefinitionForCaller — shared with the control bridge so
    // spawn_agent/create_agent_session and this activity can never disagree
    // about which agent a name means.
    registerHandoffActivity(runtime, "resolveAgentConfig", async (
        _activityCtx: any,
        input: { agentName: string; callerSessionId?: string; binding?: { packageId?: string; source?: "deployment" } },
    ): Promise<ResolvedAgentDefinition | null> => {
        // Top-level verification sessions already selected a package/deployment
        // copy at creation. Keep that selection through the startup resolver.
        // An unavailable pin yields no definition; it never falls back by name.
        const pinnedCandidates = (agents?: any[]) => agents?.filter(agent =>
            (!input.binding?.packageId || agent.packageId === input.binding.packageId)
            // An exact earlier package revision (workflow package pins, R18) answers only its own binding.
            && (!agent.pinnedRevision || agent.packageId === input.binding?.packageId)
            && (input.binding?.source !== "deployment" || (!agent.packageId && agent.packageScope == null)));
        return resolveAgentDefinitionForCaller({
            agentName: input.agentName,
            userAgents: pinnedCandidates(userAgents),
            systemAgents: pinnedCandidates(systemAgents),
            // PACKAGE PRIVACY, enforced at RESOLUTION rather than at creation.
            //
            // Workers install every enabled package, including other users'
            // user-scope ones, so `userAgents` is a fleet-wide list with no
            // tenancy in it. The Web API filters package agents when a session
            // is created (`_authorizePackageAgentCreate`), but `spawn_agent`
            // reaches this activity directly and never passes through that
            // filter — so a name match alone would hand Alice's private agent,
            // prompt and all, to Bob's session.
            //
            // It has to be enforced HERE and not at spawn time: the return
            // value carries the agent's full prompt, and merely returning it
            // writes that prompt into the caller's orchestration history.
            //
            // Deployment-owned plugin agents carry no package owner and stay
            // public, exactly as before.
            getCallerOwnerKey: () => resolveCallerAgentOwnerKey(catalog, input.callerSessionId),
        });
    });

    registerHandoffActivity(runtime, "resolveAgentForRequiredTool", async (
        _activityCtx: any,
        input: { requiredTool: string; callerSessionId?: string },
    ): Promise<RequiredToolAgentResolution> => {
        return resolveAgentDefinitionForRequiredToolForCaller({
            requiredTool: input.requiredTool,
            userAgents: unpinnedAgents(userAgents),
            systemAgents,
            getCallerOwnerKey: () => resolveCallerAgentOwnerKey(catalog, input.callerSessionId),
        });
    });

    // ── spawnChildSession ─────────────────────────────────────
    // Creates a child session via the PilotSwarmClient SDK.
    // System child agents with a stable agentId use a deterministic UUID.
    // Other child sessions use a random UUID.
    // Goes through the full SDK path: CMS registration + orchestration startup.
    /**
     * An activity that sends to, commands, spawns under
     * or ends another session acts for the orchestration that scheduled it. An
     * identity session is reached only from its own tree (no admin bypass), and
     * an identity session reaches nothing outside it. Fails closed: an unknown
     * caller, a failed lookup or a catalog without identities refuses.
     */
    const assertActivityIdentityAccess = async (activityCtx: any, sdkClient: PilotSwarmClient, targetSessionId: string, action: string): Promise<string | null> => {
        const caller = sessionIdOfInstance(activityCtx?.instanceId);
        await checkSessionInteraction((sdkClient as any)._catalog, caller, targetSessionId, { action, failClosed: true });
        return caller;
    };

    registerHandoffActivity(runtime, "spawnChildSession", async (
        activityCtx: any,
        input: { parentSessionId: string; config: SerializableSessionConfig; task: string; nestingLevel?: number; isSystem?: boolean; title?: string; agentId?: string; splash?: string; titleIsExplicit?: boolean; requiredTool?: string; workspaceChosen?: boolean; lockTitle?: boolean },
    ): Promise<string> => {
        if (input.lockTitle !== undefined && typeof input.lockTitle !== "boolean") {
            throw new Error("lockTitle must be a boolean.");
        }
        if (input.lockTitle === true && !input.title?.trim()) {
            throw new Error("lockTitle=true requires a nonempty title.");
        }
        // A root-only agent is never anyone's child: refused before the child session exists.
        const spawnBoundName = input.config.boundAgentName ?? input.agentId;
        if (spawnBoundName) {
            const pinnedPackage = input.config.boundAgentPackageId;
            const boundCopies = (agents?: any[]) => pinnedPackage
                ? agents?.filter(a => a.packageId === pinnedPackage)
                : input.config.boundAgentSource === "deployment"
                    ? agents?.filter(a => !a.packageId && a.packageScope == null)
                    : unpinnedAgents(agents);
            const bound = await resolveAgentDefinitionForCaller({
                agentName: spawnBoundName,
                userAgents: boundCopies(userAgents),
                systemAgents: boundCopies(systemAgents),
                getCallerOwnerKey: () => resolveCallerAgentOwnerKey(catalog, input.parentSessionId),
            });
            if (bound?.rootOnly === true) {
                throw new AgentPlacementError(`The agent ${spawnBoundName} runs only as a top-level session, not as a sub-agent.`);
            }
        }
        const startedAt = Date.now();
        const trace = (message: string) => {
            activityCtx.traceInfo(`[spawnChildSession] +${Date.now() - startedAt}ms ${message}`);
        };
        const isDeterministicSystemChild = Boolean(input.isSystem && input.agentId);
        const childSessionId = isDeterministicSystemChild
            ? systemChildAgentUUID(input.parentSessionId, input.agentId!)
            : crypto.randomUUID();
        trace(`child=${childSessionId} parent=${input.parentSessionId} nesting=${input.nestingLevel ?? 0} isSystem=${input.isSystem ?? false} agent=${input.agentId ?? "custom"}`);
        // A child is never spawned under a parent that cannot be read, in time, or is not there, a system child
        // included: refused before any client, row or reuse.
        if (catalog) {
            let parentRow: Awaited<ReturnType<SessionCatalog["getSession"]>>;
            try {
                parentRow = await cmsRetryCritical(
                    `spawnChildSession.getSession parent-check parent=${input.parentSessionId}`,
                    () => parentReadWithin(catalog!.getSession(input.parentSessionId)),
                    (msg) => activityCtx.traceInfo(msg),
                );
            } catch (error) {
                throw identityParentUnavailable(null, input.parentSessionId, isTransientCmsError(error));
            }
            if (!parentRow) throw identityParentMissing(null, input.parentSessionId);
        }
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient({
            ...internalClientConfig(),
            traceWriter: (message: string) => trace(message),
        });
        try {
            const clientStartAt = Date.now();
            await startInternalClient(sdkClient);
            trace(`sdkClient.start done (${Date.now() - clientStartAt}ms)`);
            // Refuse spawn-under an identity session before any other spawn work.
            const spawnCaller = await assertActivityIdentityAccess(activityCtx, sdkClient, input.parentSessionId, "Spawn under");

            if (isDeterministicSystemChild && catalog) {
                const existingCheckAt = Date.now();
                // Critical: missing this read causes a duplicate child spawn for
                // a deterministic system agent (same UUID, two creates).
                const existing = await cmsRetryCritical(
                    `spawnChildSession.getSession existing-check session=${childSessionId}`,
                    () => catalog!.getSession(childSessionId),
                    (msg) => activityCtx.traceInfo(msg),
                );
                trace(`catalog.getSession existing check done (${Date.now() - existingCheckAt}ms)`);
                if (existing && !["completed", "failed", "terminated"].includes(existing.state)) {
                    trace(`reusing existing live system child: ${childSessionId}`);
                    return childSessionId;
                }
            }

            // Mark as system session BEFORE createSession so OrchestrationInput gets isSystem=true
            if (input.isSystem) {
                sdkClient.systemSessions.add(childSessionId);
            }

            // The lineage's EFFECTIVE owner, read once: the nearest owned
            // ancestor's user, or the SYSTEM user principal when the lineage
            // is system. It decides the model a moved parent's child may run
            // and, below, the child's owner. A failed read is remembered, so
            // the model choice does not take it for an ownerless lineage.
            let lineageReadFailed = false;
            let lineageOwner: Promise<any> | null = null;
            // The walk reads the parent's row first; the owner step below keeps it
            // so a cold Worker spawn makes ZERO extra DB queries to check parent sandbox kind.
            let lineageParentRow: any = null;
            const readLineageOwner = () => lineageOwner ??= (async () => {
                const ownerLookupAt = Date.now();
                const owner = await resolveEffectiveSpawnOwner(
                    // Critical: skipping this read leaves the child unowned,
                    // making it invisible under owner-filtered tree views.
                    async (id) => {
                        try {
                            const r = await cmsRetryCritical(
                                `spawnChildSession.getSession ancestor=${id}`,
                                () => catalog!.getSession(id),
                                (msg) => activityCtx.traceInfo(msg),
                            );
                            if (id === input.parentSessionId) lineageParentRow = r;
                            return r;
                        } catch (err) {
                            lineageReadFailed = true;
                            throw err;
                        }
                    },
                    input.parentSessionId,
                );
                trace(`owner inheritance lookup done (${Date.now() - ownerLookupAt}ms; ${owner ? "found" : "none"})`);
                return owner;
            })();

            // The moved-parent rule (CMS 0111), then model normalization.
            const childConfig = await orchestrationSpawnChildConfig({
                config: input.config,
                parentSessionId: input.parentSessionId,
                sessionManager,
                catalog,
                getLineageOwner: async () => {
                    const owner = catalog ? await readLineageOwner() : null;
                    if (lineageReadFailed) throw new Error("the parent's lineage could not be read");
                    return owner;
                },
                trace,
                log: (msg) => activityCtx.traceInfo(msg),
            });

            // Inherit the lineage's EFFECTIVE owner so the spawned child
            // renders under the same owner-filtered tree the parent already
            // passes (system sessions are ownerless by design — mapping to
            // the System user lets the child resolve the admin-stored System
            // GitHub Copilot key through the ordinary per-owner path while
            // staying a normal deletable session). True system children
            // (input.isSystem — the worker-managed agents) stay unowned by
            // design and keep their is_system row flag.
            let fetchedParentRow: any = null;
            let inheritedOwner: any = null;
            if (!input.isSystem && catalog) {
                inheritedOwner = await readLineageOwner();
                fetchedParentRow = lineageParentRow;
            }

            // Session workspaces: a record the parent chose is checked here,
            // so a bad folder fails at spawn. An inherited one is not: the
            // parent is already using it.
            if (input.workspaceChosen && input.config.workspace) {
                const parentRow = fetchedParentRow ?? (catalog
                    ? await cmsRetryBestEffort(`spawnChildSession.getSession parent=${input.parentSessionId}`, () => catalog!.getSession(input.parentSessionId), (msg) => activityCtx.traceInfo(msg))
                    : null);
                if (parentRow) fetchedParentRow = parentRow;
                if (catalog && !(await sandboxKindDecidedForFolders(input.parentSessionId, parentRow, catalog, sessionManager))) {
                    throw new Error("WORKSPACE_UNAVAILABLE: the parent session's sandbox kind could not be read; no child was created.");
                }
                if (parentRow?.toolsSandboxKind === "dedicated" || parentRow?.toolsSandboxKind === "shared") {
                    const refused = await refuseManagedHomeSubFolder(sessionManager.getWorkspaceProvider(), {
                        sessionId: childSessionId, owner: parentRow.owner,
                    }, workspaceFolderRefs(input.config.workspace));
                    if (refused) throw new Error(`${refused.code}: ${refused.message}`);
                }
                const checked = await checkWorkspaceForSpawn(sessionManager.getWorkspaceProvider(), {
                    sessionId: childSessionId,
                    rootSessionId: (parentRow as any)?.rootSessionId ?? input.parentSessionId,
                    workspace: input.config.workspace,
                    revision: 1,
                    workerNodeId: workerNodeId ?? os.hostname(),
                    turnIndex: 0,
                });
                trace(`workspace check done (ok=${checked.ok}${checked.ok ? "" : ` code=${checked.code}`})`);
                if (!checked.ok) throw new Error(`${checked.code}: ${checked.message}`);
            }

            if (fetchedParentRow?.toolsSandboxKind && typeof sessionManager.noteSessionSandboxKind === "function") {
                sessionManager.noteSessionSandboxKind(
                    input.parentSessionId,
                    fetchedParentRow.lifetimeId ?? null,
                    fetchedParentRow.toolsSandboxKind,
                );
            }

            // Create the child session via the SDK — handles CMS row + orchestration start
            const childWorkspaceRef = input.workspaceChosen && input.config.workspace
                ? `${input.config.workspace.root}:${input.config.workspace.folder ?? ""}`
                : undefined;
            // For system children, always defer parent-sandbox enforcement to the atomic
            // in-transaction check inside lockLiveParent (cms.createSession) whenever the catalog supports it,
            // avoiding an extra pre-create requireSessionSandboxBinding round trip even when the parent is cached.
            const deferSystemParentCheck = Boolean(
                input.isSystem === true
                && (catalog as any)?.handlesToolsSandboxCreateInTx === true,
            );
            const inheritedSandbox = !deferSystemParentCheck && typeof sessionManager.resolveChildToolsSandboxForSpawn === "function"
                ? await sessionManager.resolveChildToolsSandboxForSpawn(input.parentSessionId, {
                    childOwner: inheritedOwner ?? null,
                    parentLifetimeId: fetchedParentRow?.lifetimeId ?? null,
                    ...(childWorkspaceRef !== undefined ? { childWorkspaceRef } : {}),
                })
                : {};
            const childIsDedicated = fetchedParentRow?.toolsSandboxKind === "dedicated"
                || (inheritedSandbox as any)?.toolsSandbox?.kind === "dedicated";
            if (childIsDedicated) {
                const wp = safeWorkspaceProvider();
                if (wp && (sdkClient as any).config) (sdkClient as any).config.workspaceProvider = wp;
            }
            const createSessionAt = Date.now();
            const spawnPayload = {
                sessionId: childSessionId,
                parentSessionId: input.parentSessionId,
                ...(deferSystemParentCheck ? { toolsSandboxRefuseManagedParent: true } : {}),
                identityAccess: { sessionId: spawnCaller },
                nestingLevel: input.nestingLevel,
                // S2RT-F3: a sub-agent counts toward its parent's budget, checked atomically with its creation (child-budget.ts).
                ...spawnAgentCreationBudget(input.isSystem === true, WORKFLOW_CHILD_BUDGET_MAX),
                ...childModelCreationOptions(childConfig),
                ...(input.config.workspace ? { workspace: input.config.workspace } : {}),
                ...(input.config.workspaceDefaults !== undefined ? { workspaceDefaults: input.config.workspaceDefaults } : {}),
                ...(input.config.workingDirectory ? { workingDirectory: input.config.workingDirectory } : {}),
                systemMessage: input.config.systemMessage,
                boundAgentName: input.config.boundAgentName,
                boundAgentPackageId: input.config.boundAgentPackageId,
                boundAgentSource: input.config.boundAgentSource,
                detachedPackageToolPolicy: input.config.detachedPackageToolPolicy,
                promptLayering: input.config.promptLayering,
                toolNames: input.config.toolNames,
                ...(input.config.toolGrant ? { toolGrant: input.config.toolGrant } : {}),
                ...(input.config.toolCeiling ? { toolCeiling: input.config.toolCeiling } : {}),
                waitThreshold: input.config.waitThreshold,
                agentId: input.agentId,
                ...(inheritedOwner ? { owner: inheritedOwner } : {}),
            };
            const session = inheritedSandbox.toolsSandbox
                ? await sdkClient._createSessionWithToolsSandbox({
                    ...spawnPayload,
                    toolsSandbox: inheritedSandbox.toolsSandbox,
                    resolvedToolsSandboxProfile: inheritedSandbox.resolvedToolsSandboxProfile,
                })
                : await sdkClient.createSession(spawnPayload as any);
            trace(`sdkClient.createSession done (${Date.now() - createSessionAt}ms)`);

            // One-time metadata write: isSystem, title, agentId, splash
            const meta: Record<string, any> = {};
            if (input.isSystem) meta.isSystem = true;
            // Named agents get a prefixed title: "Agent Title: <shortId>"
            // System agents keep their fixed title as-is.
            if (input.title && (input.titleIsExplicit || input.isSystem)) {
                meta.title = input.title;
            } else if (input.title) {
                meta.title = `${input.title}: ${childSessionId.slice(0, 8)}`;
            }
            if (input.agentId) meta.agentId = input.agentId;
            if (input.splash) meta.splash = input.splash;
            // Resolve mobile metadata through the same package pin and caller
            // visibility rules as the prompt/tools, including for older inputs
            // that carry only an agent id. A bare first match can expose another
            // user's copy when private and shared packages have the same name.
            let agentDisplayTitle: string | undefined;
            if (input.agentId) {
                const packageId = input.config.boundAgentPackageId;
                const fromBoundCopy = (agents?: any[]) => packageId
                    ? agents?.filter(a => a.packageId === packageId)
                    : input.config.boundAgentSource === "deployment"
                        ? agents?.filter(a => !a.packageId && a.packageScope == null)
                        : unpinnedAgents(agents);
                const agentDef = await resolveAgentDefinitionForCaller({
                    agentName: input.config.boundAgentName ?? input.agentId,
                    userAgents: fromBoundCopy(userAgents),
                    systemAgents: fromBoundCopy(systemAgents),
                    getCallerOwnerKey: () => resolveCallerAgentOwnerKey(catalog, input.parentSessionId),
                });
                if (agentDef?.splashMobile) meta.splashMobile = agentDef.splashMobile;
                agentDisplayTitle = agentDef?.title;
            }
            if (meta.title && input.lockTitle !== undefined) {
                const prefix = !input.isSystem ? agentDisplayTitle : undefined;
                meta.title = buildStoredSessionTitle(
                    { agentId: input.agentId, title: prefix ? `${prefix}: ${childSessionId.slice(0, 8)}` : meta.title },
                    meta.title,
                    prefix ? [prefix] : [],
                );
            }
            if (input.lockTitle !== undefined) meta.titleLocked = input.lockTitle;
            if (Object.keys(meta).length > 0 && catalog) {
                const metaAt = Date.now();
                // Critical: title/agentId/splash drive UI rendering of the
                // newly-spawned child. Idempotent — set-style update.
                await cmsRetryCritical(
                    `spawnChildSession.updateSession meta session=${childSessionId}`,
                    () => catalog!.updateSession(childSessionId, meta),
                    (msg) => activityCtx.traceInfo(msg),
                );
                trace(`catalog.updateSession meta done (${Date.now() - metaAt}ms)`);
            }

            // Fire the initial task prompt (non-blocking: just enqueues).
            // This prompt is orchestration-generated bootstrap state for the child
            // session, not an actual user-authored message inside that child chat.
            const sendAt = Date.now();
            await session.send(input.task, {
                ...bootstrapTurnOptions(input.requiredTool),
                // The comment above says it: this is orchestration-generated
                // bootstrap state, not a user-authored message. Say so in the
                // record, or the child's transcript opens under "You:".
                sender: { kind: "agent", sessionId: input.parentSessionId, display: "parent agent · task" },
            });
            trace(`session.send bootstrap done (${Date.now() - sendAt}ms)`);

            trace(`session created and task sent: ${childSessionId}`);
            return childSessionId;
        } finally {
            const clientStopAt = Date.now();
            await sdkClient.stop();
            trace(`sdkClient.stop done (${Date.now() - clientStopAt}ms total=${Date.now() - startedAt}ms)`);
        }
    });

    // ── sendToSession ───────────────────────────────────────
    // Sends a message to any session's orchestration event queue directly.
    // Does NOT call session.send() (which tries to start/resume the orchestration).
    // Instead, enqueues directly to the existing orchestration's "messages" queue.
    runtime.registerActivity("sendToSession", async (
        activityCtx: any,
        input: { sessionId: string; message: string },
    ): Promise<void> => {
        activityCtx.traceInfo(`[sendToSession] session=${input.sessionId} msg="${input.message.slice(0, 60)}"`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const orchestrationId = `session-${input.sessionId}`;
            await assertTargetOrchestrationSupported(
                (sdkClient as any).duroxideClient,
                orchestrationId,
                input.sessionId,
                "sendToSession",
            );
            const info = await (sdkClient as any)._getSessionInfo(input.sessionId);
            if (info?.status === "failed") {
                throw new Error(
                    `Session ${input.sessionId.slice(0, 8)} is a failed terminal orchestration and cannot accept new messages.`,
                );
            }
            if (
                info?.status === "completed"
                && info?.parentSessionId
                && !info?.isSystem
                && !info?.cronActive
                && !info?.cronInterval
            ) {
                throw new Error(
                    `Session ${input.sessionId.slice(0, 8)} is a completed terminal orchestration and cannot accept new messages.`,
                );
            }
            await assertActivityIdentityAccess(activityCtx, sdkClient, input.sessionId, "Send to session");
            // Enqueue directly to the orchestration's event queue. FU-9: the calling orchestration is an agent session
            // (a parent's message_agent, a child's failure report), so its prompt is an agent's, never a person's.
            const markerReader = resolveSystemWorkflowMarkerReader(catalog, sdkClient);
            const sender = agentSender(sessionIdOfInstance(activityCtx?.instanceId),
                input.message.startsWith("[CHILD_UPDATE") ? "sub-agent" : "parent agent");
            await enqueueGuardedSessionEvent({
                markerReader,
                instanceId: orchestrationId,
                sessionId: input.sessionId,
                send: () => (sdkClient as any).duroxideClient.enqueueEvent(
                    orchestrationId, "messages", JSON.stringify({ prompt: input.message, sender }),
                ),
            });
            activityCtx.traceInfo(`[sendToSession] enqueued to ${orchestrationId}`);
        } finally {
            await sdkClient.stop();
        }
    });

    // ── Workflow lifecycle commands (S7-DX2) ────────────────
    /**
     * An operator's lifecycle command (the agent manager's manage_agent_session) for `targetSessionId`, which its caller has
     * authorized: a workflow's is applied in the store (applyOperatorCommandToWorkflow). True when nothing more is to
     * be sent; false when the caller queues the command.
     */
    const operatorCommandApplied = async (sdkClient: any, targetSessionId: string, command: unknown): Promise<boolean> => {
        if (!catalog?.workflowStore) return false;
        const facts = factStore ?? null;
        const applied = await applyOperatorCommandToWorkflow({
            store: catalog.workflowStore(),
            deleteSessionFacts: facts ? (sessionId: string) => facts.deleteSessionFactsForSession(sessionId) : null,
            duroxideClient: sdkClient._getDuroxideClient(),
        }, { targetSessionId, command });
        // A workflow with no active run has nothing for the store to apply: the command goes as before.
        return applied.action === "applied" && applied.receipt?.applied !== "none";
    };

    /**
     * A lifecycle command (cancel, done or delete) from the session whose orchestration runs `activityCtx` to its child
     * `targetSessionId`, for a workflow child: the workflow store applies it (applySessionCommandToWorkflow: only the
     * child's parent may send it; delete always deletes the child; cancel and done end its active run, S7-DX2). True when
     * nothing more is to be sent; false when the caller queues the command (a cancel or done that ended a begun run, for
     * its controller to finish, or any other target). Used by the sendCommandToSession activity and by the inline control
     * tools (complete_agent, cancel_agent, delete_agent), so both reach the store the same way.
     */
    const workflowChildCommandApplied = async (activityCtx: any, targetSessionId: string, command: unknown): Promise<boolean> => {
        if (!catalog?.workflowStore) return false;
        const facts = factStore ?? null;
        const applied = await applySessionCommandToWorkflow({
            store: catalog.workflowStore(),
            deleteSessionFacts: facts ? (sessionId: string) => facts.deleteSessionFactsForSession(sessionId) : null,
        }, { callerInstanceId: String(activityCtx.instanceId ?? ""), targetSessionId, command });
        if (applied.action !== "applied") return false;
        const how = applied.receipt ? `${applied.receipt.applied}, ${applied.receipt.status ?? "no run"}` : "already deleted";
        activityCtx.traceInfo(`[lifecycle] ${(command as { cmd?: string } | null)?.cmd} for workflow ${targetSessionId}: ${how}`);
        return true;
    };

    // ── sendCommandToSession ────────────────────────────────
    // Sends a raw JSON command directly to a session's orchestration event queue.
    // Unlike sendToSession, this does NOT wrap the payload in { prompt: ... }.
    runtime.registerActivity("sendCommandToSession", async (
        activityCtx: any,
        input: { sessionId: string; command: any },
    ): Promise<void> => {
        activityCtx.traceInfo(`[sendCommandToSession] session=${input.sessionId} cmd=${input.command?.cmd}`);
        // Owner 2026-11-11T05:25Z: complete_agent's done is never refused for the child's active Workflows: the child's own
        // done cascades to them, as a parent's shutdown does (their active runs are cancelled).
        // A workflow child's lifecycle command is applied in the workflow store
        // for the child's own parent (workflowChildCommandApplied); it is
        // queued only when that says so. Every other target keeps the queued
        // command. The activity's input and result are unchanged.
        if (await workflowChildCommandApplied(activityCtx, input.sessionId, input.command)) return;
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const commandCaller = await assertActivityIdentityAccess(activityCtx, sdkClient, input.sessionId, "Session command");
            const orchestrationId = `session-${input.sessionId}`;
            const targetVersion = await readTargetOrchestrationVersion(
                (sdkClient as any).duroxideClient,
                orchestrationId,
            );
            if (isRetiredSessionOrchestrationVersion(targetVersion)) {
                if (input.command?.cmd === "delete") {
                    await sdkClient.deleteSession(input.sessionId, { identityAccess: { sessionId: commandCaller } });
                    activityCtx.traceInfo(
                        `[sendCommandToSession] deleted retired session ${input.sessionId} (${targetVersion})`,
                    );
                    return;
                }
                throw retiredSessionOrchestrationError(targetVersion!, {
                    sessionId: input.sessionId,
                    operation: "sendCommandToSession",
                });
            }
            await enqueueGuardedSessionEvent({
                markerReader: resolveSystemWorkflowMarkerReader(catalog, sdkClient),
                instanceId: orchestrationId,
                sessionId: input.sessionId,
                send: () => (sdkClient as any).duroxideClient.enqueueEvent(
                    orchestrationId,
                    "messages",
                    JSON.stringify(input.command),
                ),
            });
            activityCtx.traceInfo(`[sendCommandToSession] enqueued to ${orchestrationId}`);
        } finally {
            await sdkClient.stop();
        }
    });

    // ── getSessionStatus ────────────────────────────────────
    // Gets the status of a session via the PilotSwarmClient SDK.
    const getSessionStatus = async (
        activityCtx: any,
        input: { sessionId: string },
        includeResultSource = false,
    ): Promise<string> => {
        activityCtx.traceInfo(`[getSessionStatus] session=${input.sessionId}`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const info = await sdkClient._getSessionInfo(input.sessionId, includeResultSource ? { includeResultSource: true } : undefined);
            return JSON.stringify({
                sessionId: info.sessionId,
                status: info.status,
                title: info.title,
                iterations: info.iterations,
                result: info.result,
                ...(includeResultSource && info.resultSource ? { resultSource: info.resultSource } : {}),
                error: info.error,
            });
        } finally {
            await sdkClient.stop();
        }
    };
    registerHandoffActivity(runtime, "getSessionStatus", getSessionStatus,
        (ctx: any, input: { sessionId: string }) => getSessionStatus(ctx, input, true));

    // ── getOrchestrationStats ───────────────────────────────
    // Gets duroxide orchestration runtime stats for a session.
    runtime.registerActivity("getOrchestrationStats", async (
        activityCtx: any,
        input: { sessionId: string },
    ): Promise<SessionOrchestrationStats | null> => {
        activityCtx.traceInfo(`[getOrchestrationStats] session=${input.sessionId}`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmManagementClient");

        const managementClient = new PilotSwarmManagementClient(internalClientConfig());
        try {
            await managementClient.start();
            return await managementClient.getOrchestrationStats(input.sessionId);
        } finally {
            await managementClient.stop();
        }
    });

    // ── listSessions ────────────────────────────────────────
    // Lists all sessions via the PilotSwarmClient SDK.
    runtime.registerActivity("listSessions", async (
        activityCtx: any,
        input: { includeSystem?: boolean; ownerQuery?: string; ownerKind?: string; includeTimestamps?: boolean },
    ): Promise<string> => {
        activityCtx.traceInfo(`[listSessions]`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            // Identity sessions: the caller is the orchestration that scheduled this activity. Its identity decides what
            // it sees; a caller whose identity cannot be established lists nothing (it never acts as the default).
            const callerSessionId = sessionIdOfInstance(activityCtx?.instanceId);
            const catalogForCaller: any = (sdkClient as any)._catalog;
            const callerIdentity = callerSessionId && typeof catalogForCaller?.getSessionIdentity === "function"
                ? await catalogForCaller.getSessionIdentity(callerSessionId).catch(() => null)
                : null;
            if (!callerIdentity) {
                throw new Error("list_sessions refused: the calling session's identity could not be established.");
            }
            const sessions = filterIdentityVisibleSessions(await sdkClient.listSessions(), callerIdentity)
                .filter((session) => matchesSessionOwnerFilters(session, input));
            return JSON.stringify(sessions.map(s => ({
                sessionId: s.sessionId,
                title: s.title,
                owner: s.owner ?? null,
                ownerKind: getSessionOwnerKind(s),
                status: s.status,
                iterations: s.iterations,
                parentSessionId: s.parentSessionId,
                error: s.error,
                // Old orchestrations retain their original activity response shape.
                ...(input.includeTimestamps === true ? { createdAt: s.createdAt, updatedAt: s.updatedAt } : {}),
            })));
        } finally {
            await sdkClient.stop();
        }
    });

    // ── listChildSessions ───────────────────────────────────
    // Lists direct child sessions of a parent with merged live status.
    const listChildSessions = async (
        activityCtx: any,
        input: { parentSessionId: string },
        includeResultSource = false,
    ): Promise<string> => {
        activityCtx.traceInfo(`[listChildSessions] parent=${input.parentSessionId}`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const enriched = await loadDirectChildSessionsWithClient(
                sdkClient,
                input.parentSessionId,
                catalog,
                includeResultSource,
                createConcurrencyLimiter(DIRECT_CHILD_READ_CONCURRENCY),
            );
            return JSON.stringify(enriched);
        } finally {
            await sdkClient.stop();
        }
    };
    registerHandoffActivity(runtime, "listChildSessions", listChildSessions,
        (ctx: any, input: { parentSessionId: string }) => listChildSessions(ctx, input, true));

    // ── notifyParent ────────────────────────────────────────
    // Sends a child_updates event to the parent orchestration so it can
    // wake up from durable sleep and process the child's result.
    // Uses raw enqueueEvent because it targets the "child_updates" queue,
    // not the standard "messages" queue that session.send() uses.
    runtime.registerActivity("notifyParent", async (
        activityCtx: any,
        input: { parentOrchId: string; childOrchId: string; childSessionId: string; update: any },
    ): Promise<void> => {
        activityCtx.traceInfo(`[notifyParent] parent=${input.parentOrchId} child=${input.childOrchId} type=${input.update?.type}`);
        if (!provider) throw new Error("No provider available");
        const { Client } = (await import("node:module")).createRequire(import.meta.url)("duroxide");
        const client = new Client(provider);
        const parentSessionId = input.parentOrchId.replace(/^session-/, "");
        await assertTargetOrchestrationSupported(client, input.parentOrchId, parentSessionId, "notifyParent");
        await client.enqueueEvent(
            input.parentOrchId,
            "child_updates",
            JSON.stringify({
                childOrchId: input.childOrchId,
                childSessionId: input.childSessionId,
                ...input.update,
            }),
        );
    });

    // ── getDescendantSessionIds ──────────────────────────────
    // Returns all descendant session IDs (children, grandchildren, etc.)
    // Used by cancel/delete to cascade to grandchildren.
    runtime.registerActivity("getDescendantSessionIds", async (
        activityCtx: any,
        input: { sessionId: string },
    ): Promise<string[]> => {
        activityCtx.traceInfo(`[getDescendantSessionIds] session=${input.sessionId}`);
        if (!catalog) return [];
        // Critical: delete cascade depends on this list. Skipping descendants
        // would orphan child sessions, so retry transient PG errors hard.
        const descendants = await cmsRetryCritical(
            `getDescendantSessionIds session=${input.sessionId}`,
            () => catalog!.getDescendantSessionIds(input.sessionId),
            (msg) => activityCtx.traceInfo(msg),
        );
        activityCtx.traceInfo(`[getDescendantSessionIds] found ${descendants.length} descendants`);
        return descendants;
    });

    // ── cancelSession ───────────────────────────────────────
    // Cancels a session's orchestration (terminates immediately).
    runtime.registerActivity("cancelSession", async (
        activityCtx: any,
        input: { sessionId: string; reason?: string },
    ): Promise<void> => {
        activityCtx.traceInfo(`[cancelSession] session=${input.sessionId} reason=${input.reason ?? "none"}`);
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            await assertActivityIdentityAccess(activityCtx, sdkClient, input.sessionId, "Cancel session");
            const orchestrationId = `session-${input.sessionId}`;
            // Cancel the orchestration via duroxide
            await (sdkClient as any).duroxideClient.cancelInstance(
                orchestrationId,
                input.reason ?? "Cancelled by parent",
            );
            // Update CMS status. Critical — terminal state must land in CMS
            // for clients to see the session as cancelled. Retry transient PG
            // errors hard; non-transient errors propagate to the caller.
            if (catalog) {
                await cmsRetryCritical(
                    `cancelSession.updateSession session=${input.sessionId}`,
                    () => catalog!.updateSession(input.sessionId, {
                        state: "cancelled",
                        lastError: input.reason ? `Cancelled: ${input.reason}` : "Cancelled",
                        waitReason: null,
                    }),
                    (msg) => activityCtx.traceInfo(msg),
                );
            }
            activityCtx.traceInfo(`[cancelSession] cancelled ${orchestrationId}`);
        } finally {
            await sdkClient.stop();
        }
    });

    // ── deleteSession ───────────────────────────────────────
    // Cancels a session's orchestration AND removes it from CMS.
    // Critical: a transient PG error during soft-delete would otherwise leave
    // the catalog row behind after shutdown, so retry transient PG errors hard.
    runtime.registerActivity("deleteSession", async (
        activityCtx: any,
        input: { sessionId: string; reason?: string; skipOrchestrationCancel?: boolean },
    ): Promise<void> => {
        activityCtx.traceInfo(
            `[deleteSession] session=${input.sessionId} reason=${input.reason ?? "none"}`
            + `${input.skipOrchestrationCancel ? " skipOrchestrationCancel" : ""}`,
        );
        if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

        await cmsRetryCritical(
            `deleteSession session=${input.sessionId}`,
            async () => {
                const sdkClient = new PilotSwarmClient(internalClientConfig());
                try {
                    await startInternalClient(sdkClient);
                    const deleteCaller = await assertActivityIdentityAccess(activityCtx, sdkClient, input.sessionId, "Delete session");
                    // This does both: CMS soft-delete + duroxide cancel (skipping
                    // self cancelInstance when this session's own orchestration
                    // is completing a graceful delete in 1.0.88+). The skip path is
                    // authorized by the identity check above.
                    if (input.skipOrchestrationCancel === true) {
                        await sdkClient._deleteSession(input.sessionId, { skipSelfOrchestrationCancel: true });
                    } else {
                        await sdkClient.deleteSession(input.sessionId, { identityAccess: { sessionId: deleteCaller } });
                    }
                } finally {
                    await sdkClient.stop();
                }
            },
            (msg) => activityCtx.traceInfo(msg),
        );
        activityCtx.traceInfo(`[deleteSession] deleted session-${input.sessionId}`);
    });

    // ── updateCmsState ─────────────────────────────────────
    // Updates a session's state in CMS (e.g. "rejected" for policy violations).
    // Critical: this is how terminal state lands in CMS; failure here desyncs
    // CMS from the orchestration's view, so retry transient PG errors hard.
    if (catalog) {
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla OrchCms
        runtime.registerActivity("updateCmsState", async (
            activityCtx: any,
            input: { sessionId: string; state: string; lastError?: string | null; waitReason?: string | null; closeControls?: boolean; endedTurn?: { name: string; number: string } },
        ): Promise<{ replacedClientMessageIds: string[] } | void> => {
            activityCtx.traceInfo(`[updateCmsState] session=${input.sessionId} state=${input.state}${input.closeControls ? " closeControls" : ""}`);
            const updates: { state: string; lastError?: string | null; waitReason?: string | null; closeControls?: boolean; endedTurn?: { name: string; number: string } } = {
                state: input.state,
            };
            if (input.closeControls === true) updates.closeControls = true;
            if (input.endedTurn) updates.endedTurn = input.endedTurn;
            if (Object.prototype.hasOwnProperty.call(input, "lastError")) updates.lastError = input.lastError ?? null;
            if (Object.prototype.hasOwnProperty.call(input, "waitReason")) updates.waitReason = input.waitReason ?? null;
            await cmsRetryCritical(
                `updateCmsState session=${input.sessionId} state=${input.state}`,
                () => catalog.updateSession(input.sessionId, { ...updates }),
                (msg) => activityCtx.traceInfo(msg),
            );
            if (input.closeControls !== true) return;
            // A give-up: the turn's result never reached the orchestration. A
            // turn end that ran in an attempt may already have delivered
            // converted steers; their queued messages must not run as well.
            const replacedClientMessageIds = await cmsRetryCritical(
                `updateCmsState turnReplaced session=${input.sessionId}`,
                () => catalog.turnReplaced(input.sessionId),
                (msg) => activityCtx.traceInfo(msg),
            );
            return { replacedClientMessageIds };
        });

        runtime.registerActivity("updateSessionModel", async (
            activityCtx: any,
            input: { sessionId: string; model: string; reasoningEffort?: string | null; contextTier?: string | null; source?: string | null },
        ): Promise<void> => {
            activityCtx.traceInfo(`[updateSessionModel] session=${input.sessionId} model=${input.model}`);
            await cmsRetryCritical(
                `updateSessionModel session=${input.sessionId}`,
                () => catalog.updateSession(input.sessionId, {
                    model: input.model,
                    reasoningEffort: input.reasoningEffort ?? null,
                    contextTier: input.contextTier ?? null,
                    modelResolutionSource: input.source ?? "model_switch",
                }),
                (msg) => activityCtx.traceInfo(msg),
            );
        });
    }

    // ── getWorkerSessionPolicy ──────────────────────────────
    // Returns the worker's session policy and allowed agent names.
    // This is the authoritative source — even if a rogue client omits policy
    // from the OrchestrationInput, the orchestration can fetch it from the worker.
    runtime.registerActivity("getWorkerSessionPolicy", async (
        _activityCtx: any,
        _input: {},
    ): Promise<{ policy: import("./types.js").SessionPolicy | null; allowedAgentNames: string[] }> => {
        return {
            policy: workerSessionPolicy ?? null,
            allowedAgentNames: workerAllowedAgentNames ?? [],
        };
    });

    // ── loadKnowledgeIndex ──────────────────────────────────
    // Reads curated skills and open asks from the facts table for
    // injection into agent context before each turn.
    if (factStore) {
        runtime.registerActivity("loadKnowledgeIndex", async (
            activityCtx: any,
            input: { cap?: number },
        ): Promise<{ skills: Array<{ key: string; name: string; description: string }>; asks: Array<{ key: string; summary: string }> }> => {
            activityCtx.traceInfo("[loadKnowledgeIndex] loading curated skills and open asks");
            const cap = input.cap ?? 50;
            // The fact store is off in identity sessions unless their identity declares facts on. Read nothing for
            // one; an unknown caller or a failed identity lookup reads nothing too (fail closed).
            if (catalog) {
                const caller = sessionIdOfInstance(activityCtx?.instanceId);
                let mode: string | null | undefined = "user";
                let known = false;
                let stored: unknown = null;
                try {
                    stored = caller && typeof catalog.getSessionIdentity === "function" ? await catalog.getSessionIdentity(caller) : null;
                    mode = caller && typeof catalog.getSessionIdentity === "function"
                        ? (stored as { mode?: string } | null)?.mode ?? null
                        : "user";
                    known = Boolean(caller) && typeof catalog.getSessionIdentity === "function";
                } catch {
                    mode = "user";
                }
                // An identity session reads the fact store only when its bound identity declares facts "on".
                const userFactsOn = known && mode === "user" && sessionIdentityFeatures(stored as any).facts === "on";
                if (mode !== "default" && !userFactsOn) {
                    activityCtx.traceInfo("[loadKnowledgeIndex] identity session: the fact store is off");
                    return { skills: [], asks: [] };
                }
            }
            const { skills, asks } = await loadKnowledgeIndexFromFactStore(factStore, cap);

            activityCtx.traceInfo(`[loadKnowledgeIndex] ${skills.length} skills, ${asks.length} asks`);
            return { skills, asks };
        });
    }

    // ── recordSessionEvent ──────────────────────────────────
    // Lightweight CMS event recording for orchestration-level lifecycle events
    // (waits, spawns, cron, commands) that don't happen inside an existing activity.
    // Best-effort: nothing in the orchestration reads these back; losing one
    // degrades UI completeness but does not affect orchestration correctness.
    runtime.registerActivity("recordSessionEvent", async (
        activityCtx: any,
        input: { sessionId: string; events: { eventType: string; data: unknown }[] },
    ): Promise<void> => {
        if (!catalog) return;
        const eventTypes = input.events.map((e) => e.eventType).join(",");
        await cmsRetryBestEffort(
            `recordSessionEvent session=${input.sessionId} events=${eventTypes}`,
            () => catalog!.recordEvents(input.sessionId, input.events, workerNodeId),
            (msg) => activityCtx.traceInfo(msg),
        );
        // Explicit signal disposition updates (no cross-subsystem DB trigger on session_events).
        const webhookStore = (catalog as any)?.webhooks;
        if (webhookStore && typeof webhookStore.recordSignalDisposition === "function") {
            for (const ev of input.events) {
                if (ev.eventType !== "session.signal_consumed" && ev.eventType !== "session.signal_dropped") continue;
                const receiptId = (ev.data as any)?.source?.receiptId;
                if (typeof receiptId === "string" && receiptId) {
                    const disposition = ev.eventType === "session.signal_consumed" ? "consumed" : "dropped";
                    await cmsRetryBestEffort(
                        `recordSignalDisposition receipt=${receiptId} disposition=${disposition}`,
                        () => webhookStore.recordSignalDisposition(receiptId, disposition, input.sessionId),
                        (msg) => activityCtx.traceInfo(msg),
                    );
                }
            }
        }
    });

    // ── recheckSessionMessage / releaseSessionMessages (1.0.91) ──────────────────────
    // A queued session message or Workflow message is released to this session's prompt only after this check, at its
    // arrival and again at each release (each a fresh call). The class comes from the stored item (its stamped sender and
    // ids), never from a header alone. releaseSessionMessages decides every protected input of one dispatch together at
    // one release boundary, each item with its own allow or deny (decideQueuedRelease); recheckSessionMessage is the same
    // decision for one item. A refusal returns a fixed reason, and records that reason (nothing else) on the SENDING
    // session when one is known from trusted data and live: the recipient's model and transcript get nothing.
    // Quarantined carryover (no trusted origin) is refused and traced on the worker only. A failure refuses.
    // 1.0.91 (Security round 7, finding 2): no allow is held across a wait. Reporting a refusal reads and writes the
    // sending session, so after any report the still-allowed items are decided again; only a decision that refuses
    // nothing new is returned, and nothing waits between it and the return.
    // TLA+: docs/formal/session-messaging/QueuedSessionMessage.tla Arrive, Take, Dispatch, ReleaseStash (Allowed; a
    // no-origin item never passes: TrustNoOrigin), ReportRefusal (a report reopens the decision: Redecide)
    const releaseQueued = async (activityCtx: any, recipientSessionId: string, stage: "arrival" | "release", items: QueuedReleaseItem[]) => {
        const decide = async (subset: QueuedReleaseItem[]): Promise<Array<{ reason: SessionMessageRefusal | null; origin: string | null }>> => {
            try {
                return await decideQueuedRelease(catalog, catalog?.workflowStore ? catalog.workflowStore() : null, recipientSessionId, subset);
            } catch {
                return subset.map(() => ({ reason: SESSION_MESSAGE_REFUSALS.CHECK_UNAVAILABLE, origin: null }));
            }
        };
        const report = async (reason: SessionMessageRefusal, origin: string | null) => {
            (reason === SESSION_MESSAGE_REFUSALS.QUARANTINED ? activityCtx.traceWarn ?? activityCtx.traceInfo : activityCtx.traceInfo)
                .call(activityCtx, `[recheckSessionMessage] ${stage}: refused (${reason})`);
            if (catalog && origin && origin !== recipientSessionId) {
                const live = await catalog.getSessionIdentity?.(origin).catch(() => null);
                if (live) {
                    await cmsRetryBestEffort(`recheckSessionMessage refusal session=${origin}`,
                        () => catalog!.recordEvents(origin, [{ eventType: "session.message_undelivered", data: { reason, stage } }], workerNodeId),
                        (msg) => activityCtx.traceInfo(msg));
                }
            }
        };
        const answers: Array<{ allow: true } | { allow: false; reason: SessionMessageRefusal }> = items.map(() => ({
            allow: false, reason: SESSION_MESSAGE_REFUSALS.CHECK_UNAVAILABLE,
        }));
        // Each round decides the items still open; a round that refuses something reports it, then decides the rest
        // again. The open set only shrinks, so this ends after at most items.length + 1 decisions.
        let open = items.map((_, index) => index);
        while (open.length > 0) {
            const decided = await decide(open.map((index) => items[index]));
            const refused: Array<{ reason: SessionMessageRefusal; origin: string | null }> = [];
            const allowed: number[] = [];
            open.forEach((index, position) => {
                const entry = decided[position];
                if (entry?.reason === null) allowed.push(index);
                else {
                    const reason = entry?.reason ?? SESSION_MESSAGE_REFUSALS.CHECK_UNAVAILABLE;
                    answers[index] = { allow: false, reason };
                    refused.push({ reason, origin: entry?.origin ?? null });
                }
            });
            if (refused.length === 0) {
                for (const index of allowed) answers[index] = { allow: true };
                break;
            }
            for (const { reason, origin } of refused) await report(reason, origin);
            open = allowed;
        }
        return answers;
    };
    const releaseItemOf = (input: any): QueuedReleaseItem => ({
        clientMessageIds: Array.isArray(input?.clientMessageIds) ? input.clientMessageIds : [],
        sender: input?.sender ?? null, prompt: typeof input?.prompt === "string" ? input.prompt : null, provenOlder: input?.provenOlder === true,
        ...(input?.olderCarry === true ? { olderCarry: true } : {}),
    });
    runtime.registerActivity("recheckSessionMessage", async (
        activityCtx: any,
        input: { recipientSessionId: string; stage: "arrival" | "release"; clientMessageIds: string[]; sender: unknown;
            prompt: string | null; provenOlder: boolean },
    ): Promise<{ allow: true } | { allow: false; reason: SessionMessageRefusal }> => {
        const [answer] = await releaseQueued(activityCtx, String(input?.recipientSessionId || ""), input?.stage === "release" ? "release" : "arrival",
            [releaseItemOf(input)]);
        return answer;
    });
    runtime.registerActivity("releaseSessionMessages", async (
        activityCtx: any,
        input: { recipientSessionId: string; items: Array<{ clientMessageIds: string[]; sender: unknown; prompt: string | null; provenOlder: boolean; olderCarry?: boolean }> },
    ): Promise<{ decisions: Array<{ allow: true } | { allow: false; reason: SessionMessageRefusal }> }> => {
        const items = Array.isArray(input?.items) ? input.items.map(releaseItemOf) : [];
        return { decisions: await releaseQueued(activityCtx, String(input?.recipientSessionId || ""), "release", items) };
    });

    // -- computeCronAtNextFire --------------------------------
    runtime.registerActivity("computeCronAtNextFire", async (
        activityCtx: any,
        input: { schedule: CronAtSchedule; afterUtcMs: number; lastOccurrenceKey?: string },
    ): Promise<ReturnType<typeof computeCronAtNextFire>> => {
        activityCtx.traceInfo(`[computeCronAtNextFire] tz=${input.schedule?.tz} after=${input.afterUtcMs}`);
        return computeCronAtNextFire(input.schedule, input.afterUtcMs, input.lastOccurrenceKey);
    });

    // ── Session regeneration activities (1.0.67) ──────────────
    const regenDeps = (activityCtx: any) => {
        if (!catalog) throw new Error("session regeneration requires the CMS catalog");
        return {
            catalog,
            artifactStore: artifactStore ?? null,
            resolveModelOptions: (ref?: string) => sessionManager.resolveModelSessionOptions(ref),
            resolveSdkVersion: (sessionId: string) => typeof (sessionManager as any).resolveSdkVersionForActivity === "function"
                ? (sessionManager as any).resolveSdkVersionForActivity(sessionId)
                : resolveCopilotSdkVersion(),
            fallbackDistillerModel: process.env.PILOTSWARM_DISTILLER_FALLBACK_MODEL || undefined,
            trace: (message: string) => activityCtx.traceInfo(`[regen] ${message}`),
        };
    };

    runtime.registerActivity("runRegenArchive", async (
        activityCtx: any,
        input: { sessionId: string; epoch: number; attemptId: string },
    ) => {
        activityCtx.traceInfo(`[runRegenArchive] session=${input.sessionId} epoch=${input.epoch} attempt=${input.attemptId}`);
        return runRegenArchive(regenDeps(activityCtx), input);
    });

    runtime.registerActivity("runRegenDistill", async (
        activityCtx: any,
        input: { sessionId: string; epoch: number; attemptId: string; handoff?: string; instructions?: string; sessionModel?: string; distillerModel?: string; archiveArtifactId?: string; requestedMode?: RegenRequestedMode },
    ) => {
        activityCtx.traceInfo(`[runRegenDistill] session=${input.sessionId} epoch=${input.epoch} attempt=${input.attemptId}`);
        return runRegenDistill(regenDeps(activityCtx), input);
    });

    runtime.registerActivity("commitEpochBoundary", async (
        activityCtx: any,
        input: { sessionId: string; commit: Record<string, unknown> },
    ): Promise<number> => {
        if (!catalog) throw new Error("session regeneration requires the CMS catalog");
        activityCtx.traceInfo(`[commitEpochBoundary] session=${input.sessionId} toEpoch=${(input.commit as any)?.toEpoch}`);
        return catalog.recordEpochCommitted(input.sessionId, input.commit);
    });

    runtime.registerActivity("recordRegenerated", async (
        activityCtx: any,
        input: { sessionId: string; payload: Record<string, unknown> },
    ): Promise<number> => {
        if (!catalog) throw new Error("session regeneration requires the CMS catalog");
        activityCtx.traceInfo(`[recordRegenerated] session=${input.sessionId} epoch=${(input.payload as any)?.epoch}`);
        return catalog.recordRegenerated(input.sessionId, input.payload);
    });

    // ── Service-session distiller activities (1.0.68) ──────────
    // The distiller is a REAL session (service_kind="regen-distiller") under
    // the served tree's ROOT: lifecycle events, metrics, and normal sweeper
    // cleanup apply because nothing is special-cased. Its id is deterministic
    // per attempt so activity retries reuse the same session (distillerSessionIdFor),
    // and the pager binds to it.

    const enqueueDistillerCmd = async (distillerSessionId: string, cmd: "done" | "cancel", idPrefix: string) => {
        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const distillerOrchId = `session-${distillerSessionId}`;
            await assertTargetOrchestrationSupported(
                (sdkClient as any).duroxideClient,
                distillerOrchId,
                distillerSessionId,
                `distiller:${cmd}`,
            );
            await (sdkClient as any).duroxideClient.enqueueEvent(
                distillerOrchId,
                "messages",
                JSON.stringify({ type: "cmd", cmd, id: `${idPrefix}-${randomUUID()}` }),
            );
        } finally {
            await sdkClient.stop().catch(() => {});
        }
    };

    runtime.registerActivity("runRegenSpawnDistiller", async (
        activityCtx: any,
        input: { sessionId: string; epoch: number; attemptId: string; archiveArtifactId?: string; archiveChunkIds?: string[]; handoff?: string; instructions?: string; distillerModel?: string; distillerReasoningEffort?: string; distillerContextTier?: string; requestedMode?: RegenRequestedMode },
    ) => {
        if (!catalog) throw new Error("distiller spawn requires the CMS catalog");
        // Only the current handler's explicit llm mark spawns a distiller. An unmarked request (an older handler or
        // execution) reads nothing and creates nothing; the caller falls back to the deterministic package.
        if (!regenRequestAllowsModel(input)) {
            activityCtx.traceInfo(`[runRegenSpawnDistiller] session=${input.sessionId} unmarked request — deterministic`);
            return { fallback: "unmarked" };
        }
        // Every identity takes the same distiller path. The identity is still read: an unknown or unreadable one throws.
        await sessionIdentityMode(catalog, input.sessionId);
        if (!artifactStore) throw new Error("distiller spawn requires an artifact store");
        if (!storeUrl) throw new Error("distiller spawn requires a storeUrl");
        // The transcript disclosure policy (regenTranscriptDisclosure; deterministic-only stops both paths). Read in the
        // ACTIVITY (recorded in history) — never in the orchestration.
        if (!regenTranscriptDisclosure().spawned) {
            return { fallback: "deterministic-only" };
        }
        const deps = regenDeps(activityCtx);
        // Model policy (§9): per-call override → CLUSTER DEFAULT → configured fallback. The served session's model is
        // deliberately not in the chain. Admitted before anything is seeded or reused: a provider the served session's
        // owner may use (admitDistillerModel), the same for every identity; a refused candidate is skipped, never swapped.
        const admission = await admitDistillerModel(catalog, input.sessionId,
            [input.distillerModel, undefined, deps.fallbackDistillerModel], deps.resolveModelOptions, deps.trace);
        if (!admission.admitted) {
            activityCtx.traceInfo(`[runRegenSpawnDistiller] no distiller model ${admission.reason === "no-model" ? "resolvable" : "admitted"} — caller falls back deterministically`);
            return { fallback: admission.reason };
        }
        const resolvedRef = admission.ref;
        const distillerSessionId = distillerSessionIdFor(input.sessionId, input.epoch, input.attemptId);
        // Build the seed once — reused by the fresh spawn and by the re-seed
        // path below so a create-then-crash-before-send retry still delivers it.
        const buildSeed = async (): Promise<string> => {
            const closure = await assembleRegenClosure({ catalog, artifactStore: artifactStore! }, input.sessionId);
            const seed = buildMapReduceSeedPrompt({
                servedSessionId: input.sessionId,
                epoch: input.epoch,
                attemptId: input.attemptId,
                archiveArtifactId: input.archiveArtifactId || archiveName(input.epoch, input.attemptId),
                ...(input.archiveChunkIds?.length ? { archiveChunkIds: input.archiveChunkIds } : {}),
                closure,
                ...(input.handoff ? { handoff: input.handoff } : {}),
                ...(input.instructions ? { instructions: input.instructions } : {}),
            });
            // Dump the EXACT distiller input (§9 dumps) on the served session.
            await artifactStore!.uploadArtifact(
                input.sessionId, distillInputName(input.epoch, input.attemptId), Buffer.from(seed, "utf8"), "text/markdown",
            );
            return seed;
        };
        const existing = await catalog.getSession(distillerSessionId).catch(() => null);
        if (existing) {
            // Only reuse a row that is ACTUALLY our distiller for THIS session —
            // re-verify the service columns before trusting its output as this
            // regen's package. The id is per-attempt and unguessable, so a
            // mismatch is not a real attack, but defense-in-depth: never collect
            // a foreign/mislabelled session as the distiller (adversarial-review
            // finding). A mismatch throws → the pipeline falls back deterministically.
            if (existing.serviceKind !== REGEN_DISTILLER_SERVICE_KIND || existing.serviceOf !== input.sessionId) {
                throw new Error(
                    `distiller id collision: ${distillerSessionId} exists but is not this session's distiller `
                    + `(serviceKind=${existing.serviceKind ?? "null"}, serviceOf=${existing.serviceOf ?? "null"})`,
                );
            }
            // Re-seed if the seed never landed (activity retried after
            // createSession but before send): otherwise the distiller sits with
            // no orchestration/work and the regen burns the whole 5-min deadline
            // before falling back (adversarial-review finding). Idempotent —
            // _startTurn ensures the orchestration then enqueues the prompt.
            const seeded = (await catalog.getSessionEventsBefore(distillerSessionId, Number.MAX_SAFE_INTEGER, 1, ["user.message"]).catch(() => [])).length > 0;
            if (!seeded) {
                activityCtx.traceInfo(`[runRegenSpawnDistiller] ${distillerSessionId} exists but was never seeded — re-seeding`);
                const seed = await buildSeed();
                const reseedClient = new PilotSwarmClient(internalClientConfig());
                try {
                    await startInternalClient(reseedClient);
                    await catalog.markSessionService(distillerSessionId, REGEN_DISTILLER_SERVICE_KIND, input.sessionId);
                    // Stamped like the normal seed path below: a distiller
                    // seed is machinery, and an unstamped user-role prompt is
                    // rendered as the reader's own words.
                    await (reseedClient as any)._startTurn(distillerSessionId, seed, {
                        bootstrap: true,
                        sender: { kind: "system", display: "regen distiller seed" },
                    });
                } finally {
                    await reseedClient.stop().catch(() => {});
                }
            } else {
                activityCtx.traceInfo(`[runRegenSpawnDistiller] reusing ${distillerSessionId} (attempt retry)`);
            }
            return { distillerSessionId, distillerModel: existing.model ?? "(existing)", reused: true };
        }
        // Root ancestor: service sessions collect under the tree root so a
        // sub-agent's distiller is still visible at the top (§9.1).
        let rootId = input.sessionId;
        for (let hop = 0; hop < 16; hop++) {
            const row = await catalog.getSession(rootId).catch(() => null);
            if (!row?.parentSessionId) break;
            rootId = row.parentSessionId;
        }
        const seed = await buildSeed();
        const owner = await resolveEffectiveSpawnOwner((id) => catalog.getSession(id), rootId).catch(() => null);
        const sdkClient = new PilotSwarmClient(internalClientConfig());
        try {
            await startInternalClient(sdkClient);
            const session = await sdkClient.createSession({
                sessionId: distillerSessionId,
                parentSessionId: rootId,
                identityAccess: { sessionId: input.sessionId },
                nestingLevel: 1,
                agentId: REGEN_DISTILLER_SERVICE_KIND,
                ...(resolvedRef ? { model: resolvedRef } : {}),
                // Operator-chosen distiller knobs. The context tier is the one
                // that decides whether a large archive can be read in a single
                // pass or has to be sampled, so it is worth exposing.
                ...(normalizeDistillerEffort(input.distillerReasoningEffort)
                    ? { reasoningEffort: normalizeDistillerEffort(input.distillerReasoningEffort)! }
                    : {}),
                ...(normalizeDistillerTier(input.distillerContextTier)
                    ? { contextTier: normalizeDistillerTier(input.distillerContextTier)! }
                    : {}),
                systemMessage: DISTILLER_SYSTEM_MESSAGE,
                toolNames: ["read_transcript_page"],
                ...(owner ? { owner } : {}),
            });
            await catalog.markSessionService(distillerSessionId, REGEN_DISTILLER_SERVICE_KIND, input.sessionId);
            await cmsRetryBestEffort(
                `runRegenSpawnDistiller.updateSession meta session=${distillerSessionId}`,
                () => catalog.updateSession(distillerSessionId, {
                    title: `Regen Distiller — ${input.sessionId.slice(0, 8)} e${input.epoch}→e${input.epoch + 1}`,
                    agentId: REGEN_DISTILLER_SERVICE_KIND,
                }),
                (msg) => activityCtx.traceInfo(msg),
            );
            await session.send(seed, {
                bootstrap: true,
                sender: { kind: "system", display: "regen distiller seed" },
            });
        } finally {
            await sdkClient.stop().catch(() => {});
        }
        activityCtx.traceInfo(`[runRegenSpawnDistiller] spawned ${distillerSessionId} under root ${rootId} model=${resolvedRef ?? "(default)"}`);
        return { distillerSessionId, distillerModel: resolvedRef ?? "(default)" };
    });

    runtime.registerActivity("runRegenCheckDistiller", async (
        _activityCtx: any,
        input: { distillerSessionId: string },
    ) => {
        if (!catalog) throw new Error("distiller check requires the CMS catalog");
        const row = await catalog.getSession(input.distillerSessionId).catch(() => null);
        if (!row) return { status: "failed", reason: "missing" };
        const rows = await catalog.getSessionEventsBefore(
            input.distillerSessionId, Number.MAX_SAFE_INTEGER, 1, ["assistant.message"],
        );
        if (rows.length > 0) return { status: "completed" };
        if (row.state === "failed" || row.state === "cancelled" || row.state === "completed") {
            return { status: "failed", reason: row.state };
        }
        return { status: "running" };
    });

    runtime.registerActivity("runRegenCollectDistiller", async (
        activityCtx: any,
        input: { sessionId: string; epoch: number; attemptId: string; distillerSessionId: string; archiveArtifactId?: string; archiveChunkIds?: string[]; handoff?: string; instructions?: string; distillerModel?: string; distillerReasoningEffort?: string; distillerContextTier?: string },
    ) => {
        if (!catalog) throw new Error("distiller collect requires the CMS catalog");
        if (!artifactStore) throw new Error("distiller collect requires an artifact store");
        const { sessionId, epoch, attemptId, distillerSessionId } = input;
        const filename = packageName(epoch, attemptId);
        const bootstrapMeta = {
            epoch,
            ...(input.archiveArtifactId ? { archiveArtifactId: input.archiveArtifactId } : {}),
            packageArtifactId: filename,
        };
        // Attempt idempotency: a retry after the package landed re-renders from it.
        if (await artifactExists(artifactStore, sessionId, filename)) {
            const stored = await artifactStore.downloadArtifact(sessionId, filename);
            const pkg = parseDistillerResponse(stored.body.toString("utf8"));
            return {
                packageArtifactId: filename,
                bootstrap: renderBootstrap(pkg, bootstrapMeta),
                distillerModel: "(reused)",
                distillMode: "llm",
                packageBytes: stored.body.length,
            };
        }
        // Scan the last few assistant messages (newest first), not just the
        // latest: a distiller that emits the JSON and THEN narrates ("done!")
        // would otherwise be misread as junk (adversarial-review finding). The
        // latest message is still dumped as the raw output of record.
        const rows = await catalog.getSessionEventsBefore(
            distillerSessionId, Number.MAX_SAFE_INTEGER, 5, ["assistant.message"],
        );
        const candidates = rows
            .slice()
            .sort((a, b) => Number((b as any).seq) - Number((a as any).seq))
            .map((r) => String((r.data as any)?.content ?? ""))
            .filter((t) => t.trim());
        const responseText = candidates[0] ?? "";
        // Dump the RAW pre-parse output (§9 dumps) — junk that triggers the
        // fallback stays inspectable.
        await artifactStore.uploadArtifact(
            sessionId,
            distillOutputName(epoch, attemptId),
            Buffer.from(responseText, "utf8"),
            "text/plain",
        );
        let pkg;
        let distillMode = "llm";
        let modelLabel = input.distillerModel ?? "(default)";
        try {
            if (candidates.length === 0) throw new Error("distiller produced no response");
            // Take the newest message that parses as a valid ResumePackage.
            let parsed;
            for (const text of candidates) {
                try { parsed = parseDistillerResponse(text); break; } catch { /* try older */ }
            }
            if (!parsed) throw new Error("no assistant message parsed as a ResumePackage");
            pkg = parsed;
        } catch (err: any) {
            activityCtx.traceInfo(`[runRegenCollectDistiller] parse failed (${err?.message || err}) — deterministic fallback`);
            const closure = await assembleRegenClosure({ catalog, artifactStore }, sessionId);
            pkg = deterministicPackage(closure, { ...(input.instructions ? { instructions: input.instructions } : {}) });
            distillMode = "deterministic";
            modelLabel = `(fallback:${modelLabel}:invalid)`;
        }
        const body = Buffer.from(JSON.stringify(pkg, null, 2), "utf8");
        await artifactStore.uploadArtifact(sessionId, filename, body, "application/json");
        // The distiller delivered — complete it so the sweeper's normal
        // stale-terminal scan reclaims it. Best-effort: an already-terminal or
        // unreachable distiller must never fail the collect.
        try {
            await enqueueDistillerCmd(distillerSessionId, "done", "distiller-complete");
        } catch (err: any) {
            activityCtx.traceInfo(`[runRegenCollectDistiller] complete enqueue failed (${err?.message || err})`);
        }
        return {
            packageArtifactId: filename,
            bootstrap: renderBootstrap(pkg, bootstrapMeta),
            distillerModel: modelLabel,
            distillMode,
            packageBytes: body.length,
        };
    });

    runtime.registerActivity("runRegenCancelDistiller", async (
        activityCtx: any,
        input: { distillerSessionId: string },
    ) => {
        try {
            await enqueueDistillerCmd(input.distillerSessionId, "cancel", "distiller-cancel");
            return { ok: true };
        } catch (err: any) {
            activityCtx.traceInfo(`[runRegenCancelDistiller] cancel enqueue failed (${err?.message || err})`);
            return { ok: false };
        }
    });
}
