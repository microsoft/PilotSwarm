/**
 * PilotSwarmManagementClient — runtime/session fleet management.
 *
 * Provides public APIs for listing sessions, renaming, cancelling,
 * deleting, model listing, session dumps, and status watching.
 *
 * This is the management surface for the portal and admin tools.
 * It replaces direct usage of private client internals, raw duroxide
 * client handles, and raw CMS catalog handles.
 *
 * @module
 */

import { startToolsSandboxProviders } from "./extension-storage-pg.js";
import { readCreateSelector } from "./identity-selector.js";
import { discoveryContext, identityBindError, identityRegistry, IDENTITY_BIND_CHECK_UNAVAILABLE, IDENTITY_OWNER_MISMATCH, type IdentityBindContext, type IdentityBindPrincipal, type ListBindableIdentitiesResult } from "./identity-registry.js";
import { assertSignalTarget, resolveSessionIdentityId, rowCompatIdentityMode, sessionSharingFor, type SessionSharing } from "./identity-sessions.js";
import { isWorkflowTestBench } from "./workflow/test-bench.js";
import { assertGuardedSessionEventAllowed, enqueueGuardedSessionEvent } from "./workflow/system-workflow-policy.js";
import {
    DURABLE_SESSION_LATEST_VERSION,
    DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH,
    DURABLE_SESSION_ORCHESTRATION_NAME,
    ORCHESTRATION_VERSION_RETIRED_CODE,
    extractSessionOrchestrationVersion,
    isRetiredSessionOrchestrationVersion,
    retiredSessionOrchestrationError,
} from "./orchestration-version.js";
import {
    SIGNAL_BUFFER_LIMIT,
    SIGNAL_STATE_KV_KEY,
    buildSignalEnvelope,
    createSignalError,
    isSignalSupportedOrchestrationVersion,
    type RaiseSignalOptions,
    type RaiseSignalReceipt,
    type SessionSignalStateView,
} from "./session-signals.js";
import {
    RESPONSE_LATEST_KEY,
    commandResponseKey,
    stopTurnQueueName,
    sanitizePromptAttachmentRefs,
    isSystemSessionSharingRefusal,
    systemSessionProtectedError,
    systemSessionSharingError,
    SYSTEM_AGENT_LOADED,
} from "./types.js";
import type {
    PilotSwarmSessionStatus,
    SessionResponsePayload,
    SessionCommandResponse,
    SessionStatusSignal,
    SessionContextUsage,
    SessionOwnerInfo,
    SessionSummaryState,
    StopTurnResult,
    StopTurnOptions,
    SteerTurnOptions,
    SteerTurnResult,
    TurnControlAddResult,
    TurnControlCaller,
    ControlOutcomeEventData,
    PromptAttachmentRef,
    SessionWorkspace,
    SessionWorkspaceView,
    SessionWorkspaceSandboxProjection,
    WorkspaceFolderToShow,
    WorkflowReadOptions,
} from "./types.js";
import { validateManagedWorkspaceExtraNames, validateWorkspaceText } from "./workspace-check.js";
import type { WorkspaceProvider } from "./types.js";
import {
    ToolsSandboxError,
    assertSandboxedSessionHost,
    isToolsSandboxError,
    isToolsSandboxProviderError,
    validateToolsSandboxProfile,
    type AdminContribution,
    type ToolsSandboxHostExtensions,
    type ToolsSandboxOwnFolder,
    type ToolsSandboxProvider,
    type ToolsSandboxSelection,
} from "./tools-sandbox.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { ToolsSandboxProviderRegistry, raceWithTimeoutAndSignal } from "./null-tools-sandbox.js";
import { askForEndOfProgram } from "./tools-sandbox-cleanup.js";
import { NULL_TOOLS_SANDBOX_PROVIDER_ID, TOOLS_SANDBOX_SESSION_OVER_MESSAGE, OLD_SANDBOX_FOLDERS_MESSAGE, SHARED_SANDBOX_FOLDERS_MESSAGE, buildToolsSandboxCatalogRef, foldersBusyMessage } from "./tools-sandbox.js";
import {
    createCmsCheckoutWriterLeaseStore,
    createCmsManagedToolCallJournalStore,
    createCmsToolsSandboxAuthorityStore,
} from "./tools-sandbox-journal.js";
import { computeToolsSandboxCatalogDigest } from "./tools-sandbox-routing.js";
import { workerPathToWindowsSandboxPath } from "./tools-sandbox-windows-path.js";
import { describeWorkspaceForSandbox, foldersOfPod, normalizeWorkspaceSandboxOwner, onlyOptionalFoldersDiffer, refuseManagedHomeSubFolder, sandboxFoldersRevision, startedWithoutFolders, workspaceFolderRefs } from "./tools-sandbox-workspace.js";
import type { PgSessionCatalog, ToolsSandboxRow } from "./cms.js";
import { AdminContributionRegistry } from "./tools-sandbox-admin.js";
import {
    CatalogToolsSandboxManagementStore,
    ToolsSandboxManagementService,
    type CreateToolsSandboxInput,
    type DeleteToolsSandboxInput,
    type RestartToolsSandboxInput,
    type StopToolsSandboxComputeInput,
    type DetachToolsSandboxSessionInput,
    type InvokeAdminOperationInput,
    type InvokeAdminOperationResult,
    type ListAdminContributionsResult,
    type RetireToolsSandboxInput,
    type SessionToolsSandboxView,
    type SetToolsSandboxDefaultInput,
    type SetToolsSandboxDefaultResult,
    type ToolsSandboxCallerPrincipal,
    type ToolsSandboxCreateReceipt,
    type ToolsSandboxDefaultsView,
    type ToolsSandboxDeleteResult,
    type ToolsSandboxComputeStopResult,
    type ToolsSandboxRestartResult,
    type ToolsSandboxDetailView,
    type ToolsSandboxDetachResult,
    type ToolsSandboxProfilesResult,
    type ToolsSandboxRetireResult,
    type ToolsSandboxSummaryView,
} from "./tools-sandbox-management.js";
import type {
    MintedSignalEndpoint,
    SignalEndpointRecord,
    WebhookBindingRecord,
    WebhookBindingTestResult,
    WebhookConnectorRecord,
    WebhookMetricsSummary,
    WebhookReceiptRecord,
    WebhookRetentionPolicy,
    WebhookSessionTemplateRecord,
    WebhookViewer,
} from "./webhook-types.js";
import type { WebhookStore } from "./webhook-store.js";
import { WebhookRuntime, type WebhookRoutingHost } from "./webhook-runtime.js";
import type { WebhookIngressConfig } from "./webhook-types.js";
import { createWebhookError, evaluateWebhookFilters, normalizeProviderEvent, computeCoalesceKey, renderWebhookPrompt, renderWebhookTitle } from "./webhook-validation.js";
import { CANVAS_SLOT_ERROR, isCanvasSlot } from "../api/src/canvas-slots.js";
import { askSandboxDefaultFolders } from "./session-folders.js";
import { hasSandboxFolders, namesNoDefaultFolder, readDefaultsRecord, sandboxDefaultsRecord, workspaceDefaultsTarget } from "./workspace.js";
import {
    DEFAULT_FILE_CALL_WAIT_MS,
    DEFAULT_WORKSPACE_FILE_MAX_BYTES,
    DEFAULT_WORKSPACE_FILE_TIMEOUT_MS,
    SANDBOX_LOOK_OP,
    WORKSPACE_FILE_ERROR_CODES,
    WORKSPACE_FILE_OPS,
    WORKSPACE_FILES_CHANGED_EVENT,
    WORKSPACE_FILES_CHANGING_EVENT,
    type WorkspaceFileChange,
    acquireFileCallSlot,
    checkWorkspaceFilePath,
    folderAccessOf,
    isReadOnlyPath,
    readOnlyMessage,
    showWritableSubfolder,
    resolveWorkspaceFileFolder,
    runWorkspaceFileCall,
    workspaceFileError,
    workspaceFileFolders,
    type FolderAccess,
    type WorkspaceFileCall,
    type WorkspaceFileFolder,
    type WorkspaceFilesConfig,
} from "./workspace-files.js";
import {
    CANVAS_WS_ERROR_CODES,
    canvasCommandArgv,
    canvasDirListable,
    canvasDirWritable,
    canvasFolderName,
    canvasPathAllowed,
    canvasTreeReadable,
    canvasTreeWritable,
    canvasWsError,
    checkCanvasCommandParams,
    normalizeCanvasWorkspaceManifest,
    runCanvasCommandLocally,
    SANDBOX_REPOSITORY,
    sandboxFolderRefusal,
    splitCanvasPath,
    type CanvasCommandsConfig,
    type CanvasWorkspaceDeclaration,
} from "./canvas-workspace.js";
import { extractCanvasAppManifest } from "./canvas-app-manifest.js";
import { workspaceGit } from "./workspace-git.js";
import { SANDBOX_ASLEEP_MESSAGE, SANDBOX_SESSION_OVER_MESSAGE, SANDBOX_STARTING_MESSAGE, SandboxFolderReader, ownFolderId } from "./tools-sandbox-files.js";
import { canvasArtifactFilename, latestCanvasEventData } from "./canvas-support.js";
import type {
    SessionCatalog, SessionRow, TopEventEmitterRow, AgentPackageSelector, AgentPrincipal,
    AgentPackageScope, AgentPackageSummary, AgentPackageDetail, AgentPackageEditorInfo, AgentWorkerStateRow, WorkerRow,
} from "./cms.js";
import { SYSTEM_USER_PRINCIPAL, canonicalToolsSandboxOwnerId, savedFolders } from "./cms.js";
import type { SessionIdentity, IdentityAccess } from "./identity-sessions.js";
import {
    checkSessionInteraction,
    catalogHasIdentityLookup,
    dropIdentitySessionFacts,
    IDENTITY_LOOKUP_UNAVAILABLE,
    IDENTITY_SESSION_DENIED,
    IdentitySessionError,
    lookupSessionIdentities,
} from "./identity-sessions.js";
import { recordSessionEndRequested } from "./session-end-mark.js";
import { readCanvasKv, writeCanvasKv, CanvasKvError } from "./canvas-kv.js";
import type { CanvasKvStore, CanvasKvPrincipal, CanvasKvReadResult, CanvasKvWriteOp, CanvasKvWriteResult, CanvasKvMe } from "./canvas-kv.js";
import type {
    ProviderStore, ProviderRow, ProviderStatusRow, PausedSessionRow, DefaultTuple, UsageFilters,
    ProviderClass, UsageGridRow, ProviderDefaults, ProviderCredential, SystemAgentModelOverride,
} from "./provider-store.js";
import { ProviderError } from "./provider-store.js";
import type { BudgetPeriod } from "./provider-budgets.js";
import { PROVIDER_REMOVED_MODEL_SOURCE } from "./provider-budgets.js";
import { wakeProviderPausedSessions } from "./provider-wake.js";
import { LOCAL_DEFAULT_USER_PRINCIPAL } from "./session-owner-utils.js";
import { FeatureFlagError, isAlwaysOn, resolveFeatureDefinition } from "./feature-flags.js";
import {
    TURN_CONTROL_EVENT_TYPES,
    TURN_CONTROL_OUTCOME_POLL_MS,
    TURN_CONTROL_STOP_TIMEOUT_MS,
    STEERING_FEATURE_KEY,
    acceptsTurnControl,
    TurnControlUnavailableError,
} from "./turn-control-contract.js";
import type { FeatureStore, FeatureViewer, FeatureMutation, FeatureView, FeatureMutationResult } from "./feature-store.js";
import { MotdError, type MotdCreateInput, type MotdViewer } from "./motd-store.js";
import { MOTD_OPERATION_SPECS, runMotdStoreOperation, type MotdArgs, type MotdOperationSpec } from "./motd-tools.js";
import type { MessageSender } from "./message-sender.js";
import { normalizeMessageSender } from "./message-sender.js";
import type {
    SessionMetricSummary,
    TokensByModelRow,
    SessionTreeStats,
    FleetStats,
    UserStats,
    SkillUsageRow,
    SessionTreeSkillUsage,
    FleetSkillUsage,
    RetrievalUsageRow,
    SessionTreeRetrievalUsage,
    FleetRetrievalUsage,
    GraphNodeUsageKind,
    GraphNodeUsageRow,
    FleetGraphNodeUsage,
    GraphEdgeSearchUsageRow,
    UserProfile,
    UserPrincipal,
    UserRoleInfo,
    UserRoleValue,
    SessionGroupRow,
    PlacementViewer,
    SessionPlacementResult,
    ChildOutcomeRow,
    SessionVisibility,
    SessionShareInfo,
    SessionAccessSnapshot,
    AuthzAuditEntry,
    KnownUserInfo,
    SessionShareAuditActor,
} from "./cms.js";
import type {
    FactStore, EnhancedFactStore, FactsStatsRow, FactsTombstoneStats, FactRecord, StoreFactInput,
    StoredFactResult, ReadFactsQuery, DeleteFactInput, DeletedFactResult, DeletedFactsResult,
    SearchOpts, SimilarOpts, SearchResult, FactsCapabilities, AccessContext, ForcePurgeFactsInput,
} from "./facts-store.js";
import { isEnhancedFactStore, EnhancedFactsUnsupportedError } from "./facts-store.js";
import type {
    GraphStore, GraphNodeInput, GraphEdgeInput, GraphNodeQuery, GraphEdgeQuery, GraphNodeHit,
    GraphEdgeHit, GraphNodeRef, GraphEdgeRef, SubGraph, GraphNamespaceInfo, GraphNamespaceListQuery,
    GraphNamespaceInput, GraphNamespaceQuery,
} from "./graph-store.js";
import { resolveStorageConfig, type StorageConfig } from "./storage-config.js";
import { getDuroxideStorageProvider, getRuntimeStorageProvider } from "./storage-providers.js";
import { SessionDumper } from "./session-dumper.js";
import { computeSessionFootprint, FootprintCache, type SessionFootprint } from "./footprint.js";
import { catalogModelNames, loadModelProviders, loadModelProviderTypes, providerTypeUsesWorkloadIdentity, type ModelProviderRegistry, type ModelDescriptor, type ReasoningEffort, type ContextTier } from "./model-providers.js";
import { bootstrapProviders, resolveClusterDecisionCapability, resolveProviderCredential,
    resolveQualifiedDecisionProviderCredential, resolveRuntimeDecisionProviderBinding, resolveRuntimeModelSelection, runtimeDecisionModels,
    runnableModelsByType, type ClusterDecisionCapability, type RuntimeDecisionProviderBinding } from "./provider-catalog.js";
import {
    resolvePendingQuestion, deriveStatusFromCmsAndRuntime, shouldRecordWorkflowControllerFailed, shouldSyncCompletedStatus, shouldSyncFailedStatus,
    resolveStaleRunningRowRecovery,
    isEndedOrchestration,
} from "./session-status.js";
import { assertUnambiguousProvider, isWebOptions, type PilotSwarmWebOptions } from "./web/api-connection.js";
import { WebPilotSwarmManagementClient } from "./web/web-management-client.js";
import { systemAgentUUID, type AgentConfig } from "./agent-loader.js";
import {
    loadSystemAgentConfigs,
    resolveSystemAgentSessionPlans,
    startSystemAgents,
    type SystemAgentStartResult,
    type SystemAgentSessionPlan,
} from "./system-agents.js";
import type { ArtifactStore } from "./session-store.js";
import { ManagedSession } from "./managed-session.js";
import { createFactTools } from "./facts-tools.js";
import { workflowAgentToolOffer } from "./workflow/agent-tools.js";
import { COPILOT_NATIVE_TOOL_NAMES } from "./reserved-tool-names.js";
import { NATIVE_EXCLUDED_TOOLS } from "./native-subagents.js";
import { readWorkflowModel, retainedWorkflowReadModel, workflowApprovalAnswers, workflowApprovalState, workflowExclusiveRead } from "./workflow/tools.js";
import { WORKFLOW_RERUN_READ_STATUS, workflowReadStatus } from "./workflow/read-pages.js";
import { PilotSwarmClient, type PilotSwarmSession } from "./client.js";
import { loadSkillsSync } from "./skills.js";
import {
    sendWorkflowInputForPerson, updateWorkflowForPerson, workflowCapabilities, workflowCommandsForPerson, workflowCommandStatus,
    type SendWorkflowInputRequest, type WorkflowInputSendReceipt,
} from "./workflow/human-commands.js";
import {
    attachSessionPackageWorkflow, copySessionPackageWorkflow, deleteSessionWorkflowDefinition, findPackageWorkflow, listSessionWorkflowDefinitions,
    packageWorkflowFacts, readPackageWorkflowCard, readSessionWorkflowDefinition, refuseSessionDefinitionFromInsideWorkflow, requirePackageRef,
    requireSessionDefinitionsWritable, saveSessionWorkflowDefinition, startSessionWorkflowDefinition, withPackageUpdates,
    type ResolvedStartWorkspace,
} from "./workflow/session-definitions.js";
import type { SessionAttachReceipt } from "./workflow/session-definition-store.js";
import { WORKFLOW_SKILLS_DIR, WORKFLOW_TEST_MODE_SKILLS_DIR } from "./workflow/guidance.js";
import { validateWorkflowYaml, type WorkflowValidationResult } from "./workflow/validation.js";
import { createPackageWorkflowSource, type PackageViewer, type PackageWorkflowSource } from "./workflow/session-packages.js";
import { coordinatingInstructions, workflowEffectFactsWords, workflowModelHintWords } from "./workflow/package-card.js";
import { resolveWorkflowTestMode } from "./workflow/test-mode-switch.js";
import { createWorkflowSandboxScripts } from "./workflow/sandbox-scripts.js";
import { createRegistryWorkflowAgentResolver } from "./workflow/agent-resolver.js";
import { assertWorkflowHumanInputAllowed, workflowInputCapabilities, type WorkflowInputCapabilities } from "./workflow/input-policy.js";
import { WorkflowStoreError, type WorkflowActor } from "./workflow/store.js";
import { isJsonObject, type JsonValue } from "./workflow/json.js";
import { workflowAdapterFailure } from "./workflow/failure.js";
import { applyOperatorCommandToWorkflow, type WorkflowHost } from "./workflow/service.js";
import {
    AgentPackageValidationError,
    deleteAgentPackageEverywhere,
    fetchAgentPackageTarGz,
    publishAgentPackageDir,
    publishPackedAgentPackage,
    readAgentPackageVersionEntries,
    resolveAgentPackageVersion,
} from "./agent-package-service.js";
import {
    CONTROL_CANVAS_COMMAND_DEFAULT_TIMEOUT_SECONDS,
    CONTROL_GIT_READ_TIMEOUT_SECONDS,
    CONTROL_GIT_WRITE_TIMEOUT_SECONDS,
    createToolsSandboxControlChannel,
    sanitizeControlAuthor,
    type ToolsSandboxControlChannel,
} from "./tools-sandbox-control.js";
import {
    isValidToolsSandboxIdentifier,
    type ToolsSandboxCatalog,
    type WorkspaceSandboxFolderSpec,
    type ToolsSandboxWorkspace,
} from "./tools-sandbox.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// duroxide is CommonJS — use createRequire for ESM compatibility
import { createRequire } from "node:module";
import type { IdentityTokenStore } from "./identity-token-store.js";
import { catalogSessionFeatures, sessionIdentityFeatures } from "./identity-features.js";
const require = createRequire(import.meta.url);
const { SqliteProvider, Client } = require("duroxide");

/**
 * The bound identity of a session row as non-secret display fields: id, label, immutability and the sharing decision of
 * its current policy (sessionSharingFor). All absent when the identity cannot be resolved: a client reads that as unknown.
 */
function boundIdentityFields(row: { identityId?: string | null; identityMode?: string | null; identityBinding?: string | null }): { identityId?: string; identityLabel?: string; identityImmutable?: true; sharing?: SessionSharing } {
    if (row.identityMode == null && row.identityId == null) return {};
    const id = resolveSessionIdentityId(row.identityId ?? null, null, row.identityBinding ?? null);
    const identity = id ? identityRegistry().get(id) : null;
    const sharing = identity ? sessionSharingFor(row.identityId ?? null, null, row.identityBinding ?? null) : null;
    return identity ? { identityId: identity.id, identityLabel: identity.label, identityImmutable: true, ...(sharing ? { sharing } : {}) } : {};
}

/** START-ID: the identity stored on a session's row, or null when it cannot be read. */
async function storedIdentityOf(catalog: unknown, sessionId: string): Promise<string | null> {
    try {
        const read = (catalog as any)?.getSessionIdentity;
        const bound = typeof read === "function" ? (await read.call(catalog, sessionId))?.identity : null;
        return typeof bound === "string" && bound !== "" ? bound : null;
    } catch {
        return null;
    }
}

/** START-ID: the bound row's identity is exactly `requested` (and returned); otherwise the fixed 503 IDENTITY_BIND_CHECK_UNAVAILABLE. */
async function assertBoundIdentity(catalog: unknown, sessionId: string, requested: string): Promise<string> {
    const bound = await storedIdentityOf(catalog, sessionId);
    if (bound !== requested) throw identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
    return bound;
}

export interface CreateSessionForWorkflowOptions {
    model?: string;
    reasoningEffort?: ReasoningEffort | string;
    contextTier?: ContextTier | string;
    /** Session row owner, passed to createSession only when given (unchanged behavior). */
    owner?: SessionOwnerInfo | null;
    /** Package viewer and attach actor. Defaults to owner when it has provider and subject, else null. */
    principal?: { provider: string; subject: string; displayName?: string | null } | null;
    groupId?: string | null;
    visibility?: SessionVisibility | string | null;
    /** When proxied for an agent session, refuses if that session is inside a Workflow (403 WORKFLOW_DEFINITION_TOOLS_REFUSED) (proposed; owner to confirm). */
    originatingSessionId?: string | null;
    /** Optional ToolsSandbox placement selection. */
    toolsSandbox?: ToolsSandboxSelection;
    /** START-ID: the logical identity of the new root, taken literally; an owner-bound one binds the owner, as for any root. */
    identity?: string;
    /** @deprecated Use identity. */
    identityId?: string;
    /** Where the create came in, for the identity's bind rule (trusted in-process callers). */
    identityBindContext?: IdentityBindContext;
    /** Direct mode only: reuse caller's started PilotSwarmClient instead of opening a temporary client. */
    client?: Pick<PilotSwarmClient, "createSession">;
    /** Direct mode only: invoked with the live PilotSwarmSession handle ONLY when options.client was supplied and attach succeeded. */
    onSession?: (session: PilotSwarmSession) => void;
}

export interface CreatedWorkflowCoordinatingSession {
    sessionId: string;
    model: string | null;
    reasoningEffort?: string;
    workflowRef: string;
    title: string;
    toolsSandbox?: SessionToolsSandboxView | null;
    /** START-ID: the identity stored on the new root, read back before the definition was attached (absent if unreadable). */
    identityId?: string;
}

const cachedBaseWorkflowSkills: { loaded: ReturnType<typeof loadSkillsSync> | null } = { loaded: null };
const cachedTestModeWorkflowSkills: { loaded: ReturnType<typeof loadSkillsSync> | null } = { loaded: null };

function loadCachedWorkflowSkills(testMode: boolean): ReturnType<typeof loadSkillsSync> {
    if (!cachedBaseWorkflowSkills.loaded) {
        cachedBaseWorkflowSkills.loaded = loadSkillsSync(WORKFLOW_SKILLS_DIR);
    }
    if (!testMode) return cachedBaseWorkflowSkills.loaded;
    if (!cachedTestModeWorkflowSkills.loaded) {
        cachedTestModeWorkflowSkills.loaded = loadSkillsSync(WORKFLOW_TEST_MODE_SKILLS_DIR);
    }
    return [...cachedBaseWorkflowSkills.loaded, ...cachedTestModeWorkflowSkills.loaded];
}

const STATUS_WAIT_SLICE_MS = 10_000;
// The longest title a person may give a session. A named agent's prefix
// ("Agent Smith: ") is extra: it never shortens what the person typed.
const MAX_SESSION_TITLE_LENGTH = 100;
const SESSION_COMMAND_SETTLE_TIMEOUT_MS = 65_000;
const SESSION_STATE_POLL_MS = 500;
const DEFAULT_SYSTEM_AGENT_DEHYDRATE_THRESHOLD = 30;
const DEFAULT_SESSION_PAGE_LIMIT = 50;
const MAX_SESSION_PAGE_LIMIT = 200;
const DEFAULT_TOP_EVENT_EMITTER_LIMIT = 20;
const MAX_TOP_EVENT_EMITTER_LIMIT = 100;

const RERUN_FROM_FIELDS = ["workflowId", "executionId", "mode", "result", "note"];

/**
 * Phase 3 I7: a person's Start's rerunFrom, only its own fields, or null when absent. A re-run takes its source Workflow's
 * inputs and workspace and names no other Workflow to repeat, so those arguments (and any other rerunFrom field, such as a
 * child) are refused before anything is read (400 RERUN_ARGUMENT_REFUSED).
 */
function personRerunFrom(request: { rerunFrom?: unknown; inputs?: unknown; workspace?: unknown; runAgainOf?: unknown })
    : { workflowId: string; executionId?: string | null; mode?: "run_again" | "continue" | "supply" | null; result?: unknown; note?: unknown } | null {
    const value = request.rerunFrom;
    if (value === undefined || value === null) return null;
    const refused = (message: string) => new WorkflowStoreError("RERUN_ARGUMENT_REFUSED", message);
    if (!isJsonObject(value)) throw refused("rerunFrom must be { workflowId, executionId?, mode?, result?, note? }.");
    const extra = Object.keys(value).filter(key => !RERUN_FROM_FIELDS.includes(key));
    if (extra.length) throw refused(`rerunFrom takes ${RERUN_FROM_FIELDS.join(", ")}; leave out ${extra.join(", ")}.`);
    if (typeof value.workflowId !== "string" || !value.workflowId.trim()) throw refused("rerunFrom.workflowId must name an ended Workflow.");
    if (value.executionId !== undefined && value.executionId !== null && (typeof value.executionId !== "string" || !value.executionId.trim())) {
        throw refused("rerunFrom.executionId, when given, must be a node execution id.");
    }
    const inputs = request.inputs;
    if (inputs !== undefined && inputs !== null && !(isJsonObject(inputs) && Object.keys(inputs).length === 0)) {
        throw refused("A re-run takes the source Workflow's inputs: omit inputs with rerunFrom.");
    }
    if (Object.hasOwn(request, "workspace")) throw refused("A re-run keeps the source Workflow's workspace: omit workspace with rerunFrom.");
    if (request.runAgainOf !== undefined && request.runAgainOf !== null) throw refused("rerunFrom cannot be combined with runAgainOf.");
    return Object.fromEntries(RERUN_FROM_FIELDS.filter(key => value[key] !== undefined).map(key => [key, value[key]])) as {
        workflowId: string; executionId?: string | null; mode?: "run_again" | "continue" | "supply" | null; result?: unknown; note?: unknown };
}

/**
 * Phase 3 I7: who reads a re-run plan (`rerunPlan`), for its allowed and grantSource fields: `context.principal` (a user), or
 * the management client as a system caller; `context.originatingSessionId` marks an agent-proxied call (M3).
 */
function workflowReaderOf(context: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null;
    originatingSessionId?: string | null }): { actor: WorkflowActor; originatingSessionId: string | null } {
    const provider = String(context.principal?.provider ?? "").trim();
    const subject = String(context.principal?.subject ?? "").trim();
    const actor: WorkflowActor = provider && subject
        ? { kind: "user", provider, subject, ...(context.principal?.displayName ? { name: context.principal.displayName } : {}) } as WorkflowActor
        : { kind: "system", name: "management-client" };
    return { actor, originatingSessionId: context.originatingSessionId ?? null };
}

function clampInteger(value: number | undefined, defaultValue: number, min: number, max: number): number {
    if (value == null) return defaultValue;
    if (!Number.isFinite(value)) return defaultValue;
    return Math.max(min, Math.min(Math.trunc(value), max));
}

/** How long an answer of WorkspaceProvider.foldersToShow is used, how long the last one stays when the provider fails, and how long the tab waits for one. */
const FOLDERS_TO_SHOW_CACHE_MS = 5_000;
const FOLDERS_TO_SHOW_KEPT_MS = 60_000;
const FOLDERS_TO_SHOW_TIMEOUT_MS = 3_000;
const OWN_FOLDERS_CACHE_MS = 30_000;
const OWN_FOLDERS_KEPT_MS = 60_000;
const OWN_FOLDERS_TIMEOUT_MS = 3_000;

/** `unavailable`: what the tab says about the folder now. `checkout`: the path of the clone, when the session stands in a folder of it. */
type PlaceInSandbox = ToolsSandboxOwnFolder & { unavailable?: string; checkout?: string | null };

/** The place in the sandbox of a folder of the session whose files are there. */
function placeInSandbox(folders: readonly WorkspaceFileFolder[], id: unknown): PlaceInSandbox | undefined {
    const folder = folders.find((one) => one.id === id && one.inSandbox && !one.id.startsWith(ownFolderId("")));
    return folder?.base ? { name: folder.role === "working" ? "working" : folder.name, path: folder.base, ...(folder.unavailable ? { unavailable: folder.unavailable } : {}) } : undefined;
}

const missingFoldersOf = (specs: readonly WorkspaceSandboxFolderSpec[]): Pick<SessionWorkspaceSandboxProjection, "missing"> => (specs.length === 0 ? {} : {
    missing: [...new Map(specs.map((spec) => [spec.name, spec])).values()].map((spec) => ({ name: spec.name, root: spec.root, ...(spec.folder ? { folder: spec.folder } : {}), ...(spec.home ? { home: true as const } : {}) })),
});

function assertValidDate(value: Date, label: string): void {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        throw new Error(`${label} must be a valid Date`);
    }
}

/**
 * A default is one tuple, saved whole. With no provider there is nothing to
 * run, so the other three go with it — carrying a model for a provider that
 * was cleared would leave a half-default nobody can act on.
 */
function normalizeDefaultTuple(tuple: DefaultTuple | null | undefined): DefaultTuple {
    const provider = String(tuple?.provider ?? "").trim() || null;
    if (!provider) return { provider: null, model: null, reasoning: null, context: null };
    return {
        provider,
        model: String(tuple?.model ?? "").trim() || null,
        reasoning: String(tuple?.reasoning ?? "").trim() || null,
        context: String(tuple?.context ?? "").trim() || null,
    };
}

function isTerminalOrchestrationStatus(status?: string | null): boolean {
    return status === "Completed" || status === "Failed" || status === "Terminated";
}

function cloneContextUsage(contextUsage?: SessionContextUsage): SessionContextUsage | undefined {
    if (!contextUsage || typeof contextUsage !== "object") return undefined;
    return {
        ...contextUsage,
        ...(contextUsage.compaction && typeof contextUsage.compaction === "object"
            ? { compaction: { ...contextUsage.compaction } }
            : {}),
    };
}

function stripRunningCompaction(contextUsage?: SessionContextUsage): SessionContextUsage | undefined {
    const cloned = cloneContextUsage(contextUsage);
    if (!cloned?.compaction || cloned.compaction.state !== "running") return cloned;
    delete cloned.compaction;
    return cloned;
}

/** How long a restart of a system session waits for the end of the cancelled program. */
const SYSTEM_PROGRAM_END_TIMEOUT_MS = 2_000;

function isIgnorableCancelError(error: unknown): boolean {
    const message = String((error as any)?.message || error || "");
    return /instance is terminal|already (?:completed|terminated|cancelled)|not found|no such instance|missing/i.test(message);
}

function isIgnorableRestartCommandError(error: unknown): boolean {
    if ((error as any)?.code === ORCHESTRATION_VERSION_RETIRED_CODE) return true;
    const message = String((error as any)?.message || error || "");
    return isIgnorableCancelError(error) || /not started|status=(?:missing|notfound|unknown)/i.test(message);
}

function createAbortError(message: string, reason?: unknown): Error {
    if (reason instanceof Error) return reason;
    const error = new Error(typeof reason === "string" && reason ? reason : message);
    error.name = "AbortError";
    return error;
}

function normalizeSessionTitleInput(title: string, maxLength = MAX_SESSION_TITLE_LENGTH): string {
    const trimmed = String(title || "").trim();
    if (trimmed.length <= maxLength) return trimmed;
    // Never cut between the two halves of a surrogate pair (emoji and other
    // characters outside the BMP): a lone half is not valid text.
    const end = /[\uD800-\uDBFF]/u.test(trimmed[maxLength - 1]) ? maxLength - 1 : maxLength;
    return trimmed.slice(0, end).trimEnd();
}

/**
 * The named-agent prefix a rename keeps. A named agent's session is titled
 * "<agent name>: <title>" when it is created or spawned, so the prefix is the
 * text before the first ": ". When the caller knows the agent's display
 * titles (`agentTitles`, from the agent catalog), the longest one the title
 * starts with wins instead, so a display title that itself contains ": " is
 * kept whole. A rename never drops a prefix: without catalog data (an SDK or
 * MCP caller, an agent that is not creatable, a failed lookup) it keeps
 * exactly what main kept.
 */
export function getNamedAgentTitlePrefix(
    session: { agentId?: string | null; title?: string | null } | null | undefined,
    agentTitles: readonly string[] = [],
): string | null {
    if (!session?.agentId) return null;
    const currentTitle = String(session.title || "").trim();
    let known: string | null = null;
    for (const candidate of agentTitles) {
        const title = String(candidate || "").trim();
        if (title && currentTitle.startsWith(`${title}: `) && (!known || title.length > known.length)) known = title;
    }
    if (known) return known;
    const separatorIndex = currentTitle.indexOf(": ");
    if (separatorIndex <= 0) return null;
    return currentTitle.slice(0, separatorIndex).trim() || null;
}

export function buildStoredSessionTitle(
    session: { agentId?: string | null; title?: string | null } | null | undefined,
    requestedTitle: string,
    agentTitles: readonly string[] = [],
): string {
    const prefix = getNamedAgentTitlePrefix(session, agentTitles);
    let requested = String(requestedTitle || "").trim();
    // A caller that sends the whole stored title back ("Agent Smith: old")
    // must not get the agent's name twice.
    if (prefix && requested.startsWith(`${prefix}: `)) requested = requested.slice(prefix.length + 2);
    const normalizedTitle = normalizeSessionTitleInput(requested);
    if (!normalizedTitle) return "";
    return prefix ? `${prefix}: ${normalizedTitle}` : normalizedTitle;
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
    if (signal?.aborted) {
        throw createAbortError(message, signal.reason);
    }
}

/**
 * Session workspaces: how long a workspace command waits for its answer,
 * 1 s to 5 min. The wait may hold a Web API request, so it is bounded here
 * too, not only at the edge.
 */
function commandWaitMs(value: unknown, fallback: number): number {
    const numeric = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return Math.max(1_000, Math.min(numeric, 300_000));
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

const OUTCOME_PAGE_LIMIT = 200;
const TURN_CONTROL_REQUEST_ID_MAX = 200;

function invalidTurnControlRequest(message: string): Error {
    return Object.assign(new Error(message), { code: "INVALID_REQUEST", status: 400 });
}

/** A caller-supplied turn-control request id, or undefined when none was given. */
function validTurnControlRequestId(value: unknown, operation: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !value.trim() || value.length > TURN_CONTROL_REQUEST_ID_MAX) {
        throw invalidTurnControlRequest(`${operation} requestId must be a non-empty string of at most ${TURN_CONTROL_REQUEST_ID_MAX} characters`);
    }
    return value;
}

/** A converted queued message's client message id: absent, or a non-empty string within the request-id bound. */
function validReplacesClientMessageId(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !value.trim() || value.length > TURN_CONTROL_REQUEST_ID_MAX) {
        throw invalidTurnControlRequest(`steerSessionTurn replacesClientMessageId must be a non-empty string of at most ${TURN_CONTROL_REQUEST_ID_MAX} characters`);
    }
    return value;
}

const STOP_TIMEOUT_MAX_MS = 300_000;

/** A Stop's outcome wait: the default when omitted, else a finite duration in range. */
function validStopTimeoutMs(value: unknown): number {
    if (value === undefined || value === null) return TURN_CONTROL_STOP_TIMEOUT_MS;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > STOP_TIMEOUT_MAX_MS) {
        throw invalidTurnControlRequest(`stopSessionTurn timeoutMs must be a number from 0 to ${STOP_TIMEOUT_MAX_MS}`);
    }
    return value;
}

function buildLifecycleCommandId(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export type SystemSessionRestartDisposition = "complete" | "terminate" | "hard_delete" | "hardDelete";

/** Status view of the SYSTEM user's GitHub Copilot key (never the key itself). */
export interface SystemGitHubCopilotKeyStatus {
    configured: boolean;
    changedBy: string | null;
    changedAt: string | null;
}

export interface RestartSystemSessionOptions {
    disposition: SystemSessionRestartDisposition;
    reason?: string;
    timeoutMs?: number;
    model?: string;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
    modelResolutionSource?: string;
    /** Stable id for an idempotent multi-agent rollout; omitted for a new manual restart. */
    operationId?: string;
    /**
     * Default true. false removes the system session and starts nothing in
     * its place. This is how an operator removes the session of an agent
     * that no worker loads any more. The agent may be unknown to this
     * client; the session row is then found by session id or agent id.
     * Refused with SYSTEM_AGENT_LOADED (409) while a live worker loads the
     * agent, because that worker would create the session again.
     */
    startReplacement?: boolean;
}

export interface RestartSystemSessionResult {
    agentId: string;
    agentName: string;
    sessionId: string;
    disposition: "complete" | "terminate" | "hard_delete";
    previousSessionExisted: boolean;
    startResults: SystemAgentStartResult[];
    skippedReason?: "busy" | "complete";
    /** True when the session was removed with startReplacement: false. */
    retired?: boolean;
}

/**
 * A worker counts as live while its last heartbeat is younger than this, or
 * than 3 of its own heartbeat intervals when it reports a longer one.
 */
const LIVE_WORKER_HEARTBEAT_MS = 90_000;

function normalizeSystemRestartDisposition(disposition: SystemSessionRestartDisposition): "complete" | "terminate" | "hard_delete" {
    if (disposition === "complete") return "complete";
    if (disposition === "terminate") return "terminate";
    if (disposition === "hard_delete" || disposition === "hardDelete") return "hard_delete";
    throw Object.assign(
        new Error(`Unsupported system session restart disposition: ${String(disposition)}`),
        { code: "INVALID_REQUEST" },
    );
}

/** A workflow session runs a workflow graph; it has no conversation to send to. */
function workflowNotConversationalError(sessionId: string): Error {
    return Object.assign(
        new Error(`Session ${sessionId.slice(0, 8)} is a workflow session; it runs a workflow graph and does not accept prompts.`),
        { code: "WORKFLOW_SESSION_NOT_CONVERSATIONAL", status: 409 },
    );
}

function sessionViewFromCmsRow(row: SessionRow): PilotSwarmSessionView {
    const liveStatus: PilotSwarmSessionStatus = (row.state as PilotSwarmSessionStatus) || "pending";
    return {
        sessionId: row.sessionId,
        sessionKind: row.sessionKind ?? "agent",
        title: row.title ?? undefined,
        agentId: row.agentId ?? undefined,
        splash: row.splash ?? undefined,
        splashMobile: row.splashMobile ?? undefined,
        owner: row.owner ?? undefined,
        status: liveStatus,
        orchestrationStatus: undefined,
        orchestrationVersion: undefined,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt?.getTime(),
        ...(row.deletedAt ? { deletedAt: row.deletedAt.getTime() } : {}),
        iterations: row.currentIteration ?? 0,
        parentSessionId: row.parentSessionId ?? undefined,
        viewerGroupId: row.groupId ?? undefined,
        isSystem: row.isSystem || undefined,
        serviceKind: row.serviceKind ?? undefined,
        serviceOf: row.serviceOf ?? undefined,
        ...(row.workflowRef ? { workflowRef: row.workflowRef } : {}),
        model: row.model ?? undefined,
        reasoningEffort: row.reasoningEffort ?? undefined,
        contextTier: row.contextTier ?? undefined,
        shortSummary: row.shortSummary ?? undefined,
        summaryState: row.summaryState ?? undefined,
        summaryUpdatedAt: row.summaryUpdatedAt?.getTime(),
        error: row.lastError ?? undefined,
        waitReason: row.waitReason ?? undefined,
        statusVersion: undefined,
        visibility: row.visibility ?? "private",
        rootSessionId: row.rootSessionId ?? row.sessionId,
        ...(row.toolsSandbox ? { toolsSandbox: row.toolsSandbox } : {}),
        identityMode: rowCompatIdentityMode(row),
        identityOwner: rowCompatIdentityMode(row) === "user" ? (row.identity ?? null) : null,
        ...boundIdentityFields(row),
    };
}

// ─── Types ───────────────────────────────────────────────────────

/** Merged view of a session for management UIs. */
export interface PilotSwarmSessionView {
    sessionId: string;
    /** Runtime implementation. Existing sessions are "agent". */
    sessionKind: import("./types.js").SessionKind;
    title?: string;
    agentId?: string;
    splash?: string;
    /** Narrow-viewport splash variant, used when the main splash art is wider than the pane. */
    splashMobile?: string;
    owner?: SessionOwnerInfo;
    /** Live status from orchestration customStatus (idle, running, waiting, etc.) */
    status: PilotSwarmSessionStatus;
    /** Duroxide orchestration runtime status (Running, Completed, Failed, Terminated). */
    orchestrationStatus?: string;
    /** Registered duroxide orchestration version for the current instance execution. */
    orchestrationVersion?: string;
    createdAt: number;
    updatedAt?: number;
    deletedAt?: number;
    iterations?: number;
    parentSessionId?: string;
    /** The requesting viewer's private group placement for this session's root. */
    viewerGroupId?: string;
    isSystem?: boolean;
    /** Service session (tree-scoped machinery, e.g. "regen-distiller"): read-only to users. */
    serviceKind?: string;
    /** The session this service session serves. */
    serviceOf?: string;
    /** Stage 2.3 (P2): a coordinating session's package Workflow Definition, `<package>/<name>` (the session list's Workflow badge). */
    workflowRef?: string;
    /**
     * OF-S2-5: whether the session owns a live Workflow Definition (migration 0088), so a list row can say it has grown
     * Workflows without opening it. Set by the paged session list only: true or false where the definitions were read,
     * absent where they could not be (a database without migration 0088).
     */
    hasWorkflowDefinitions?: boolean;
    model?: string;
    reasoningEffort?: string;
    contextTier?: string;
    shortSummary?: string;
    summaryState?: SessionSummaryState;
    summaryUpdatedAt?: number;
    error?: string;
    waitReason?: string;
    waitKind?: "timer" | "signal" | "race" | "cron" | "input" | "agents";
    signalWait?: import("./session-signals.js").PendingSignalWait | null;
    cronActive?: boolean;
    cronInterval?: number;
    cronReason?: string;
    cronKind?: "interval" | "wall-clock";
    cronNextFireAt?: number;
    cronTimezone?: string;
    cronMaxFires?: number;
    cronFiresCompleted?: number;
    pendingQuestion?: { question: string; choices?: string[]; allowFreeform?: boolean; iteration?: number };
    result?: string;
    contextUsage?: SessionContextUsage;
    /** customStatusVersion for change tracking. */
    statusVersion?: number;
    /** Sharing level of the session's tree root (private | shared_read | shared_write). */
    visibility?: SessionVisibility;
    /** Denormalized session-tree root id (self for top-level sessions). */
    rootSessionId?: string;
    /** Pinned ToolsSandbox placement selection and membership summary. */
    toolsSandbox?: SessionToolsSandboxView | null;
    /** Identity sessions: "user" = bound to its owner's identity, never shared. */
    identityMode?: "default" | "user";
    /** The identity a user-mode session is bound to (null for managed sessions). */
    identityOwner?: { provider: string; subject: string } | null;
    /** The registered identity the session runs under (absent when its stored name cannot be resolved). */
    identityId?: string;
    /** That identity's registered display label. */
    identityLabel?: string;
    /** Always true: a session's identity never changes. */
    identityImmutable?: true;
    /**
     * The current sharing policy of that identity: { allowed: true } (the ordinary checks apply; not a share) or the
     * disabled reason. Absent when the identity cannot be resolved: treat as unknown (sharing actions disabled).
     */
    readonly sharing?: SessionSharing;
    /**
     * Session turn control, detailed view only (`getSession`): the running
     * turn's index, or null between turns. List rows do not carry it.
     */
    activeTurnIndex?: number | null;
    /**
     * Session turn control, detailed view only: the highest turn started on
     * the turn-control path in this orchestration lifetime, or null when the
     * catalog does not report it.
     */
    turnHigh?: number | null;
    /**
     * Session turn control, detailed view only: whether the running turn
     * accepts Stop and Steer through the CMS (`activeTurnIndex` equals
     * `turnHigh`). Always present in the detailed view; false when unknown.
     */
    acceptsTurnControl?: boolean;
}

/** Cursor for keyset-paginated session listing. */
export interface SessionPageCursor {
    updatedAt: number;
    sessionId: string;
}

/** Options for bounded management session listing. */
export interface ListSessionsPageOptions {
    limit?: number;
    cursor?: SessionPageCursor | null;
    includeDeleted?: boolean;
    /** Restrict the page to system sessions, regular sessions, or keep both. */
    systemFilter?: "all" | "only" | "exclude";
    /**
     * Optional inclusive lower bound (epoch ms or Date) on `updated_at` for
     * incremental delta sync.
     *
     * Delta callers MUST:
     * 1. Pass `includeDeleted: true` to receive soft-delete tombstones (`deletedAt`),
     *    because soft deletion updates both `deleted_at` and `updated_at` and the
     *    default `includeDeleted: false` hides deleted rows.
     * 2. Subtract a safety overlap window (`>= 2,000 ms`, e.g. `lastCutoffMs - 2_000`)
     *    and deduplicate by `sessionId`, because `sessions.updated_at` uses
     *    PostgreSQL transaction-start `now()` so a transaction that started before
     *    the cutoff and committed after it carries `updated_at < cutoff`.
     */
    updatedAfter?: number | Date | null;
    /** When set, restrict rows to what this principal can read (viewer-scoped listing). */
    viewer?: { provider: string; subject: string; systemVisible?: boolean } | null;
    /** When set, root rows carry this principal's private group placement as viewerGroupId. */
    placement?: { provider: string; subject: string } | null;
}

/** One bounded page of management session views. */
export interface PilotSwarmSessionPage {
    sessions: PilotSwarmSessionView[];
    hasMore: boolean;
    nextCursor?: SessionPageCursor;
}

/** Model summary for UI display. */
export interface ModelSummary {
    catalogKind?: "provider_type" | "runtime_provider";
    qualifiedName: string;
    providerId: string;
    providerType: string;
    modelName: string;
    description?: string;
    cost?: string;
    supportedReasoningEfforts?: ReasoningEffort[];
    defaultReasoningEffort?: ReasoningEffort;
    supportedContextTiers?: import("./model-providers.js").ContextTier[];
    defaultContextTier?: import("./model-providers.js").ContextTier;
    contextWindowSizes?: Partial<Record<import("./model-providers.js").ContextTier, number>>;
    /**
     * Whether the provider has a process/env credential. For GitHub
     * providers this excludes per-user CMS keys (see
     * getModelCredentialStatus) — a `false` here means the model is only
     * usable by users who configured their own GitHub Copilot key.
     */
    credentialAvailable?: boolean;
}

/** Credential availability for a configured model provider. */
export interface ModelCredentialStatus {
    qualifiedName?: string;
    providerId?: string;
    providerType?: string;
    credentialAvailable: boolean;
}

/**
 * Who is asking for a provider-budget operation.
 *
 * `principal` is the caller's identity, resolved to a numeric user id on the
 * way in because the `cms_provider_*` procedures take numbers; `null` is a
 * caller the deployment has never seen, which the procedures read as nobody.
 * `isAdmin` is the role the caller authenticated with. Neither field decides
 * anything here — every rule about who may do what is in SQL.
 */
export interface ProviderViewer {
    principal: UserPrincipal | null;
    isAdmin: boolean;
    /** Resolved by the authenticated surface, never from request parameters. */
    adminScope?: "unrestricted" | "cluster";
}

/** What a caller sends to make a provider — the words the surface uses, not the column names. */
export interface ProviderCreateInput {
    name: string;
    type: string;
    credentials?: Record<string, unknown> | null;
    baseUrl?: string | null;
}

export interface ProviderCredentialUpdateInput {
    name: string;
    credentials?: Record<string, unknown> | null;
}

/** What a provider delete did to the sessions that named it. */
export interface ProviderDeleteResult {
    name: string;
    /**
     * Sessions moved to their first usable default: an ordinary session's owner
     * default, then the cluster default; a system session's agent override, the
     * system default, then the cluster default.
     */
    movedSessions: number;
    /** Live sessions with no usable default; they wait until the name exists again. */
    waitingSessions: number;
}

export interface ModelDefaultInput {
    scope: "user" | "cluster" | "cluster_decision";
    provider: string | null;
    model: string | null;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
}

export interface SystemModelDefaultInput {
    provider: string | null;
    model: string | null;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
    restartExisting?: false | { disposition: SystemSessionRestartDisposition };
}

export interface ResolvedModelDefault {
    provider: string;
    model: string;
    reasoningEffort: ReasoningEffort | null;
    contextTier: ContextTier | null;
    source: "user_default" | "cluster_default" | "system_default" | "first_available" | "cluster_decision_default";
}

/** Which limit on which provider: one per (period, scope). */
export interface ProviderLimitRef {
    provider: string;
    period: BudgetPeriod;
    /** One model, or every model on the provider when absent. */
    model?: string | null;
}

export interface ProviderLimitInput extends ProviderLimitRef {
    /** A whole number of tokens. Hard — the first turn past it waits. */
    tokens: number;
}

export interface ProviderHoldInput {
    provider: string;
    /** When the hold lifts by itself. */
    untilUtc?: string | null;
    /** Lift it now. */
    release?: boolean;
}

/** What a usage breakdown groups by. */
export type ProviderUsageDimension = "session" | "user" | "provider" | "model" | "agent";

export const PROVIDER_USAGE_DIMENSIONS: ProviderUsageDimension[] =
    ["session", "user", "provider", "model", "agent"];

export interface ProviderUsageQuery extends UsageFilters {
    dimension?: string | null;
    limit?: number | null;
    /**
     * "Only my own spend", resolved HERE from the authenticated caller.
     *
     * The alternative is for the caller to send their own `ownerUserId`, which
     * means the client has to know its own id and the wire has to carry one —
     * and a wire that can carry your id can carry somebody else's. This cannot:
     * the flag is a boolean and the id is the actor the server already
     * resolved. It wins over `ownerUserId` when both are sent.
     */
    mine?: boolean | null;
}

/** The whole usage view in one answer: totals, the daily chart, one breakdown. */
/** What the cluster summary is asked for. */
export interface ProviderUsageSummaryQuery {
    /** Days of history for the chart and the model table: 1-365, default 14. */
    days?: number;
    /** Only these providers; empty or absent means all of them. */
    providers?: string[];
}

/** Counts and token semantics shared by every settled-usage projection. */
export interface ProviderUsageOperationCounts {
    /** Settled non-chat inference operations. */
    operations: number;
    /** Settled operations whose provider omitted a complete usage count. */
    unknownUsageOperations: number;
}

/** A window token split and separate chat/operation counts. */
export interface ProviderUsageSummaryWindow extends ProviderUsageOperationCounts {
    input: number; output: number; cacheRead: number; cacheWrite: number;
    total: number;
    /** Tokens from chat turns only, so Tok/turn never includes Decision operations. */
    turnTokens: number;
    turns: number; sessions: number;
}

/** The cluster summary, as cms_provider_usage_summary builds it. */
export interface ProviderUsageSummary {
    days: number;
    /** The UTC day the windows and series count as today. */
    today: string;
    /** cluster for an admin, mine for everyone else. */
    scope: "cluster" | "mine";
    windows: { day: ProviderUsageSummaryWindow; week: ProviderUsageSummaryWindow; month: ProviderUsageSummaryWindow };
    daily: Array<{ day: string; input: number; output: number; cacheRead: number; cacheWrite: number;
        total: number; turnTokens: number; turns: number } & ProviderUsageOperationCounts>;
    /** Pivoted on the model NAME, across providers, efforts and context tiers. */
    models: Array<{
        model: string; providers: number; turns: number; turnTokens: number;
        input: number; output: number; cacheRead: number; cacheWrite: number; total: number;
        daily: Array<{ day: string; total: number }>;
    } & ProviderUsageOperationCounts>;
    classes: Array<{ chargeClass: string; total: number; turns: number; turnTokens: number } & ProviderUsageOperationCounts>;
}

/** Per-agent usage over the same rows and filter as the cluster summary. */
export interface ProviderUsageAgent extends ProviderUsageOperationCounts {
    agent: string; models: string[]; turns: number; turnTokens: number; sessions: number;
    input: number; output: number; cacheRead: number; cacheWrite: number; total: number;
    daily: Array<{ day: string; total: number }>;
}

export interface ProviderUsageAgents {
    days: number; today: string; scope: "cluster" | "mine";
    agents: ProviderUsageAgent[];
    daily: Array<{ day: string; agent: string; total: number; turnTokens: number; turns: number } & ProviderUsageOperationCounts>;
}

export interface ProviderUsageReport {
    totals: { tokensTotal: number; turnTokens: number; turns: number; sessions: number } & ProviderUsageOperationCounts;
    daily: Array<{
        dayUtc: string; tokensTotal: number; turnTokens: number; turns: number;
        /** The four parts of tokensTotal. */
        tokensInput: number; tokensOutput: number; tokensCacheRead: number; tokensCacheWrite: number;
    } & ProviderUsageOperationCounts>;
    breakdown: Array<{ key: string; label: string; tokensTotal: number; turnTokens: number; turns: number } & ProviderUsageOperationCounts>;
    /** The dimension actually grouped by, which is the default when the request named an unknown one. */
    dimension: ProviderUsageDimension;
    /** True when more rows exist than limit returned. */
    truncated: boolean;
}

/** Status change result from watchSessionStatus. */
export interface SessionStatusChange {
    customStatus: SessionStatusSignal | any;
    customStatusVersion: number;
    orchestrationStatus?: string;
}

/** Per-orchestration runtime stats from duroxide. */
export interface SessionOrchestrationStats {
    orchestrationVersion?: string;
    historyEventCount?: number;
    historySizeBytes?: number;
    queuePendingCount?: number;
    kvUserKeyCount?: number;
    kvTotalValueBytes?: number;
}

/** A single duroxide execution history event. */
export interface ExecutionHistoryEvent {
    eventId: number;
    kind: string;
    sourceEventId?: number;
    timestampMs: number;
    data?: string;
}

/** Options for PilotSwarmManagementClient. */
export interface PilotSwarmManagementClientOptions {
    /** PostgreSQL connection string. PilotSwarm requires PostgreSQL for CMS and facts. */
    store: string;
    /** Resolved storage config. Must match the worker when supplied. */
    storageConfig?: StorageConfig;
    /** PostgreSQL schema for duroxide tables. Default: "ps_duroxide". */
    duroxideSchema?: string;
    /** PostgreSQL schema for CMS tables. Default: "copilot_sessions". */
    cmsSchema?: string;
    /** PostgreSQL schema for durable facts. Default: "pilotswarm_facts". */
    factsSchema?: string;
    /** EnhancedFactStore URL (07 P3) — must match the worker so facts reads/
     * stats target the same store. Unset ⇒ facts on cmsFactsDatabaseUrl ?? store. */
    enhancedFactsDatabaseUrl?: string;
    /** Facts provider selector — must match the worker. */
    factsProvider?: "pg" | "horizon";
    /** Enhanced facts schema — must match the worker's enhancedFactsSchema. */
    enhancedFactsSchema?: string;
    /** Path to model_providers.json. Auto-discovers if not set. */
    modelProvidersPath?: string;
    /**
     * Session workspace files (the portal's Workspace pane): where this
     * process reaches the workspace roots, and the size limit. Unset: the
     * file calls answer WORKSPACE_FILES_DISABLED.
     */
    workspaceFiles?: WorkspaceFilesConfig | null;
    /**
     * canvas-ws commands: where they run and which programs may run. Unset:
     * canvas apps can use files but not commands (CANVAS_WS_COMMANDS_DISABLED).
     */
    canvasCommands?: CanvasCommandsConfig | null;
    /** App plugin dirs used to discover app-defined system agents for restart operations. */
    pluginDirs?: string[];
    /** Disable bundled PilotSwarm management agents when discovering restartable system agents. */
    disableManagementAgents?: boolean;
    /** Direct system-agent definitions for restart operations. Mostly useful for tests/embedded hosts. */
    systemAgents?: AgentConfig[];
    /** Whether restarted system-agent orchestrations should enable blob-backed dehydration. */
    blobEnabled?: boolean;
    /** Dehydrate threshold passed to restarted system-agent orchestrations. Defaults to 30. */
    waitThreshold?: number;
    /**
     * Optional trace callback for startup diagnostics.
     * If not provided, trace messages are discarded.
     */
    traceWriter?: (msg: string) => void;
    /**
     * Use AAD/Managed Identity for CMS + facts Postgres pools. Mirrors
     * `PilotSwarmClientOptions.useManagedIdentity`. When `true`,
     * `cmsFactsDatabaseUrl` (or `store`) must be a passwordless URL.
     */
    useManagedIdentity?: boolean;
    /**
     * Optional separate URL for CMS + facts pools. When unset, `store` is
     * reused. Pair with `useManagedIdentity: true` for the passwordless
     * AAD path.
     */
    cmsFactsDatabaseUrl?: string;
    /**
     * Override the AAD principal name used as the Postgres `user` when
     * minting tokens. Only consulted when `useManagedIdentity` is `true`.
     */
    aadDbUser?: string;
    /** Artifact store used by direct-mode agent-package publish/read/delete operations. */
    artifactStore?: ArtifactStore | null;
    /**
     * Durable workflows: a person's workflow commands (updateWorkflow and the session definition operations). Unset (the
     * default) or any object: the commands take the milestone operations (stop, and with test mode the test operations), as
     * the agents' tools do, and a publication pins its named agents: package agents only, at the agent registry's exact revision (a deployment agent's name is refused
     * AGENT_UNAVAILABLE here). `null`: no person's commands (updateWorkflow answers WORKFLOW_COMMANDS_UNAVAILABLE, 501, and
     * changes nothing); only a test sets it. `testMode`: whether those commands take the test operations (test,
     * test_respond, test_advance); absent, the deployment flag PILOTSWARM_WORKFLOW_TEST_MODE decides, off unless it is
     * exactly `on` (spec 16: test mode hidden by default).
     */
    workflowCommands?: { testMode?: boolean } | null;
    /**
     * Whether the deployment's workers run workflow script nodes (PILOTSWARM_WORKFLOW_SCRIPTS, an opt-out), as far as this
     * client knows: false refuses a person's save or Start of a definition with a script node, in words naming the setting
     * (scripts-gate.ts); absent, not known, and such a run fails at its first script node instead. The portal and the MCP
     * server pass what their own process's setting says (workflowScriptsOptionFromEnv: on unless it is 0, false, no or off).
     */
    workflowScripts?: boolean;
    /** Optional ToolsSandbox portal control channel for managed sessions (git & declared canvas commands). */
    toolsSandboxControl?: {
        channel: ToolsSandboxControlChannel;
        resolveContext: (
            sessionId: string,
            opts?: { preResolvedWorkspace?: ToolsSandboxWorkspace; signal?: AbortSignal },
        ) => Promise<{ catalog: ToolsSandboxCatalog; workspace?: ToolsSandboxWorkspace }>;
    } | null;
    /** Trusted host extensions (ToolsSandboxProvider + AdminContribution) registered strictly at startup. */
    hostExtensions?: ToolsSandboxHostExtensions;
    /** Trusted ToolsSandboxProvider instances registered strictly at startup. */
    toolsSandboxProviders?: readonly ToolsSandboxProvider[];
    /** Trusted host AdminContribution instances registered strictly at startup. */
    adminContributions?: readonly AdminContribution[];
    /** Optional WorkspaceProvider for named sandbox retention / describe / release. */
    workspaceProvider?: WorkspaceProvider | null;
    /**
     * The deployment's step-kind policy (PILOTSWARM_WORKFLOW_STEP_KINDS, step-kind-policy.ts): a person's save, test
     * or Start of a definition with a step kind its session's mode may not run is refused (WORKFLOW_STEP_KIND_NOT_ALLOWED).
     * Absent: no refusal here; the workers still check each step. The portal and the MCP server pass what their own
     * process's setting says (workflowStepKindsOptionFromEnv, which throws on a malformed value).
     */
    workflowStepKinds?: import("./workflow/step-kind-policy.js").WorkflowStepKindPolicy;
}

// ─── Management Client ──────────────────────────────────────────

function normalizeShareSlot(slot: unknown): number {
    const n = Math.floor(Number(slot));
    if (!isCanvasSlot(n)) throw new Error(CANVAS_SLOT_ERROR);
    return n;
}

const SANDBOX_STOPPED_MESSAGE = "Compute is stopped; send a message or run a Git action to resume.";

/** The portal shows a pod with old folders as stopped; the row says that it runs. */
function podHasOldFolders(view: SessionWorkspaceView): boolean {
    return view.sandboxProjection?.computeState === "running" || view.sandboxProjection?.computeState === "starting";
}

/**
 * Whether a viewer sees a session row under the identity rules: it agrees with its canonical root, and a row of a private
 * identity is the viewer's own. The rows are already the catalog's for this viewer (own, shared or granted), so a row of
 * an identity that allows sharing is shown. Each registered identity's own current policy decides, also between identities
 * of one provider; a name that is not registered now is never shown.
 */
function identityRowShownTo(viewerProvider: string, viewerSubject: string): (row: any) => boolean {
    const registry = identityRegistry();
    return (row: any): boolean => {
        if (row?.identityRootAgrees === false) return false;
        const entry = registry.get(resolveSessionIdentityId(row?.identityId ?? null, null, row?.identityBinding ?? null));
        if (row?.identityMode === "user" && row.identity?.provider === viewerProvider && row.identity?.subject === viewerSubject) return true;
        if (!entry) return false;
        if (entry.sharing !== "private") return true;
        if (row?.identityMode === "user") return false;
        return row.owner?.provider === viewerProvider && row.owner?.subject === viewerSubject;
    };
}

export class PilotSwarmManagementClient {
    private config!: PilotSwarmManagementClientOptions;
    private _catalog: SessionCatalog | null = null;
    private _factStore: FactStore | null = null;
    private _graphStore: GraphStore | null = null;
    private _provider: any = null;
    private _duroxideClient: any = null;
    private _modelProviders: ModelProviderRegistry | null = null;
    private _systemAgents: AgentConfig[] = [];
    private _artifactStore: ArtifactStore | null = null;
    /** canvas-ws declarations by "sessionId:slot", for the canvas revision they were read from. */
    /** canvas-ws: when each command last told the agent it ran (see canvasWorkspace). */
    private _canvasRunNoted = new Map<string, number>();
    private _canvasDeclarations = new Map<string, { rev: number; found: { declaration: CanvasWorkspaceDeclaration | null; error?: string } }>();
    private _activeStatusWaitControllers = new Set<AbortController>();
    private _activeStatusWaitPromises = new Set<Promise<unknown>>();
    private _started = false;
    private readonly _toolsSandboxProviderRegistry!: ToolsSandboxProviderRegistry;
    private readonly _adminContributionRegistry!: AdminContributionRegistry;
    private _toolsSandboxService: ToolsSandboxManagementService | null = null;
    private _toolsSandboxControl: NonNullable<PilotSwarmManagementClientOptions["toolsSandboxControl"]> | null = null;
    private _toolsSandboxPortalOwnerId: string | null = null;
    private readonly _portalAccessHintStorage = new AsyncLocalStorage<{
        sessionId: string;
        lifetimeId?: string | null;
        toolsSandboxKind?: ToolsSandboxSelection["kind"] | null;
        toolsSandboxMembershipState?: string | null;
        canReadFiles?: boolean;
    }>();
    /**
     * Bounded per-lifetime cache of immutable Worker (`{ kind: "null" }`)
     * sessions (`sessionId -> lifetimeId`). Entries without a concrete lifetimeId are
     * never stored, and a fresh managed hint always overrides and evicts any stale entry.
     */
    private readonly _knownNullSandboxSessions = new Map<string, string>();
    /**
     * Short-TTL (5 s) owner describe cache keyed by
     * `sandboxId\0workspaceRef\0lifetimeId\0revisionKey` so opening the Workspace
     * pane, reading files, running Git, and saving in one burst call the workspace
     * provider at most once (invalidated on workspace change, detach, delete, retire,
     * session delete, or new lifetime).
     */
    private static readonly SANDBOX_DESCRIBE_CACHE_TTL_MS = 5_000;
    /** For each sandbox provider, the own folders of its profiles. */
    private readonly _ownFolders = new Map<string, { askedAt: number; answer: Promise<{ at: number; folders: ReadonlyMap<string, readonly ToolsSandboxOwnFolder[]> }> }>();
    private readonly _foldersToShow = new Map<string, { askedAt: number; answer: Promise<{ at: number; folders: WorkspaceFolderToShow[] }> }>();
    private readonly _sandboxDescribeCache = new Map<string, {
        sandboxId: string;
        sessionId: string;
        projection: SessionWorkspaceSandboxProjection;
        sandboxWorkspace?: ToolsSandboxWorkspace;
        expiresAt: number;
    }>();
    /**
     * Last good sandbox projection keyed by `sandboxId\0workspaceRef\0lifetimeId`
     * for read-only pane fallback when the workspace provider is transiently unavailable.
     */
    private readonly _sandboxLastGoodProjection = new Map<string, {
        sandboxId: string;
        sessionId: string;
        revisionKey: string;
        projection: SessionWorkspaceSandboxProjection;
        sandboxWorkspace?: ToolsSandboxWorkspace;
    }>();

    private _invalidateSandboxDescribeCache(filter: { sandboxId?: string | null; sessionId?: string | null; keepLastGood?: boolean }): void {
        if (this._sandboxDescribeCache) {
            for (const [k, v] of this._sandboxDescribeCache.entries()) {
                if ((filter.sandboxId && v.sandboxId === filter.sandboxId)
                    || (filter.sessionId && v.sessionId === filter.sessionId)) {
                    this._sandboxDescribeCache.delete(k);
                }
            }
        }
        if (!filter.keepLastGood && this._sandboxLastGoodProjection) {
            for (const [k, v] of this._sandboxLastGoodProjection.entries()) {
                if ((filter.sandboxId && v.sandboxId === filter.sandboxId)
                    || (filter.sessionId && v.sessionId === filter.sessionId)) {
                    this._sandboxLastGoodProjection.delete(k);
                }
            }
        }
    }

    private _noteKnownNullSandboxSession(sessionId: string, lifetimeId?: string | null): void {
        if (!this._knownNullSandboxSessions) return;
        if (typeof lifetimeId !== "string" || lifetimeId.length === 0) return;
        if (this._knownNullSandboxSessions.size >= 4096) {
            const oldest = this._knownNullSandboxSessions.keys().next().value;
            if (oldest !== undefined) this._knownNullSandboxSessions.delete(oldest);
        }
        this._knownNullSandboxSessions.set(sessionId, lifetimeId);
    }

    private _seedNullSandboxCacheFromRows(rows: readonly SessionRow[]): void {
        if (!this._knownNullSandboxSessions) return;
        for (const row of rows) {
            if (row && (row.toolsSandboxKind === "null" || row.toolsSandbox?.kind === "null")) {
                if (typeof row.lifetimeId === "string" && row.lifetimeId.length > 0) {
                    this._noteKnownNullSandboxSession(row.sessionId, row.lifetimeId);
                }
            } else if (row && row.toolsSandboxKind && row.toolsSandboxKind !== "null") {
                this._knownNullSandboxSessions.delete(row.sessionId);
            }
        }
    }

    constructor(options: PilotSwarmManagementClientOptions | PilotSwarmWebOptions) {
        assertUnambiguousProvider(options, "PilotSwarmManagementClient");
        if (isWebOptions(options)) {
            // Web mode — the supported public mode: talk to a deployment's
            // Web API instead of the datastore.
            //
            // Prefer `createManagementClient(options)` in new code: it
            // returns the honestly-typed WebPilotSwarmManagementClient
            // (including its generated `ops` surface) instead of casting it
            // to this class. The cast below is compile-time verified — see
            // _WebSatisfiesManagementSurface in web-management-client.ts —
            // so every method this type declares either works over HTTP or
            // throws a typed WEB_MODE_UNSUPPORTED error; the documented
            // KnownDivergences are the sync model-catalog reads, which are
            // async over HTTP.
            return new WebPilotSwarmManagementClient(options) as unknown as PilotSwarmManagementClient;
        }
        // Every deployment takes a person's workflow commands on the full engine (owner decision 2026-11-08T15:30Z); only an
        // explicit `workflowCommands: null` (a test that needs them off) leaves them off. An object, partial or not, keeps its
        // test mode (absent: the deployment flag decides).
        this.config = options.workflowCommands === null ? options
            : { ...options, workflowCommands: { ...(options.workflowCommands ?? {}) } };
        this._artifactStore = options.artifactStore ?? null;

        // Trusted host extensions are registered strictly at startup and never mutable by agents.
        // No silent in-memory store fallback; _toolsSandboxService is created in start() over CMS.
        this._toolsSandboxProviderRegistry = new ToolsSandboxProviderRegistry();
        const providers = [
            ...(options.hostExtensions?.toolsSandboxProviders ?? []),
            ...(options.toolsSandboxProviders ?? []),
        ];
        for (const p of providers) {
            this._toolsSandboxProviderRegistry.register(p);
        }
        this._toolsSandboxProviderRegistry.freeze();
        const contributions = [
            ...(options.hostExtensions?.adminContributions ?? []),
            ...(options.adminContributions ?? []),
        ];
        this._adminContributionRegistry = new AdminContributionRegistry(contributions);
    }

    // ─── Lifecycle ───────────────────────────────────────────

    async start(): Promise<void> {
        if (this._started) return;
        const store = this.config.store;
        const storage = resolveStorageConfig({ options: this.config });
        const runtimeStorageProvider = getRuntimeStorageProvider(storage.runtime.provider);
        const _trace = this.config.traceWriter ?? (() => {});

        // CMS + facts may use a separate URL when running with AAD/MI
        // (passwordless URL whose `user@` segment is the federated UAMI's
        // display name). Mirrors PilotSwarmClient.start(). The duroxide
        // orchestration store honours the same MI switch via
        // duroxide-node's native Entra path.
        // Create duroxide client
        let provider: any;
        if (store === "sqlite::memory:") provider = SqliteProvider.inMemory();
        else if (store.startsWith("sqlite://")) provider = SqliteProvider.open(store);
        else if (storage.duroxide.url.startsWith("postgres://") || storage.duroxide.url.startsWith("postgresql://")) {
            _trace("[mgmt] duroxide provider connect start...");
            provider = await getDuroxideStorageProvider(storage.duroxide.provider).createDuroxideProvider(storage.duroxide);
            _trace("[mgmt] duroxide provider connect done");
        } else {
            throw new Error(`Unsupported duroxide store URL: ${storage.duroxide.url}`);
        }
        this._provider = provider;
        this._duroxideClient = new Client(provider);

        // Create CMS catalog
        _trace("[mgmt] CMS create start...");
        this._catalog = await runtimeStorageProvider.createSessionCatalog(storage.runtime);
        _trace("[mgmt] CMS initialize start...");
        await this._catalog.initialize();
        _trace("[mgmt] CMS initialize done");
        await startToolsSandboxProviders(this._toolsSandboxProviderRegistry, this._catalog);
        // Wire the portal ToolsSandbox control channel automatically at startup whenever a managed
        // ToolsSandboxProvider is registered on this host (or an explicit override was supplied).
        if (this.config.toolsSandboxControl) {
            this._toolsSandboxControl = this.config.toolsSandboxControl;
        } else {
            const hasManagedSandboxProvider = this._toolsSandboxProviderRegistry.listProviders()
                .some((p) => p.id !== NULL_TOOLS_SANDBOX_PROVIDER_ID);
            const cmsCatalog = this._catalog as unknown as PgSessionCatalog;
            if (hasManagedSandboxProvider
                && typeof cmsCatalog.requireSessionSandboxBinding === "function"
                && typeof cmsCatalog.recordManagedToolCall === "function"
                && typeof cmsCatalog.asCheckoutWriterLeaseStore === "function") {
                const portalOwnerId = `portal-${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
                this._toolsSandboxPortalOwnerId = portalOwnerId;
                const controlTools = Object.freeze([
                    Object.freeze({ name: "canvas_command", inputSchema: Object.freeze({ type: "object" }) }),
                    Object.freeze({ name: "workspace_git", inputSchema: Object.freeze({ type: "object" }) }),
                ]);
                const controlCatalogDigest = computeToolsSandboxCatalogDigest(controlTools);
                const channel = createToolsSandboxControlChannel({
                    providers: this._toolsSandboxProviderRegistry.asReadOnlyView(),
                    authority: createCmsToolsSandboxAuthorityStore(cmsCatalog, askForEndOfProgram({ getStatus: (id) => this._duroxideClient.getStatus(id) })),
                    journal: createCmsManagedToolCallJournalStore(cmsCatalog),
                    writerLeases: createCmsCheckoutWriterLeaseStore(cmsCatalog),
                    ownerId: portalOwnerId,
                });
                this._toolsSandboxControl = {
                    channel,
                    resolveContext: async (sessionId: string, opts?: { preResolvedWorkspace?: ToolsSandboxWorkspace; signal?: AbortSignal }) => {
                        const binding = await cmsCatalog.requireSessionSandboxBinding(sessionId);
                        if (binding.kind === "null" || !binding.sandboxId) {
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `Session "${sessionId}" has no managed sandbox binding.`,
                            });
                        }
                        const sb = await cmsCatalog.getToolsSandbox(binding.sandboxId);
                        if (!sb) {
                            throw new ToolsSandboxError({
                                code: "SANDBOX_BINDING_MISSING",
                                retryable: false,
                                message: `ToolsSandbox "${binding.sandboxId}" for session "${sessionId}" is missing.`,
                            });
                        }
                        const catalog: ToolsSandboxCatalog = {
                            ref: buildToolsSandboxCatalogRef(sb.profileId, sb.profileRevision, "control"),
                            digest: controlCatalogDigest,
                            tools: controlTools,
                        };
                        // Reuse the already-verified workspace from the same portal/canvas call
                        // so a save never describes twice!
                        if (opts?.preResolvedWorkspace) {
                            return { catalog, workspace: opts.preResolvedWorkspace };
                        }
                        let workspace: ToolsSandboxWorkspace | undefined;
                        const wp = this.config.workspaceProvider ?? null;
                        if (wp?.describeForSandbox && sb.computeState !== "deleting" && sb.computeState !== "deleted") {
                            const [row, wsView] = await Promise.all([
                                this._catalog!.getSession(sessionId),
                                this._getSessionWorkspaceFromEvents(sessionId),
                            ]);
                            const owner = normalizeWorkspaceSandboxOwner(row?.owner);
                            if (binding.kind === "shared" && sb.workspaceRef) {
                                // Verify canonical session owner matches sandbox owner before describing.
                                if (!owner || canonicalToolsSandboxOwnerId(owner) !== sb.ownerId) {
                                    throw new ToolsSandboxError({
                                        code: "WORKSPACE_FORBIDDEN",
                                        retryable: false,
                                        message: `Session "${sessionId}" owner does not match shared sandbox "${sb.sandboxId}" owner.`,
                                    });
                                }
                                const described = await describeWorkspaceForSandbox(wp, {
                                    owner,
                                    target: {
                                        lifetime: "shared" as const,
                                        sandboxId: sb.sandboxId,
                                        workspaceRef: sb.workspaceRef,
                                        ...(binding.workingDirectory ? { workingDirectory: binding.workingDirectory } : {}),
                                    },
                                    providerId: sb.providerId,
                                    profileId: sb.profileId,
                                    profileRevision: sb.profileRevision,
                                    signal: opts?.signal ?? new AbortController().signal,
                                });
                                if (!described.ok) {
                                    throw new ToolsSandboxError({
                                        code: described.code,
                                        retryable: described.code === "WORKSPACE_UNAVAILABLE",
                                        message: described.message,
                                    });
                                }
                                workspace = described.workspace ?? undefined;
                            } else if (binding.kind === "dedicated" && owner) {
                                const rootSessionId = row?.rootSessionId ?? sessionId;
                                const creationCfg = this._catalog!.getSessionCreationConfig
                                    ? await this._catalog!.getSessionCreationConfig(sessionId).catch(() => null)
                                    : null;
                                // The folder from the creation counts only until a person changed or removed it.
                                const effectiveWorkspace = wsView.workspace ?? ((wsView.revision === 0 ? creationCfg?.workspace ?? null : null) as SessionWorkspace | null);
                                let effectiveDefaults = wsView.defaults ?? readDefaultsRecord(creationCfg?.workspaceDefaults) ?? null;
                                const noDefaults = namesNoDefaultFolder(creationCfg?.workspaceDefaults as import("./types.js").WorkspaceDefaultsRecord | null | undefined) && sb.profileSnapshot?.sandboxOs !== "windows";
                                if (!effectiveWorkspace && !effectiveDefaults && !noDefaults && typeof wp.defaultFolders === "function") {
                                    effectiveDefaults = sandboxDefaultsRecord(await askSandboxDefaultFolders(wp, {
                                        sessionId, rootSessionId, owner, isSystem: Boolean(row?.isSystem), target: workspaceDefaultsTarget(sb),
                                    }));
                                }
                                if (hasSandboxFolders(effectiveWorkspace, effectiveDefaults)) {
                                    const described = await describeWorkspaceForSandbox(wp, {
                                        owner,
                                        target: {
                                            lifetime: "dedicated" as const,
                                            sandboxId: sb.sandboxId,
                                            sessionId,
                                            rootSessionId,
                                            workspace: effectiveWorkspace,
                                            defaults: effectiveDefaults,
                                        },
                                        providerId: sb.providerId,
                                        profileId: sb.profileId,
                                        profileRevision: sb.profileRevision,
                                        signal: opts?.signal ?? new AbortController().signal,
                                    });
                                    if (!described.ok) {
                                        throw new ToolsSandboxError({
                                            code: described.code,
                                            retryable: described.code === "WORKSPACE_UNAVAILABLE",
                                            message: described.message,
                                        });
                                    }
                                    if (!described.missingHome
                                        && (!described.workspace || described.workspace.folders.length === 0 || !described.workspace.workingDirectory)) {
                                        throw new ToolsSandboxError({
                                            code: "WORKSPACE_UNAVAILABLE",
                                            retryable: false,
                                            message: "Managed sandbox requires a resolved workspace with a working directory; refusing to start sandbox without a workspace.",
                                        });
                                    }
                                    workspace = described.workspace ?? undefined;
                                }
                            }
                        }
                        return { catalog, workspace };
                    },
                };
            }
        }

        this._toolsSandboxService = new ToolsSandboxManagementService({
            store: new CatalogToolsSandboxManagementStore(this._catalog),
            providerRegistry: this._toolsSandboxProviderRegistry,
            workspaceProvider: this.config.workspaceProvider ?? null,
            adminRegistry: this._adminContributionRegistry,
            controlHost: this._toolsSandboxControl,
        });

        _trace("[mgmt] facts create start...");
        this._factStore = await runtimeStorageProvider.createFactStore(storage.runtime);
        await this._factStore.initialize();
        _trace("[mgmt] facts initialize done");

        // Graph store: SEPARATE, opt-in provider — present iff graph is
        // configured (mirrors the worker; see worker.ts). A failed init leaves
        // graph disabled without taking down facts.
        if (storage.runtime.graph?.enabled && runtimeStorageProvider.createGraphStore) {
            let candidate: GraphStore | undefined;
            try {
                candidate = await runtimeStorageProvider.createGraphStore(storage.runtime);
                if (candidate) await candidate.initialize();
                this._graphStore = candidate ?? null;
            } catch (err) {
                await candidate?.close().catch(() => {});
                this._graphStore = null;
                _trace(`[mgmt] graph store init failed (graph API disabled): ${(err as any)?.message ?? err}`);
            }
        }

        // Load model providers
        this._modelProviders = loadModelProviderTypes(this.config.modelProvidersPath);
                const legacyProviders = loadModelProviders(this.config.modelProvidersPath);
                if (this._catalog.providers && legacyProviders) {
                    await bootstrapProviders(this._catalog.providers, {
                        providers: legacyProviders.allProviders,
                        defaultModel: legacyProviders.defaultModel,
                    });
                }
        this._systemAgents = loadSystemAgentConfigs({
            pluginDirs: this.config.pluginDirs,
            disableManagementAgents: this.config.disableManagementAgents,
            systemAgents: this.config.systemAgents,
        });

        this._started = true;
    }

    /** @internal Expose this portal replica's control-channel instance id for integration tests. */
    private _getToolsSandboxPortalOwnerId(): string | null {
        return this._toolsSandboxPortalOwnerId;
    }

    async stop(): Promise<void> {
        this._toolsSandboxPortalOwnerId = null;

        for (const controller of [...this._activeStatusWaitControllers]) {
            controller.abort(createAbortError("PilotSwarmManagementClient stopped"));
        }
        await Promise.allSettled([...this._activeStatusWaitPromises]);

        if (this._graphStore) {
            try { await this._graphStore.close(); } catch {}
            this._graphStore = null;
        }
        if (this._factStore) {
            try { await this._factStore.close(); } catch {}
            this._factStore = null;
        }
        if (this._catalog) {
            try { await this._catalog.close(); } catch {}
            this._catalog = null;
        }
        this._duroxideClient = null;
        this._provider = null;
        this._started = false;
    }

    /**
     * @internal Expose initialized storage pools and sandbox providers so a co-located PilotSwarmClient
     * can bind via `_startOnShared(...)` without duplicate PG pools or a second `init`.
     */
    _sharedClientStorage(): { provider: any; catalog: SessionCatalog; factStore: FactStore; toolsSandboxProviders: ToolsSandboxProviderRegistry } {
        this._ensureStarted();
        if (!this._provider || !this._catalog || !this._factStore) {
            throw new Error("PilotSwarmManagementClient shared storage is not initialized.");
        }
        return {
            provider: this._provider,
            catalog: this._catalog,
            factStore: this._factStore,
            toolsSandboxProviders: this._toolsSandboxProviderRegistry,
        };
    }

    private async _readJsonValue<T>(sessionId: string, key: string): Promise<T | null> {
        try {
            const raw = await this._duroxideClient.getValue(`session-${sessionId}`, key);
            if (!raw) return null;
            return typeof raw === "string" ? JSON.parse(raw) : raw;
        } catch {
            return null;
        }
    }

    private async _waitForSession(
        sessionId: string,
        predicate: (session: PilotSwarmSessionView | null) => boolean,
        timeoutMs: number,
    ): Promise<PilotSwarmSessionView | null> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const session = await this.getSession(sessionId).catch(() => null);
            if (predicate(session)) return session;

            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) break;
            await sleep(Math.min(SESSION_STATE_POLL_MS, remainingMs));
        }

        throw new Error(`Timed out waiting for session ${sessionId.slice(0, 8)} to settle`);
    }

    private async _forceDeleteSession(sessionId: string, reason?: string, visited: Set<string> = new Set()): Promise<void> {
        if (visited.has(sessionId)) return;
        visited.add(sessionId);
        let session: { isSystem?: boolean; sessionKind?: string } | null = null;
        try {
            session = await this._catalog!.getSession(sessionId);
        } catch (err) {
            // Allow force-deleting a broken session whose sandbox binding is missing.
            if (isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING") {
                session = await this._catalog!.getSessionBasicForDelete(sessionId);
            } else {
                throw err;
            }
        }
        if (session?.isSystem) {
            throw systemSessionProtectedError("delete");
        }

        // Set terminal state in CMS before soft-delete so any last read picks it up
        await this._catalog!.updateSession(sessionId, {
            state: "failed",
            lastError: reason ?? "Deleted by management client",
            waitReason: null,
        }).catch(() => {});

        await this._catalog!.softDeleteSession(sessionId);

        if (session?.sessionKind === "workflow") {
            const wfStore = this._catalog!.workflowStore?.();
            if (wfStore) {
                const postChildren = await wfStore.listChildWorkflows(sessionId, { includeDeleted: false });
                const postBare = await wfStore.listBareChildWorkflowClaims(sessionId);
                for (const childId of [...postChildren.map(c => c.workflowSessionId), ...postBare]) {
                    const nested = await this._catalog!.getDescendantSessionIds(childId);
                    for (const nid of nested) {
                        if (!visited.has(nid)) await this._forceDeleteSession(nid, `Ancestor ${sessionId} deleted: ${reason ?? "Deleted by management client"}`, visited);
                    }
                    if (!visited.has(childId)) await this._forceDeleteSession(childId, `Ancestor ${sessionId} deleted: ${reason ?? "Deleted by management client"}`, visited);
                }
            }
        }

        if (this._factStore) {
            try {
                await this._factStore.deleteSessionFactsForSession(sessionId);
            } catch (err) {
                console.error(`[PilotSwarmManagementClient] session fact cleanup failed for ${sessionId}:`, err);
            }
        }

        try {
            await this._duroxideClient.deleteInstance(`session-${sessionId}`, true);
        } catch {}
    }

    private _getSystemAgentPlans(): SystemAgentSessionPlan[] {
        return resolveSystemAgentSessionPlans(this._systemAgents);
    }

    private _resolveSystemAgentPlan(agentIdOrSessionId: string): SystemAgentSessionPlan {
        const target = String(agentIdOrSessionId || "").trim();
        if (!target) throw new Error("System agent id or session id is required");
        const plans = this._getSystemAgentPlans();
        const plan = plans.find((candidate) =>
            candidate.agent.id === target ||
            candidate.agent.name === target ||
            candidate.sessionId === target ||
            `session-${candidate.sessionId}` === target);
        if (!plan) {
            throw Object.assign(
                new Error(
                    `System agent "${target}" is not known to this management client. ` +
                    `Configure pluginDirs/systemAgents so the client can recreate the system session.`,
                ),
                { code: "NOT_FOUND" },
            );
        }
        return plan;
    }

    private async _archiveSystemSessionForRestart(
        sessionId: string,
        state: "completed" | "cancelled" | "failed",
        reason: string,
    ): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            try {
                await this._catalog!.archiveSystemSessionForRestart(sessionId, state, state === "completed" ? null : reason);
                break;
            } catch (err) {
                // The end of the old turn can lock the same rows the other way round. The archive was rolled back, so it runs again.
                if ((err as { code?: unknown })?.code !== "40P01" || attempt === 5) throw err;
            }
        }

        if (this._factStore) {
            try {
                await this._factStore.deleteSessionFactsForSession(sessionId);
            } catch (err) {
                console.error(`[PilotSwarmManagementClient] system-session fact cleanup failed for ${sessionId}:`, err);
            }
        }
    }

    private async _deleteSystemOrchestrationInstance(sessionId: string): Promise<void> {
        try {
            await this._duroxideClient.deleteInstance(`session-${sessionId}`, true);
        } catch {}
    }

    private async _terminateSystemOrchestrationInstance(sessionId: string, reason: string, purpose: "restart" | "removal"): Promise<void> {
        const status = async (): Promise<string | undefined> => {
            try { return (await this._duroxideClient.getStatus(`session-${sessionId}`))?.status; } catch { return undefined; }
        };
        // A start that no worker has begun yet has no program that a delete finds. A cancel would stay in the queue and end the
        // next program, because it has the same id.
        if (purpose === "removal" || await status() !== "NotFound") {
            try {
                await this._duroxideClient.cancelInstance(`session-${sessionId}`, reason);
            } catch (err) {
                if (!isIgnorableCancelError(err)) throw err;
            }
            // A program that has ended gets no late result of its activities, so the next one does not find it. Without a
            // running worker nothing ends here, and the delete removes the cancel too.
            const until = Date.now() + SYSTEM_PROGRAM_END_TIMEOUT_MS;
            while (Date.now() < until && ["Running", "Pending"].includes(await status() ?? "")) await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await this._deleteSystemOrchestrationInstance(sessionId);
    }

    // ─── Session Listing ─────────────────────────────────────

    /**
     * List all sessions with merged CMS + orchestration state.
     * Returns a ready-to-render view model.
     *
     * **Optimized path**: reads entirely from CMS (single SQL query).
     * Live status is kept up-to-date by activity-level writeback in
     * the runTurn activity (session-proxy). For real-time status of a
     * single session, use getSession() which still hits duroxide.
     */
    async listSessions(placement?: { provider: string; subject: string } | null): Promise<PilotSwarmSessionView[]> {
        this._ensureStarted();

        // Single CMS query — no duroxide fan-out, ToolsSandbox joined in SQL
        const cmsSessions = await this._catalog!.listSessions(placement ?? null);
        this._seedNullSandboxCacheFromRows?.(cmsSessions);

        // Stage 2.2: an agent's test bench is never listed (test-bench.ts).
        return cmsSessions.filter(row => !isWorkflowTestBench(row)).map(sessionViewFromCmsRow);
    }

    /**
     * List one bounded page of sessions with merged CMS state.
     *
     * Uses CMS keyset pagination. For real-time status of a single session,
     * use getSession() which still reads duroxide runtime state.
     */
    async listSessionsPage(opts: ListSessionsPageOptions = {}): Promise<PilotSwarmSessionPage> {
        this._ensureStarted();

        const limit = clampInteger(opts.limit, DEFAULT_SESSION_PAGE_LIMIT, 1, MAX_SESSION_PAGE_LIMIT);
        const systemFilter = opts.systemFilter ?? "all";
        if (!new Set(["all", "only", "exclude"]).has(systemFilter)) {
            throw new Error("systemFilter must be one of: all, only, exclude");
        }
        const cursor = opts.cursor ?? null;
        let cursorUpdatedAt: Date | null = null;
        let cursorSessionId: string | null = null;

        if (cursor) {
            cursorUpdatedAt = new Date(cursor.updatedAt);
            assertValidDate(cursorUpdatedAt, "cursor.updatedAt");
            cursorSessionId = String(cursor.sessionId || "").trim();
            if (!cursorSessionId) throw new Error("cursor.sessionId must be a non-empty string");
        }

        let updatedAfterDate: Date | null = null;
        if (opts.updatedAfter != null) {
            updatedAfterDate = opts.updatedAfter instanceof Date
                ? opts.updatedAfter
                : new Date(opts.updatedAfter);
            assertValidDate(updatedAfterDate, "updatedAfter");
        }

        // the next cursor is the last row RETURNED, never a row left out of the page (a hidden
        // row's id or timestamp must not leave in it). visibility is applied BEFORE hasMore / the
        // cursor are decided. The catalog is read page by page, its own keyset kept internal, until
        // `limit + 1` shown rows are known or the catalog is exhausted, so a tail of only hidden rows
        // answers exactly like the end of the list; nothing shown is skipped or repeated. A keyset that
        // does not advance counts as exhausted. Stage 2.2: an agent's test bench is never listed (test-bench.ts).
        // Identity sessions: a viewer-scoped page never shows another identity's session (the
        // catalog's viewer predicate already leaves them out; this is the backstop).
        const viewer = opts.viewer ?? null;
        const viewerProvider = String(viewer?.provider ?? "").trim();
        const viewerSubject = String(viewer?.subject ?? "").trim();
        const shownToViewer = identityRowShownTo(viewerProvider, viewerSubject);
        const shown = (row: any) => !isWorkflowTestBench(row) && (!viewer || shownToViewer(row));
        const shownRows: any[] = [];
        let pageCursorUpdatedAt = cursorUpdatedAt;
        let pageCursorSessionId = cursorSessionId;
        scan: for (;;) {
            const rows = await this._catalog!.listSessionsPage({
                limit: limit + 1,
                cursorUpdatedAt: pageCursorUpdatedAt,
                cursorSessionId: pageCursorSessionId,
                includeDeleted: opts.includeDeleted,
                systemFilter,
                updatedAfter: updatedAfterDate,
                viewer,
                placement: opts.placement ?? null,
            });
            const pageRows = rows.slice(0, limit);
            const catalogHasMore = rows.length > limit;
            for (const row of pageRows) {
                if (!shown(row)) continue;
                shownRows.push(row);
                if (shownRows.length > limit) break scan;
            }
            const lastRaw = pageRows[pageRows.length - 1];
            if (!catalogHasMore || !lastRaw) break;
            const nextUpdatedAt: Date = lastRaw.updatedAt;
            if (pageCursorUpdatedAt && pageCursorSessionId === lastRaw.sessionId
                && pageCursorUpdatedAt.getTime() === nextUpdatedAt.getTime()) break; // no progress: stop
            pageCursorUpdatedAt = nextUpdatedAt;
            pageCursorSessionId = lastRaw.sessionId;
        }
        const hasMore = shownRows.length > limit;
        const visibleRows = shownRows.slice(0, limit);
        const last = visibleRows[visibleRows.length - 1];
        this._seedNullSandboxCacheFromRows?.(visibleRows);

        // Canvas summaries ride the list DTO so the portal can mark rows on
        // cold load without replaying events. Optional method, non-fatal:
        // a catalog without it (tests, older DBs) just ships no canvases.
        const canvasesById = await this._catalog!.listSessionCanvasesFor?.(visibleRows.map((r: any) => r.sessionId)).catch(() => null);
        // OF-S2-5: which of these sessions own a live Workflow Definition, in one read. Optional and non-fatal like the
        // canvases: a catalog without it, or a database without migration 0088, sends no flag.
        const definitionOwners = await this._catalog!.listWorkflowDefinitionOwnersFor?.(visibleRows.map((r: any) => r.sessionId)).catch(() => null);
        const sessions = visibleRows.map((row: any) => ({
            ...sessionViewFromCmsRow(row),
            ...(canvasesById?.get(row.sessionId)?.length ? { canvases: canvasesById.get(row.sessionId) } : {}),
            ...(definitionOwners instanceof Set ? { hasWorkflowDefinitions: definitionOwners.has(row.sessionId) } : {}),
        }));
        return {
            sessions,
            hasMore,
            ...(hasMore && last
                ? { nextCursor: { updatedAt: last.updatedAt.getTime(), sessionId: last.sessionId } }
                : {}),
        };
    }

    /** List sessions visible to a principal (non-paged viewer-scoped listing). */
    async listSessionsVisible(
        viewer: { provider: string; subject: string; systemVisible?: boolean },
        placement?: { provider: string; subject: string } | null,
    ): Promise<PilotSwarmSessionView[]> {
        this._ensureStarted();
        const rows = await this._catalog!.listSessionsVisible(viewer, placement ?? null);
        this._seedNullSandboxCacheFromRows?.(rows);
        // As listSessionsPage: each identity's current sharing policy decides; a no-sharing tree is its owner's only,
        // whatever grant or shared visibility it still stores.
        const shownToViewer = identityRowShownTo(String(viewer?.provider ?? "").trim(), String(viewer?.subject ?? "").trim());
        return rows.filter(row => !isWorkflowTestBench(row) && shownToViewer(row)).map(sessionViewFromCmsRow);
    }

    /** Member directory for share autocomplete (excludes synthetic principals). */
    async listKnownUsers(opts?: { limit?: number }): Promise<KnownUserInfo[]> {
        this._ensureStarted();
        return this._catalog!.listKnownUsers(opts);
    }

    // ─── Session sharing / access (security model) ────────────

    /** Access snapshot for the enforcement predicate (null = missing/deleted session). */
    /**
     * What a session's bound identity declares it may use (policy.features), resolved by its stored name and provider pin;
     * the most restrictive policy when it does not resolve, the catalog cannot report it, or the read fails.
     */
    async getSessionIdentityFeatures(sessionId: string): Promise<import("./identity-registry.js").IdentityFeatures> {
        return catalogSessionFeatures(this._catalog as any, sessionId);
    }

    async getSessionAccess(sessionId: string, viewer: { provider: string; subject: string }): Promise<SessionAccessSnapshot | null> {
        this._ensureStarted();
        const snap = await this._catalog!.getSessionAccess(sessionId, viewer);
        if (snap?.toolsSandboxKind === "null") {
            this._noteKnownNullSandboxSession?.(sessionId, snap.lifetimeId);
        } else if (snap?.toolsSandboxKind) {
            this._knownNullSandboxSessions?.delete(sessionId);
        }
        return snap;
    }

    /**
     * Identity sessions: the identity binding of one session (null = missing/deleted).
     * Throws when the catalog cannot report identities, so callers fail closed.
     */
    async getSessionIdentity(sessionId: string): Promise<SessionIdentity | null> {
        this._ensureStarted();
        if (typeof this._catalog!.getSessionIdentity !== "function") {
            throw new Error("Session identity lookup is unavailable on this catalog.");
        }
        return this._catalog!.getSessionIdentity(sessionId);
    }

    /** Identity sessions: the token store, or a fail-closed error when the catalog has none. */
    private _identityTokenStore() {
        this._ensureStarted();
        if (typeof this._catalog!.identityTokenStore !== "function") {
            throw new Error("Identity token store is unavailable on this catalog.");
        }
        return this._catalog!.identityTokenStore();
    }

    /** Identity sessions: one token approval request (null = unknown). */
    async getIdentityTokenRequest(requestId: string) {
        return this._identityTokenStore().getRequest(requestId);
    }

    /** Identity sessions: answer a pending approval request with a sealed handoff (approved) or a denial. */
    async writeIdentityTokenHandoff(input: Parameters<IdentityTokenStore["writeHandoff"]>[0]) {
        await this._identityTokenStore().writeHandoff(input);
        return { ok: true };
    }

    /** Identity sessions: the owner's live stored-token rows, one per tree and resource. Never returns token material. */
    async listOwnerIdentityTokens(input: { owner: { provider: string; subject: string } }) {
        return this._identityTokenStore().listOwnerTokens(input.owner);
    }

    /** Identity sessions: the owner's pending token requests from every tree they own (the approval queue). Never returns token material. */
    async listOwnerIdentityTokenRequests(input: { owner: { provider: string; subject: string } }) {
        return this._identityTokenStore().listOwnerPendingRequests(input.owner);
    }

    /** Identity sessions: the owner's sessions waiting on their approval (an unanswered request expired). Ids, resource and time only. */
    async listOwnerIdentityTokenWaiting(input: { owner: { provider: string; subject: string } }) {
        const store = this._identityTokenStore();
        return typeof store.listOwnerWaiting === "function" ? store.listOwnerWaiting(input.owner) : [];
    }

    /** Identity sessions: the owner's wake clears one session's waiting flag. True when a flag was removed. */
    async clearIdentityTokenWaiting(input: { sessionId: string; owner: { provider: string; subject: string } }) {
        const store = this._identityTokenStore();
        return typeof store.clearWaiting === "function" ? store.clearWaiting(input.sessionId, { owner: input.owner }) : false;
    }

    /**
     * Identity sessions: the owner's revoke marker for one tree (rootSessionId) or all of them (null). Takes effect
     * at once, also on trees with no stored token: nothing made before it is released, approved or used again.
     * Deletes nothing; sweepRevokedIdentityTokens removes the rows later.
     */
    async revokeIdentityTokens(input: { owner: { provider: string; subject: string }; rootSessionId?: string | null }) {
        return this._identityTokenStore().markRevoked(input.owner, { rootSessionId: input.rootSessionId ?? undefined });
    }

    /** Identity sessions: remove the owner's rows that a revoke refused. Idempotent. */
    async sweepRevokedIdentityTokens(input: { owner: { provider: string; subject: string } }) {
        return this._identityTokenStore().sweepRevoked(input.owner);
    }

    /** Identity sessions: the owner's last revoke — "none", "revoking" (sweep pending) or "revoked". */
    async getOwnerIdentityTokenRevokeStatus(input: { owner: { provider: string; subject: string } }) {
        return this._identityTokenStore().getRevokeStatus(input.owner);
    }

    /** Cancel of a session in an identity tree: bump the tree's token generation. Best effort; never blocks the cancel. */
    private async _revokeIdentityTokensForCancel(sessionId: string): Promise<void> {
        try {
            if (typeof this._catalog!.getSessionIdentity !== "function" || typeof this._catalog!.identityTokenStore !== "function") return;
            const identity = await this._catalog!.getSessionIdentity(sessionId);
            if (identity?.mode !== "user") return;
            await this._catalog!.identityTokenStore().bumpGeneration(identity.rootSessionId || sessionId);
        } catch {
            /* the cancel still proceeds; the handoff deadline bounds anything left */
        }
    }

    /**
     * The identities `principal` may bind a new session to, filtered by the sealed bind rule before anything else is
     * evaluated: { identities: [{ id, label, default, description? }] }, default first. Display only; every create checks again. A
     * registry or rule failure throws the fixed IDENTITY_BIND_CHECK_UNAVAILABLE (503), never a partial list.
     * `principal` must come from authenticated ingress, never from a request.
     */
    async listBindableIdentities(principal?: IdentityBindPrincipal | null, ctx?: { surface?: IdentityBindContext["surface"] }): Promise<ListBindableIdentitiesResult> {
        // REQ16: a direct-store caller is no signed-in person, so an owner-bound identity is never offered here (discoveryContext).
        return identityRegistry().listBindable(principal ?? null, discoveryContext(ctx?.surface ?? "sdk", false));
    }

    /** Identity sessions: identity bindings of many sessions (missing ids are absent from the map). */
    async getSessionIdentities(sessionIds: string[], opts?: { includeDeleted?: boolean }): Promise<Map<string, SessionIdentity>> {
        this._ensureStarted();
        if (typeof this._catalog!.getSessionIdentities !== "function") {
            throw new Error("Session identity lookup is unavailable on this catalog.");
        }
        return this._catalog!.getSessionIdentities(sessionIds, opts);
    }

    /**
     * Identity sessions: refuse any queue or lifecycle
     * effect on an identity session unless `access` names its owner or a
     * session of its own tree. Sender attribution is not authorization.
     */
    private async _assertIdentityContact(sessionId: string, access: IdentityAccess | null | undefined, action: string, opts?: { sharedWrite?: boolean }): Promise<void> {
        await checkSessionInteraction(this._catalog as any, { access }, sessionId, { action, ...opts });
    }

    /** Set the sharing level on the ROOT of the given session's tree. */
    async setSessionVisibility(
        sessionId: string,
        visibility: SessionVisibility,
        auditActor?: SessionShareAuditActor | null,
    ): Promise<void> {
        this._ensureStarted();
        // PgSessionCatalog enforces the shared-sandbox write refusal inside the single
        // setSessionVisibility SQL statement (0 extra queries). Fall back to service check for mock stores.
        if (!(this._catalog as any)?.handlesToolsSandboxShareInSql) {
            await this._requireToolsSandboxService().assertSessionShareAllowed(sessionId, { visibility });
        }
        try {
            await this._catalog!.setSessionVisibility(sessionId, visibility, auditActor);
        } catch (error) {
            if (isSystemSessionSharingRefusal(error)) throw systemSessionSharingError();
            throw error;
        }
    }

    /** Grant (or update) a targeted share on the session's tree root. */
    async grantSessionShare(
        sessionId: string,
        grantee: { provider: string; subject: string; email?: string | null; displayName?: string | null },
        access: "read" | "write",
        grantedBy?: { provider: string; subject: string } | null,
        auditActor?: SessionShareAuditActor | null,
    ): Promise<void> {
        this._ensureStarted();
        // PgSessionCatalog enforces the shared-sandbox write-share refusal inside the single
        // grantSessionShare SQL statement (0 extra queries). Fall back to service check for mock stores.
        if (!(this._catalog as any)?.handlesToolsSandboxShareInSql) {
            await this._requireToolsSandboxService().assertSessionShareAllowed(sessionId, { grantAccess: access });
        }
        try {
            await this._catalog!.grantSessionShare(
                sessionId,
                {
                    provider: grantee.provider,
                    subject: grantee.subject,
                    email: grantee.email ?? null,
                    displayName: grantee.displayName ?? null,
                },
                access,
                grantedBy ? { provider: grantedBy.provider, subject: grantedBy.subject, email: null, displayName: null } : null,
                auditActor,
            );
        } catch (error) {
            if (isSystemSessionSharingRefusal(error)) throw systemSessionSharingError();
            throw error;
        }
    }

    /** Revoke a targeted share on the session's tree root. */
    async revokeSessionShare(sessionId: string, grantee: { provider: string; subject: string }): Promise<void> {
        this._ensureStarted();
        await this._catalog!.revokeSessionShare(sessionId, grantee);
    }

    /** List targeted shares on the session's tree root. */
    async listSessionShares(sessionId: string): Promise<SessionShareInfo[]> {
        this._ensureStarted();
        return this._catalog!.listSessionShares(sessionId);
    }

    /** Append one authz audit record (fire-and-forget friendly; errors surface to the caller). */
    async recordAuthzAudit(entry: {
        actor?: { provider?: string | null; subject?: string | null; display?: string | null } | null;
        action: string;
        sessionId?: string | null;
        target?: string | null;
        decision: string;
        reason?: string | null;
        details?: Record<string, unknown> | null;
    }): Promise<void> {
        this._ensureStarted();
        await this._catalog!.recordAuthzAudit(entry);
    }

    /** Read authz audit records, newest first (optionally scoped to one session). */
    async listAuthzAudit(opts?: { limit?: number; sessionId?: string | null }): Promise<AuthzAuditEntry[]> {
        this._ensureStarted();
        return this._catalog!.listAuthzAudit(opts);
    }

    /**
     * Record the authorization role observed for a principal at sign-in.
     *
     * DIRECT MODE ONLY, and deliberately not a Web API route: a caller able
     * to write its own role would hold a privilege-escalation primitive. The
     * only legitimate writer is the portal process itself, which has just
     * validated the token the role came from. Same posture as
     * `recordAuthzAudit`.
     *
     * Returns the normalized role that was stored (`null` when the input was
     * absent or outside the known vocabulary).
     */
    async recordUserRole(principal: UserPrincipal, role: string | null): Promise<UserRoleValue | null> {
        this._ensureStarted();
        return this._catalog!.setUserRole(principal, role);
    }

    /**
     * Read the last-observed authorization role for a principal. `null` role
     * means no privilege, whether the principal is unknown or simply has no
     * role recorded.
     */
    async getUserRole(principal: UserPrincipal): Promise<UserRoleInfo> {
        this._ensureStarted();
        return this._catalog!.getUserRole(principal);
    }

    /**
     * Get a single session view by ID.
     */
    async getSession(sessionId: string, placement?: { provider: string; subject: string } | null): Promise<PilotSwarmSessionView | null> {
        this._ensureStarted();
        const row = await this._catalog!.getSession(sessionId, placement ?? null);
        if (!row) return null;

        const orchId = `session-${sessionId}`;
        let orchStatus = "Unknown";
        let orchestrationVersion: string | undefined;
        let createdAt = row.createdAt.getTime();
        let customStatus: any = {};
        let statusVersion = 0;
        let latestResponse: SessionResponsePayload | null = null;

        const [infoResult, statusResult] = await Promise.allSettled([
            this._duroxideClient.getInstanceInfo(orchId),
            this._duroxideClient.getStatus(orchId),
        ]);

        if (infoResult.status === "fulfilled") {
            const info = infoResult.value;
            orchStatus = info?.status || "Unknown";
            if (typeof info?.orchestrationVersion === "string" && info.orchestrationVersion.trim()) {
                orchestrationVersion = info.orchestrationVersion;
            }
        }

        if (statusResult.status === "fulfilled") {
            const status = statusResult.value;
            statusVersion = status?.customStatusVersion || 0;
            if (status?.customStatus) {
                try {
                    customStatus = typeof status.customStatus === "string"
                        ? JSON.parse(status.customStatus)
                        : status.customStatus;
                } catch {}
            }
            if (customStatus?.responseVersion) {
                latestResponse = await this._readJsonValue<SessionResponsePayload>(sessionId, RESPONSE_LATEST_KEY);
            }
        }

        const terminalOrchestration = isTerminalOrchestrationStatus(orchStatus);
        const rawCronActive = customStatus.cronActive === true;
        const rawCronInterval = typeof customStatus.cronInterval === "number" ? customStatus.cronInterval : undefined;
        const cronActive = terminalOrchestration ? false : rawCronActive;
        const cronInterval = terminalOrchestration ? undefined : rawCronInterval;
        const cronKind = cronActive && (customStatus.cronKind === "wall-clock" || customStatus.cronKind === "interval")
            ? customStatus.cronKind
            : undefined;
        const cronNextFireAt = cronActive && typeof customStatus.cronNextFireAt === "number"
            ? customStatus.cronNextFireAt
            : undefined;
        const cronTimezone = cronActive && typeof customStatus.cronTimezone === "string"
            ? customStatus.cronTimezone
            : undefined;
        const cronMaxFires = cronActive && typeof customStatus.cronMaxFires === "number"
            ? customStatus.cronMaxFires
            : undefined;
        const cronFiresCompleted = cronActive && typeof customStatus.cronFiresCompleted === "number"
            ? customStatus.cronFiresCompleted
            : undefined;
        const normalizedCustomStatus = {
            ...customStatus,
            cronActive,
            cronInterval,
            cronKind,
            cronNextFireAt,
            cronTimezone,
            cronMaxFires,
            cronFiresCompleted,
            contextUsage: customStatus?.contextUsage,
        };
        const normalizedContextUsage = terminalOrchestration
            ? stripRunningCompaction(normalizedCustomStatus.contextUsage as SessionContextUsage | undefined)
            : cloneContextUsage(normalizedCustomStatus.contextUsage as SessionContextUsage | undefined);
        normalizedCustomStatus.contextUsage = normalizedContextUsage;
        const liveStatus = deriveStatusFromCmsAndRuntime({
            row,
            customStatus: normalizedCustomStatus,
            latestResponse,
            orchestrationStatus: orchStatus,
        });

        // The session's kind too (review R2-RT-2): a workflow's run end is never written over by this read.
        const terminalStatusInput = {
            sessionKind: row.sessionKind,
            parentSessionId: row.parentSessionId,
            isSystem: row.isSystem,
            rowState: row.state,
            status: normalizedCustomStatus?.status,
            orchestrationStatus: orchStatus,
            cronActive,
            cronInterval,
            turnResultType: normalizedCustomStatus?.turnResult?.type,
            latestResponseType: latestResponse?.type,
        };

        const existingLastError = typeof row.lastError === "string" && row.lastError.trim()
            ? row.lastError.trim()
            : null;
        const preserveRetiredLastError = Boolean(
            existingLastError
            && (
                existingLastError.includes(ORCHESTRATION_VERSION_RETIRED_CODE)
                || existingLastError.includes("retired orchestration version")
                || existingLastError.includes(DURABLE_SESSION_LEGACY_ARCHIVE_BRANCH)
            ),
        );

        if (shouldSyncCompletedStatus(terminalStatusInput)) {
            await this._catalog!.updateSession(sessionId, {
                state: "completed",
                lastError: null,
                waitReason: null,
            }).catch(() => {});
        } else if (shouldSyncFailedStatus(terminalStatusInput)) {
            const failureMessage = preserveRetiredLastError
                ? existingLastError
                : (typeof customStatus?.error === "string" && customStatus.error.trim())
                    ? customStatus.error.trim()
                    : existingLastError;
            await this._catalog!.updateSession(sessionId, {
                state: "failed",
                waitReason: null,
                ...(failureMessage ? { lastError: failureMessage } : {}),
            }).catch(() => {});
        } else if (shouldRecordWorkflowControllerFailed(terminalStatusInput)) {
            // Re-check R2-RT2-RC1: a workflow's row is never written from this read's snapshot; the workflow store records a
            // failed controller only while, under its lock, the row and the workflow's live run still say the run has not
            // ended (R2-RC2-RT2-1).
            const message = typeof customStatus?.error === "string" && customStatus.error.trim() ? customStatus.error.trim() : null;
            const store = this._catalog?.workflowStore?.() ?? null;
            await store?.recordControllerFailed({ workflowSessionId: sessionId, message }).catch(() => {});
        } else {
            const recoveredState = resolveStaleRunningRowRecovery({
                rowState: row.state,
                status: customStatus?.status,
                orchestrationStatus: orchStatus,
                sessionKind: row.sessionKind,
            });
            if (recoveredState) {
                await this._catalog!.updateSession(sessionId, {
                    state: recoveredState,
                    lastError: null,
                    ...(recoveredState === "waiting" || recoveredState === "input_required"
                        ? {}
                        : { waitReason: null }),
                }).catch(() => {});
            }
        }

        const effectiveError = (liveStatus === "error" || liveStatus === "failed")
            ? (preserveRetiredLastError ? existingLastError! : (customStatus.error ?? row.lastError ?? undefined))
            : undefined;

        // Fail closed on missing or unreadable sandbox bindings (never swallow errors or render Worker).
        const toolsSandboxView: SessionToolsSandboxView | undefined = row.toolsSandbox
            ?? (this._toolsSandboxService ? await this._toolsSandboxService.getSessionToolsSandbox(sessionId) : undefined);
        // Seed the per-lifetime Worker cache from the row getSession already read.
        if (row.toolsSandboxKind === "null" || toolsSandboxView?.kind === "null") {
            this._noteKnownNullSandboxSession?.(row.sessionId, row.lifetimeId);
        } else if (row.toolsSandboxKind) {
            this._knownNullSandboxSessions?.delete(row.sessionId);
        }

        return {
            sessionId: row.sessionId,
            sessionKind: row.sessionKind ?? "agent",
            title: row.title ?? undefined,
            agentId: row.agentId ?? undefined,
            splash: row.splash ?? undefined,
            splashMobile: row.splashMobile ?? undefined,
            owner: row.owner ?? undefined,
            identityMode: row.identityMode === "user" ? "user" : "default",
            ...boundIdentityFields(row),
            status: liveStatus,
            orchestrationStatus: orchStatus,
            orchestrationVersion,
            createdAt,
            updatedAt: row.updatedAt?.getTime(),
            iterations: customStatus.iteration ?? row.currentIteration ?? 0,
            parentSessionId: row.parentSessionId ?? undefined,
            viewerGroupId: row.groupId ?? undefined,
            isSystem: row.isSystem || undefined,
            model: row.model ?? undefined,
            reasoningEffort: row.reasoningEffort ?? undefined,
            contextTier: row.contextTier ?? undefined,
            shortSummary: row.shortSummary ?? undefined,
            summaryState: row.summaryState ?? undefined,
            summaryUpdatedAt: row.summaryUpdatedAt?.getTime(),
            error: effectiveError,
            waitReason: normalizedCustomStatus.waitReason,
            waitKind: liveStatus === "waiting" ? normalizedCustomStatus.waitKind : undefined,
            signalWait: liveStatus === "waiting" ? (normalizedCustomStatus.signalWait ?? null) : null,
            cronActive,
            cronInterval,
            cronKind,
            cronNextFireAt,
            cronTimezone,
            cronMaxFires,
            cronFiresCompleted,
            cronReason: cronActive && typeof normalizedCustomStatus.cronReason === "string"
                ? normalizedCustomStatus.cronReason
                : undefined,
            pendingQuestion: resolvePendingQuestion(liveStatus, normalizedCustomStatus, latestResponse),
            result: normalizedCustomStatus.turnResult?.type === "completed"
                ? normalizedCustomStatus.turnResult.content
                : latestResponse?.type === "completed"
                    ? latestResponse.content
                    : undefined,
            contextUsage: normalizedContextUsage,
            statusVersion,
            activeTurnIndex: typeof row.activeTurnIndex === "number" ? row.activeTurnIndex : null,
            turnHigh: typeof row.turnHigh === "number" ? row.turnHigh : null,
            acceptsTurnControl: acceptsTurnControl(row),
            ...(toolsSandboxView ? { toolsSandbox: toolsSandboxView } : {}),
        };
    }

    // ─── Child Contracts / Outcomes ────────────────────────

    async getChildOutcome(childSessionId: string): Promise<ChildOutcomeRow | null> {
        this._ensureStarted();
        return this._catalog!.getChildOutcome(childSessionId);
    }

    async listChildOutcomes(parentSessionId: string): Promise<ChildOutcomeRow[]> {
        this._ensureStarted();
        return this._catalog!.listChildOutcomes(parentSessionId);
    }

    // ─── Session Groups ─────────────────────────────────────

    async createSessionGroup(input: {
        groupId?: string;
        title: string;
        description?: string | null;
        owner?: SessionOwnerInfo | null;
        metadata?: Record<string, unknown>;
    }): Promise<SessionGroupRow> {
        this._ensureStarted();
        const groupId = input.groupId ?? crypto.randomUUID();
        // Direct-mode callers (MCP direct, tests) carry no auth principal, so
        // default the owner to the local principal — an ownerless group can
        // never receive placements (the composite FK rejects them), which
        // would make create-then-place fail. Web callers always pass owner.
        await this._catalog!.createSessionGroup({
            groupId,
            title: input.title,
            description: input.description ?? null,
            owner: input.owner ?? { ...LOCAL_DEFAULT_USER_PRINCIPAL },
            metadata: input.metadata ?? {},
        });
        const created = (await this._catalog!.listSessionGroups()).find((group) => group.groupId === groupId);
        if (!created) throw new Error(`Session group ${groupId} was not created.`);
        return created;
    }

    async listSessionGroups(viewer?: PlacementViewer | null): Promise<SessionGroupRow[]> {
        this._ensureStarted();
        return this._catalog!.listSessionGroups(viewer ?? null);
    }

    async listGroupSessions(groupId: string, placement?: { provider: string; subject: string } | null): Promise<PilotSwarmSessionView[]> {
        this._ensureStarted();
        const rows = await this._catalog!.listGroupSessions(groupId, placement ?? null);
        this._seedNullSandboxCacheFromRows?.(rows);
        // Security round 5, finding 5: members are shown under the same rule as a scoped page (the catalog's listing
        // already applies it; this is the backstop). Without a placement viewer the catalog lists none.
        const shown = identityRowShownTo(String(placement?.provider ?? "").trim(), String(placement?.subject ?? "").trim());
        return rows.filter((row: any) => !placement || shown(row)).map(sessionViewFromCmsRow);
    }

    async updateSessionGroup(groupId: string, patch: { title?: string; description?: string | null; metadataPatch?: Record<string, unknown> }): Promise<SessionGroupRow> {
        this._ensureStarted();
        await this._catalog!.updateSessionGroup(groupId, patch);
        const updated = (await this._catalog!.listSessionGroups()).find((group) => group.groupId === groupId);
        if (!updated) throw new Error(`Session group ${groupId} was not found.`);
        return updated;
    }

    /**
     * Upsert (or delete, when groupId is null) the viewer's private placement
     * for each distinct session tree root. Requires read access per session;
     * the target group must be owned by the viewer. Never touches shared
     * session data.
     */
    async placeSessionsInGroup(
        viewer: PlacementViewer,
        sessionIds: string[],
        groupId: string | null,
    ): Promise<SessionPlacementResult[]> {
        this._ensureStarted();
        const uniqueIds = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id || "").trim()).filter(Boolean)));
        const normalizedGroupId = groupId == null ? null : String(groupId || "").trim() || null;
        return this._catalog!.placeSessionsInGroup(viewer, uniqueIds, normalizedGroupId);
    }

    /**
     * Deprecated alias of placeSessionsInGroup for direct-mode callers that
     * carry no viewer: places for the target group's owner, or (when
     * ungrouping) clears each session owner's own placement.
     */
    async moveSessionsToGroup(groupId: string | null, sessionIds: string[]): Promise<void> {
        this._ensureStarted();
        const normalizedGroupId = groupId == null ? null : String(groupId || "").trim();
        const uniqueIds = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id || "").trim()).filter(Boolean)));

        if (normalizedGroupId) {
            const targetGroup = (await this._catalog!.listSessionGroups()).find((candidate) => candidate.groupId === normalizedGroupId) ?? null;
            if (!targetGroup) throw new Error(`Session group ${normalizedGroupId} was not found.`);
            if (!targetGroup.owner?.provider || !targetGroup.owner?.subject) {
                throw new Error(`Session group ${normalizedGroupId} has no owner to place sessions for.`);
            }
            await this.placeSessionsInGroup(
                { provider: targetGroup.owner.provider, subject: targetGroup.owner.subject, isAdmin: true },
                uniqueIds,
                normalizedGroupId,
            );
            return;
        }

        for (const sessionId of uniqueIds) {
            const session = await this._catalog!.getSession(sessionId);
            if (!session || session.isSystem) continue;
            if (!session.owner?.provider || !session.owner?.subject) continue;
            await this.placeSessionsInGroup(
                { provider: session.owner.provider, subject: session.owner.subject, isAdmin: true },
                [sessionId],
                null,
            );
        }
    }

    async assignSessionsToGroup(groupId: string, sessionIds: string[]): Promise<void> {
        await this.moveSessionsToGroup(groupId, sessionIds);
    }

    async completeSessionGroup(groupId: string, options?: { reason?: string }): Promise<void> {
        this._ensureStarted();
        void groupId;
        void options;
        throw new Error("Session groups are containers only; complete sessions individually.");
    }

    async cancelSessionGroup(groupId: string, reason?: string): Promise<void> {
        this._ensureStarted();
        void groupId;
        void reason;
        throw new Error("Session groups are containers only; cancel sessions individually.");
    }

    async deleteSessionGroup(groupId: string, reason?: string): Promise<void> {
        this._ensureStarted();
        void reason;
        const deleted = await this._catalog!.deleteSessionGroup(groupId);
        if (!deleted) {
            throw new Error(`Session group ${groupId} was not found.`);
        }
    }

    // ─── Session Actions ─────────────────────────────────────

    /**
     * Complete a session: send it the done command, which its children get
     * too (a Workflow child's active run is cancelled). Refuses a system
     * session (409 SYSTEM_SESSION_PROTECTED). With wait: false, return once
     * the command is sent, without waiting for the session to finish.
     */
    async completeSession(sessionId: string, reason?: string, options: { wait?: boolean; identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "completeSession");
        const session = await this.getSession(sessionId);
        if (!session) return;
        if (session.isSystem) {
            throw systemSessionProtectedError("complete");
        }
        if (session.status === "completed") return;
        if (session.status === "cancelled" || session.status === "failed") return;
        // Owner 2026-11-11T05:25Z: completing a session completes its children, whether or not they are active. Its done
        // cascades to them; a Workflow child's active run is cancelled ("Parent session completing").

        const doneReason = reason ?? "Completed by management client";
        await this._sendLifecycleCommand(sessionId, {
            cmd: "done",
            id: buildLifecycleCommandId("done"),
            args: { reason: doneReason },
        }, options.identityAccess);
        if (options.wait === false) return;

        await this._waitForSession(
            sessionId,
            (current) => current != null && (current.status === "completed" || current.status === "failed" || current.status === "cancelled"),
            SESSION_COMMAND_SETTLE_TIMEOUT_MS,
        );
    }

    /**
     * Rename a session. Updates the title in CMS. A named agent session keeps
     * its agent-name prefix; pass the agent's catalog title in
     * `options.agentTitles` so a custom display title is recognized as one.
     */
    async renameSession(sessionId: string, title: string, options: { agentTitles?: readonly string[]; identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "renameSession");
        const session = await this._catalog!.getSession(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId.slice(0, 8)} was not found.`);
        }
        if (session.isSystem) {
            throw systemSessionProtectedError("rename");
        }

        const storedTitle = buildStoredSessionTitle(session, title, options.agentTitles ?? []);
        if (!storedTitle) {
            throw new Error("Title cannot be empty");
        }

        await this._catalog!.updateSession(sessionId, {
            title: storedTitle,
            titleLocked: true,
        });
    }

    /**
     * Cancel a session's orchestration.
     * Refuses to cancel system sessions.
     */
    async cancelSession(sessionId: string, reason?: string, options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "cancelSession");
        const session = await this.getSession(sessionId);
        if (!session) return;
        if (session.isSystem) {
            throw systemSessionProtectedError("cancel");
        }
        if (session.status === "cancelled" || session.status === "failed" || session.status === "completed") {
            return;
        }

        const cancelReason = reason ?? "Cancelled by management client";
        await this._revokeIdentityTokensForCancel(sessionId);
        await this._sendLifecycleCommand(sessionId, {
            cmd: "cancel",
            id: buildLifecycleCommandId("cancel"),
            args: { reason: cancelReason },
        }, options.identityAccess);

        await this._waitForSession(
            sessionId,
            (current) => current != null && (current.status === "cancelled" || current.status === "failed" || current.status === "completed"),
            SESSION_COMMAND_SETTLE_TIMEOUT_MS,
        );
    }

    /**
     * Delete a session: cancel orchestration + soft-delete from CMS.
     * Refuses to delete system sessions.
     */
    async deleteSession(sessionId: string, reason?: string, options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "deleteSession");
        this._knownNullSandboxSessions?.delete(sessionId);
        this._invalidateSandboxDescribeCache({ sessionId });
        let session: PilotSwarmSessionView | null = null;
        let fallbackBasic: { sessionId: string; state: string; isSystem: boolean; deletedAt: Date | null; orchestrationId: string | null } | null = null;
        try {
            session = await this.getSession(sessionId);
        } catch (err) {
            // Allow deleting a broken session whose sandbox binding is missing.
            if (isToolsSandboxError(err) && err.code === "SANDBOX_BINDING_MISSING" && this._catalog) {
                fallbackBasic = await this._catalog.getSessionBasicForDelete(sessionId);
                if (!fallbackBasic) return;
            } else {
                throw err;
            }
        }
        if (!session && !fallbackBasic) return;
        const isSystem = session ? session.isSystem : Boolean(fallbackBasic?.isSystem);
        if (isSystem) {
            throw systemSessionProtectedError("delete");
        }
        const deleteReason = reason ?? "Deleted by management client";
        const orchVersion = await this._readOrchestrationVersion(`session-${sessionId}`);
        const isRetiredOrchestration = isRetiredSessionOrchestrationVersion(orchVersion);
        const sessionStatus = session ? session.status : (fallbackBasic?.state ?? "pending");
        const orchStatus = session ? session.orchestrationStatus : null;

        if (
            isRetiredOrchestration
            || sessionStatus === "pending"
            || orchStatus === "Unknown"
            || orchStatus == null
            || sessionStatus === "completed"
            || sessionStatus === "failed"
            || sessionStatus === "cancelled"
            || isTerminalOrchestrationStatus(orchStatus)
        ) {
            // Terminal fast path: there is no live orchestration to run the
            // descendant cascade (the delete command handler), so cascade
            // here. Enumerate BEFORE deleting the target — the descendant
            // walk skips soft-deleted rows, so deleting the target first
            // would orphan its subtree.
            let descendants: string[] = [];
            try {
                descendants = await this._catalog!.getDescendantSessionIds(sessionId);
            } catch (err) {
                console.error(`[PilotSwarmManagementClient] descendant enumeration failed for ${sessionId}:`, err);
            }
            const visited = new Set<string>();
            for (const descendantId of descendants) {
                try {
                    await this._forceDeleteSession(descendantId, `Ancestor ${sessionId} deleted: ${deleteReason}`, visited);
                } catch (err) {
                    // Non-fatal (e.g. a system/service descendant): keep
                    // going so one refusal doesn't strand its siblings.
                    console.error(`[PilotSwarmManagementClient] failed to delete descendant ${descendantId} of ${sessionId}:`, err);
                }
            }
            await this._forceDeleteSession(sessionId, deleteReason, visited);
            return;
        }

        await this._sendLifecycleCommand(sessionId, {
            cmd: "delete",
            id: buildLifecycleCommandId("delete"),
            args: { reason: deleteReason },
        }, options.identityAccess);

        await this._waitForSession(
            sessionId,
            (current) => current == null,
            SESSION_COMMAND_SETTLE_TIMEOUT_MS,
        );
    }

    /**
     * Switch a session's model (and optionally reasoning effort) at the next
     * turn boundary. Applies via the durable set_model command; never affects an
     * in-flight turn. Allowed for system sessions too.
     */
    async setSessionModel(
        sessionId: string,
        model: string,
        opts?: { reasoningEffort?: ReasoningEffort | null; contextTier?: ContextTier | null; source?: string; identityAccess?: IdentityAccess },
    ): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "setSessionModel");
        const trimmed = String(model || "").trim();
        if (!trimmed) throw new Error("setSessionModel requires a model id");
        const session = await this.getSession(sessionId).catch(() => null);
        if (!session) throw new Error(`Session ${sessionId.slice(0, 8)} was not found`);
        const store = this._requireProviders();
        if (!this._modelProviders) throw new Error("Provider type catalog is unavailable");
        const actor = session.owner
            ? await store.lookupUserId(session.owner)
            : null;
        const credentials = await store.allCredentials();
        let selection;
        try {
            selection = resolveRuntimeModelSelection(this._modelProviders, credentials, {
                requestedModel: trimmed,
                requestedReasoning: opts?.reasoningEffort,
                requestedContext: opts?.contextTier,
                eligible: session.isSystem
                    ? (provider) => provider.class === "shared" || provider.systemUseEnabled === true
                    : (provider) => provider.class === "shared" || (actor !== null && provider.ownerUserId === actor),
            });
        } catch (error: any) {
            if (error?.code === "MODEL_AMBIGUOUS") throw error;
            if (error?.code === "MODEL_UNRESOLVED") {
                throw Object.assign(
                    new Error(`Unknown model: ${trimmed}. ${error.message}`),
                    { code: "MODEL_UNRESOLVED" },
                );
            }
            throw new Error(`Unknown model: ${trimmed}. ${error?.message || String(error)}`);
        }
        const credential = credentials.find((provider) => provider.name === selection.provider)!;
        const modelName = selection.model.slice(selection.model.indexOf(":") + 1);
        const match = this._providerTypeModels(credential.typeId)
            .find((candidate) => candidate.modelName === modelName);
        if (!match) throw new Error(`Unknown model: ${selection.model}`);
        const resolvedModel = selection.model;
        // One catalog read supplies the source, effort and tier together. A
        // provider delete moved this session's catalog row only (CMS 0111): the
        // orchestration still holds the deleted model's effort and tier and
        // keeps them for an omitted value, so a moved session sends this row's.
        const catalogRow = await this._catalog!.getSession(sessionId);
        if (!catalogRow) throw new Error(`Session ${sessionId.slice(0, 8)} was not found`);
        const sendsCatalogSettings = catalogRow.modelResolutionSource === PROVIDER_REMOVED_MODEL_SOURCE;
        const currentEffort = (catalogRow.reasoningEffort ?? null) as ReasoningEffort | null;
        const currentTier = (catalogRow.contextTier ?? null) as ContextTier | null;
        // Preserve a compatible current effort when the caller omits it.
        // Runtime 1.0.112 rejects an inherited value the target model does not
        // support, so clear or retarget only that incompatible case. Never inject
        // a descriptor default into an otherwise compatible session.
        const hasExplicitEffort = !!opts && "reasoningEffort" in opts;
        const supportedEfforts = match.supportedReasoningEfforts ?? [];
        const currentEffortIsUnsupported = !hasExplicitEffort && currentEffort != null
            && !supportedEfforts.includes(currentEffort);
        const writesReasoningEffort = hasExplicitEffort || currentEffortIsUnsupported || sendsCatalogSettings;
        const nextReasoningEffort: ReasoningEffort | null | undefined = hasExplicitEffort
            ? (opts!.reasoningEffort ?? null)
            : currentEffortIsUnsupported ? selection.reasoning as ReasoningEffort | null
                : sendsCatalogSettings ? currentEffort : undefined;
        if (nextReasoningEffort && !supportedEfforts.includes(nextReasoningEffort)) {
            throw new Error(`Model ${resolvedModel} does not support reasoning effort '${nextReasoningEffort}'`);
        }
        // Preserve a compatible current setting. Runtime 1.0.112 refuses a stale
        // tier on a model that does not support it, so clear or retarget only an
        // incompatible inherited value; an omitted compatible value stays absent.
        const hasExplicitContextTier = !!opts && "contextTier" in opts;
        const supportedTiers = match.supportedContextTiers ?? [];
        const currentTierIsUnsupported = !hasExplicitContextTier && currentTier != null
            && !supportedTiers.includes(currentTier);
        const writesContextTier = hasExplicitContextTier || currentTierIsUnsupported || sendsCatalogSettings;
        const nextContextTier: ContextTier | null | undefined = hasExplicitContextTier
            ? (opts!.contextTier ?? null)
            : currentTierIsUnsupported ? selection.context as ContextTier | null
                : sendsCatalogSettings ? currentTier : undefined;
        if (nextContextTier && !supportedTiers.includes(nextContextTier)) {
            throw new Error(`Model ${resolvedModel} does not support context tier '${nextContextTier}'`);
        }
        await this.sendCommand(sessionId, {
            cmd: "set_model",
            id: buildLifecycleCommandId("set-model"),
            args: {
                model: resolvedModel,
                ...(writesReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
                ...(writesContextTier ? { contextTier: nextContextTier } : {}),
                source: opts?.source ?? "user",
            },
        }, { identityAccess: opts?.identityAccess });
    }

    /**
     * Session workspaces: set or clear a session's workspace from outside
     * the session (docs/proposals/session-workspaces.md 4.3, external flow).
     * The folder-text check runs here; the worker that holds the session
     * checks the root and the path. A busy session answers after its turn.
     *
     * Resolves with the orchestration's answer. Rejects with an error whose
     * `code` names the reason (WORKSPACE_REVISION_CONFLICT, WORKSPACE_PATH_INVALID,
     * WORKSPACE_ROOT_UNKNOWN, WORKSPACE_FOLDER_MISSING, a provider code ...).
     * Before the session's first turn it rejects with
     * WORKSPACE_SESSION_NOT_STARTED (409): pass the workspace at create time.
     * If no answer arrives in time, resolves with `{ status: "pending" }`.
     */
    async setSessionWorkspace(
        sessionId: string,
        input: { expectedRevision: number; workspace: SessionWorkspace | { root: string; folder?: string } | null },
        opts?: { timeoutMs?: number; identityAccess?: IdentityAccess },
    ): Promise<
        | { status: "changed" | "unchanged"; revision: number; workspace: SessionWorkspace | null; path?: string | null }
        | { status: "pending"; commandId: string }
    > {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "setSessionWorkspace");
        const sessionSandboxKind = await this._assertSessionNotDetached(sessionId);
        this._invalidateSandboxDescribeCache({ sessionId });
        if (!Number.isInteger(input?.expectedRevision) || input.expectedRevision < 0) {
            throw Object.assign(new Error("expectedRevision must be a non-negative integer"), { code: "WORKSPACE_PATH_INVALID", status: 400 });
        }
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "workspace");
        if (sessionSandboxKind === "shared") {
            throw Object.assign(new Error(`WORKSPACE_FORBIDDEN: ${SHARED_SANDBOX_FOLDERS_MESSAGE}`), { code: "WORKSPACE_FORBIDDEN", status: 403 });
        }
        let workspace: SessionWorkspace | null = null;
        if (input.workspace !== null && input.workspace !== undefined) {
            const checked = validateWorkspaceText(input.workspace);
            if (!checked.ok) throw Object.assign(new Error(`${checked.code}: ${checked.message}`), { code: checked.code, status: 400 });
            if (sessionSandboxKind === "dedicated") {
                const managedExtra = validateManagedWorkspaceExtraNames(checked.workspace);
                if (!managedExtra.ok) {
                    throw Object.assign(new Error(`${managedExtra.code}: ${managedExtra.message}`), { code: managedExtra.code, status: 400 });
                }
            }
            workspace = checked.workspace;
        }
        // Extra folders (section 4.10): a record that names `extra` (even as
        // {} or null) sets exactly those; one that does not keeps the
        // session's extra folders. Decided on the caller's record, before the
        // check drops an empty map.
        const extraMode = input.workspace && typeof input.workspace === "object"
            && Object.prototype.hasOwnProperty.call(input.workspace, "extra") ? "replace" : "keep";
        if (sessionSandboxKind === "dedicated") {
            const running = foldersBusyMessage(await this._catalog?.listToolsSandboxBackgroundCommands?.(sessionId) ?? []);
            if (running && !(await this._sandboxHasFolders(sessionId, workspace, extraMode))) {
                throw Object.assign(new Error(`WORKSPACE_BUSY: ${running}. Wait until they end, or ask the agent to stop them. `
                    + "If one ended just now, try again in 30 seconds."), { code: "WORKSPACE_BUSY", status: 409 });
            }
        }
        const id = buildLifecycleCommandId("set-workspace");
        await this._sendWorkspaceCommand(sessionId, {
            cmd: "set_workspace",
            id,
            args: { expectedRevision: input.expectedRevision, workspace, extraMode, source: "external" },
        }, opts?.identityAccess);
        const resp = await this._awaitCommandResponse(sessionId, id, commandWaitMs(opts?.timeoutMs, 120_000));
        if (!resp) return { status: "pending", commandId: id };
        const result = (resp.result ?? {}) as Record<string, any>;
        if (resp.error) {
            const code = typeof result.code === "string" ? result.code : String(resp.error).split(":")[0];
            throw Object.assign(new Error(resp.error), {
                code,
                status: code === "WORKSPACE_REVISION_CONFLICT" ? 409 : code === "WORKSPACE_PATH_INVALID" ? 400 : code === "WORKSPACE_FORBIDDEN" ? 403 : 422,
                revision: result.revision,
            });
        }
        return {
            status: result.changed ? "changed" : "unchanged",
            revision: Number(result.revision),
            workspace: (result.workspace ?? null) as SessionWorkspace | null,
            ...(result.path !== undefined ? { path: result.path } : {}),
        };
    }

    /**
     * Workflow: the read-only view of a workflow session (readWorkflow,
     * GET /api/v1/sessions/:sessionId/workflow, access session:read): its
     * definition state, current revision with its diagnostics, graph, runs,
     * and one run (runId, default the live run) with the newest page of its
     * node executions, typed input inbox and outbox (and a test run's
     * interceptions), the rows still open that a page does not hold, and how
     * each section pages on (run.pages), bounded as the read_workflow tool
     * bounds them; the YAML is omitted. `cursor` (a nextCursor a read
     * returned, given back as it was) reads that section's next, older page
     * instead, and `executionId` one node execution's whole input
     * (`execution.input`) and whole output or error (`execution.result`;
     * each node execution row has an `inputPreview` beside its preview);
     * `limit` (1 to 200) sets the rows per page, and `kvRevision` (with an
     * optional `kvKey`) reads one revision of the run's variables
     * (readWorkflowView; a revision it does not have is
     * KV_REVISION_NOT_FOUND, 404). `agentVersions: true`, alone, reads the
     * agent versions publishing the current revision would lock now
     * (readWorkflowAgentVersions; owner decision q1), resolved as this
     * client's publications resolve them; nothing is locked by reading.
     * Authorization is the caller's (the portal gates session:read, with its
     * not-found privacy, before this runs; the direct client is trusted). This
     * is the human read adapter, separate from the agent tool: it never acts
     * as the workflow's parent, and it changes nothing. A missing or deleted
     * session is NOT_FOUND (404), a session that is not a durable Workflow
     * WORKFLOW_NOT_FOUND (404), a run that is not one of its runs
     * RUN_NOT_FOUND (404), an execution that is not one of the run's
     * EXECUTION_NOT_FOUND (404), an invalid run id INVALID_REQUEST (400), a
     * cursor that is not one a read of this workflow returned
     * WORKFLOW_CURSOR_INVALID (400), and an invalid limit or execution id, or
     * a cursor and an execution id together, WORKFLOW_READ_INVALID (400). A
     * client that takes a person's commands (`workflowCommands`, on by default)
     * also reports, with the view, the commands the workflow takes from a
     * person (`personCommands`, human-commands.ts), so a screen offers only
     * those, and, for a draft a person may change, its current YAML
     * (`personCommands.draft`); with `workflowCommands: null` the view is exactly the tool's.
     * A store that cannot be reached or has no room now is
     * WORKFLOW_STORE_UNAVAILABLE (503) with its reason (batch 7, n-3).
     */
    async readWorkflow(sessionId: string, options: WorkflowReadOptions = {},
        context: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null; originatingSessionId?: string | null } = {})
        : Promise<Record<string, unknown>> {
        try {
            return await this._readWorkflow(sessionId, options, context);
        } catch (error) {
            throw workflowAdapterFailure(error);
        }
    }

    private async _readWorkflow(sessionId: string, options: WorkflowReadOptions,
        context: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null; originatingSessionId?: string | null } = {})
        : Promise<Record<string, unknown>> {
        this._ensureStarted();
        const failure = (code: string, status: number, message: string): Error => Object.assign(new Error(message), { code, status });
        const runId = options?.runId ?? null;
        if (runId !== null && (typeof runId !== "string" || !runId.trim() || runId.length > 256)) {
            throw failure("INVALID_REQUEST", 400, "runId must be a run id of 1 to 256 characters.");
        }
        const session = await this._catalog!.getSession(sessionId);
        if (!session || session.deletedAt) {
            const retained = await this._catalog!.getChildOutcome(sessionId);
            if (retained) {
                try {
                    return retainedWorkflowReadModel(sessionId, retained, { ...options,
                        ...(options?.runId !== undefined ? { run_id: options.runId } : {}),
                    });
                } catch (error) {
                    const status = error instanceof WorkflowStoreError ? workflowReadStatus(error.code) : undefined;
                    if (error instanceof WorkflowStoreError && status !== undefined) {
                        // A cleaned-up Workflow's re-run refusal (I7) shows its kept outcome.
                        Object.assign(error, { status, ...(Object.hasOwn(WORKFLOW_RERUN_READ_STATUS, error.code) ? { exposeDetails: true } : {}) });
                        throw error;
                    }
                    throw error;
                }
            }
            throw failure("NOT_FOUND", 404, "Session not found.");
        }
        const store = this._catalog!.workflowStore?.();
        if (session.sessionKind !== "workflow" || !store) throw failure("WORKFLOW_NOT_FOUND", 404, "This session is not a durable Workflow.");
        const request = { ...options, runId };
        const enabled = this.config?.workflowCommands;
        let view: Record<string, unknown>;
        try {
            // The agent versions publishing would lock (owner decision q1) are resolved as this client's publications resolve them,
            // and a step's proposed inputs (q6) compiled as its saves compile them. The portal reads a definition revision's and a
            // step's YAML only for a person who may change the workflow; this client is trusted.
            // With test mode off, test runs are not shown or found (review SF-5): this client's own test mode, or else the flag.
            view = await readWorkflowModel({ store, catalog: this._catalog!,
                readPackagePins: id => import("./workflow/package-pins.js").then(module => module.readWorkflowPackagePins(this._catalog!, id)),
                ...(typeof enabled?.testMode === "boolean" ? { testMode: enabled.testMode } : {}), ...(enabled
                ? { resolveAgent: createRegistryWorkflowAgentResolver(this._catalog!) } : {}) }, sessionId, request, "api", workflowReaderOf(context));
        } catch (error) {
            const status = error instanceof WorkflowStoreError ? workflowReadStatus(error.code) : undefined;
            if (error instanceof WorkflowStoreError && status !== undefined) {
                // A re-run plan's refusal (I7) keeps its details (the visit, its reason) for the caller, as Start's do.
                throw Object.hasOwn(WORKFLOW_RERUN_READ_STATUS, error.code)
                    ? Object.assign(failure(error.code, status, error.message), { details: error.details, exposeDetails: true })
                    : failure(error.code, status, error.message);
            }
            throw error;
        }
        // The read never depends on the option: absent (or no options at all, as for a host that lends this adapter its
        // catalog), the view is exactly the tool's. A page, an execution's value or a read of its own is not the view: it has
        // no commands.
        const given = (value: unknown) => value !== undefined && value !== null;
        // Each approval row's mayAnswer (workflowApprovalAnswers), on a page and one execution as on the view.
        const reader = workflowReaderOf(context).actor;
        const callerIsOwner = reader.kind === "user" && session.owner?.provider === reader.provider && session.owner?.subject === reader.subject;
        const state = await workflowApprovalState(store, view);
        const testMode = resolveWorkflowTestMode(enabled?.testMode);
        if (workflowExclusiveRead(request) !== null || given(request.cursor) || given(request.executionId)
            || given(request.kvRevision) || given(request.kvKey)) {
            if (state) {
                const operations = enabled ? (await workflowCommandsForPerson(store, sessionId,
                    { runId: typeof view.runId === "string" ? view.runId : null, testMode })).operations as string[] : [];
                workflowApprovalAnswers(view, { state, callerIsOwner, acceptsAnswer: operations.includes("approval_respond") });
            }
            return view;
        }
        // A deployment that takes no person's command takes no person's approval answer either.
        if (!enabled) {
            workflowApprovalAnswers(view, { acceptsAnswer: false, callerIsOwner: false, state });
            return view;
        }
        const run = view.run as { runId?: unknown } | null | undefined;
        const shown = run !== null && typeof run === "object" && typeof run.runId === "string" ? run.runId : null;
        // A draft's current revision: its YAML is what a person who may change the draft edits.
        const definition = view.definition as { state?: unknown; currentRevision?: unknown } | null | undefined;
        const draftRevision = definition?.state === "draft" && typeof definition.currentRevision === "number" ? definition.currentRevision : null;
        const personCommands = await workflowCommandsForPerson(store, sessionId,
            { runId: shown, draftRevision, published: definition?.state === "published", testMode, callerIsOwner });
        workflowApprovalAnswers(view, { state, callerIsOwner,
            acceptsAnswer: (personCommands.operations as string[]).includes("approval_respond") });
        return { ...view, personCommands };
    }

    /**
     * Workflow: a person's command to a workflow session (updateWorkflow;
     * design 04, R26). Taken by default; a client created with
     * `workflowCommands: null` refuses every command
     * WORKFLOW_COMMANDS_UNAVAILABLE, 501, and nothing changes. The command is
     * the update_workflow tool's: `operation`, `operation_id` and the
     * operation's arguments (replace_definition, publish, publish_and_start,
     * start, set_vars, pause, resume, cancel, approval_respond, owner-only readmit; stop, and the
     * test operations while workflow test mode is on), run by the same implementation
     * (human-commands.ts). Authorization is the caller's (the portal gates
     * the session before this runs; the direct client is trusted), and its
     * actor is `options.principal` (a user) or, without one, this client as
     * a system actor: never a field of the command. A workflow in a workflow
     * agent state's subtree takes only pause, stop and cancel from a person
     * (403 WORKFLOW_HUMAN_INPUT_DENIED). Returns the receipt; a refusal
     * carries its code, its HTTP status and its details. A store that cannot
     * be reached or has no room now is WORKFLOW_STORE_UNAVAILABLE (503) with
     * its reason (batch 7, n-3).
     */
    async updateWorkflow(sessionId: string, command: Record<string, unknown>,
        options: { principal?: { provider?: string | null; subject?: string | null } | null; originatingSessionId?: string | null; identityAccess?: IdentityAccess } = {},
        hostAttestation?: { portalAdmin?: boolean })
        : Promise<Record<string, unknown>> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "updateWorkflow");
        try {
            return await this._updateWorkflow(sessionId, command, options, hostAttestation);
        } catch (error) {
            throw workflowAdapterFailure(error);
        }
    }

    private async _updateWorkflow(sessionId: string, command: Record<string, unknown>,
        options: { principal?: { provider?: string | null; subject?: string | null } | null; originatingSessionId?: string | null },
        hostAttestation?: { portalAdmin?: boolean })
        : Promise<Record<string, unknown>> {
        this._ensureStarted();
        const failure = (code: string, status: number, message: string, details?: unknown): Error =>
            Object.assign(new Error(message), { code, status, ...(details !== undefined ? { details } : {}) });
        const enabled = this.config.workflowCommands;
        if (!enabled) {
            throw Object.assign(failure("WORKFLOW_COMMANDS_UNAVAILABLE", 501, "This deployment does not take workflow commands from people yet; "
                + "the workflow's parent agent changes it with its update_workflow tool."), { expose: true });
        }
        const session = await this._catalog!.getSession(sessionId);
        if (!session || session.deletedAt) throw failure("NOT_FOUND", 404, "Session not found.");
        await this._assertSessionNotDetached(sessionId);
        const store = this._catalog!.workflowStore?.();
        if (session.sessionKind !== "workflow" || !store) throw failure("WORKFLOW_NOT_FOUND", 404, "This session is not a durable Workflow.");
        const provider = typeof options?.principal?.provider === "string" ? options.principal.provider.trim() : "";
        const subject = typeof options?.principal?.subject === "string" ? options.principal.subject.trim() : "";
        const operation = command !== null && typeof command === "object" && !Array.isArray(command)
            ? command.operation
            : undefined;
        const portalAdminControl = operation === "pause" || operation === "resume" || operation === "stop" || operation === "cancel";
        // Portal admin origin is accepted ONLY from the trailing host-side attestation argument, never from options.principal or command JSON,
        // and stamped on actor only for admin-eligible run control operations so non-control actor/revision/approval hashes stay unchanged.
        const portalAdmin = portalAdminControl
            && hostAttestation !== null
            && typeof hostAttestation === "object"
            && hostAttestation.portalAdmin === true;
        const actor: WorkflowActor = provider && subject
            ? { kind: "user", provider, subject, ...(portalAdmin ? { admin: true } : {}) }
            : { kind: "system", name: "management-client", ...(portalAdmin ? { admin: true } : {}) };
        // A publication pins its named agents as the workers' publications do (agent-resolver.ts); this client knows the agent
        // registry, not a worker's deployment agents, so it pins package agents only.
        const host: WorkflowHost = {
            catalog: this._catalog!, store, duroxideClient: this._duroxideClient,
            // Stage 2.0: script nodes refused at save and Start only when this client knows the workers run none.
            ...(typeof this.config.workflowScripts === "boolean" ? { scripts: this.config.workflowScripts } : {}),
            sandboxScripts: createWorkflowSandboxScripts({ catalog: this._catalog!, provider: id => this._toolsSandboxProviderRegistry.get(id) }),
            ...(this.config.workflowStepKinds ? { stepKinds: this.config.workflowStepKinds } : {}),
            testMode: resolveWorkflowTestMode(enabled.testMode),
            resolveAgent: createRegistryWorkflowAgentResolver(this._catalog!),
            // OF7-R2: a person's real-agent test, start or publish_and_start with agent models is checked against the owning
            // session's catalog before anything is admitted.
            checkAgentModel: (choice, owner) => this._checkWorkflowAgentModel(choice, owner),
            ...(typeof this._workflowDecisionAdmission === "function"
                ? this._workflowDecisionAdmission()
                : PilotSwarmManagementClient.prototype._workflowDecisionAdmission.call(this)),
        };
        try {
            // A command that names the session it comes from is refused a definition operation from inside a Workflow (SF-2).
            return await updateWorkflowForPerson(command, { host, workflowSessionId: sessionId, actor,
                ...(options.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}) });
        } catch (error) {
            // The details of a refusal (field errors, the conflicting revision, the controlling agent) are safe to show over the
            // Web API (exposeDetails), as its message is.
            if (error instanceof WorkflowStoreError) {
                throw Object.assign(failure(error.code, workflowCommandStatus(error.code), error.message, error.details), { exposeDetails: true });
            }
            if ((error as { code?: unknown })?.code === "WORKFLOW_HUMAN_INPUT_DENIED") throw Object.assign(error as Error, { exposeDetails: true });
            throw error;
        }
    }

    /**
     * Deliver a typed message to a Workflow waiting at an open receive step
     * (human-commands.ts: sendWorkflowInputForPerson). Returns the stored
     * acceptance receipt; refusals carry their code, HTTP status, and
     * safe details (`exposeDetails: true`).
     */
    async sendWorkflowInput(
        sessionId: string,
        input: SendWorkflowInputRequest,
        options: { principal?: { provider?: string | null; subject?: string | null } | null; originatingSessionId?: string | null; identityAccess?: IdentityAccess } = {},
    ): Promise<WorkflowInputSendReceipt> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "sendWorkflowInput");
        try {
            return await this._sendWorkflowInput(sessionId, input, options);
        } catch (error) {
            throw workflowAdapterFailure(error);
        }
    }

    private async _sendWorkflowInput(
        sessionId: string,
        input: SendWorkflowInputRequest,
        options: { principal?: { provider?: string | null; subject?: string | null } | null; originatingSessionId?: string | null },
    ): Promise<WorkflowInputSendReceipt> {
        this._ensureStarted();
        const failure = (code: string, status: number, message: string, details?: unknown): Error =>
            Object.assign(new Error(message), { code, status, ...(details !== undefined ? { details } : {}) });
        const enabled = this.config.workflowCommands;
        if (!enabled) {
            throw Object.assign(failure("WORKFLOW_COMMANDS_UNAVAILABLE", 501,
                "This deployment does not take workflow input from people yet; an agent session sends it with send_workflow_input."), { expose: true });
        }
        const session = await this._catalog!.getSession(sessionId);
        if (!session || session.deletedAt) throw failure("NOT_FOUND", 404, "Session not found.");
        await this._assertSessionNotDetached(sessionId);
        const store = this._catalog!.workflowStore?.();
        if (session.sessionKind !== "workflow" || !store) throw failure("WORKFLOW_NOT_FOUND", 404, "This session is not a durable Workflow.");
        const provider = typeof options.principal?.provider === "string" ? options.principal.provider.trim() : "";
        const subject = typeof options.principal?.subject === "string" ? options.principal.subject.trim() : "";
        const actor: WorkflowActor = provider && subject ? { kind: "user", provider, subject } : { kind: "system", name: "management-client" };
        const host: WorkflowHost = {
            catalog: this._catalog!, store, duroxideClient: this._duroxideClient,
            ...(typeof this.config.workflowScripts === "boolean" ? { scripts: this.config.workflowScripts } : {}),
            ...(this.config.workflowStepKinds ? { stepKinds: this.config.workflowStepKinds } : {}),
            testMode: resolveWorkflowTestMode(enabled.testMode),
        };
        try {
            return await sendWorkflowInputForPerson(input, {
                host, workflowSessionId: sessionId, actor,
                ...(options.originatingSessionId !== undefined ? { originatingSessionId: options.originatingSessionId } : {}),
            });
        } catch (error) {
            if (error instanceof WorkflowStoreError) {
                throw Object.assign(failure(error.code, workflowCommandStatus(error.code), error.message, error.details), { exposeDetails: true });
            }
            if ((error as { code?: unknown })?.code === "WORKFLOW_HUMAN_INPUT_DENIED") throw Object.assign(error as Error, { exposeDetails: true });
            throw error;
        }
    }

    /**
     * Workflow support as this client's host takes it now (design 04
     * "Advertise capability/version in bootstrap"; D11), for a server's
     * bootstrap and any client that gates its workflow surface
     * (workflowCapabilities, human-commands.ts): reads when the
     * catalog has a workflow store; a person's commands unless the client
     * was created with `workflowCommands: null` (then the refusal every
     * command gets), with the controller version the runs they start run
     * at and the operations they take. It reports configuration and changes
     * nothing. Async, as the Web client's answer is (from the server's
     * bootstrap).
     */
    // ─── Stage 2.1: a session's Workflow Definitions, for a person ───────────────────────────

    /** The session row a person's definition call is for: a live session that is not a Workflow. */
    private async _sessionForDefinitions(ownerSessionId: string): Promise<WorkflowHost> {
        this._ensureStarted();
        const failure = (code: string, status: number, message: string): Error => Object.assign(new Error(message), { code, status, expose: true });
        const session = await this._catalog!.getSession(ownerSessionId);
        if (!session || session.deletedAt) throw failure("NOT_FOUND", 404, "Session not found.");
        if (session.sessionKind === "workflow") throw failure("SESSION_NOT_FOUND", 404, "A Workflow does not own Workflow Definitions; its session does.");
        const store = this._workflowStoreOrNull();
        if (!store) throw failure("WORKFLOW_UNAVAILABLE", 503, "This deployment cannot store Workflow Definitions.");
        const enabled = this.config.workflowCommands;
        const packages = this._packageWorkflows();
        const defaults = [...ManagedSession.systemToolDefs({}), ...ManagedSession.subAgentToolDefs({
            workflowAgentChild: true, workflowInsideWorkflow: true, workflowContext: "none",
        }), ...(this._factStore ? createFactTools({ factStore: this._factStore }) : [])];
        return {
            catalog: this._catalog!, store, duroxideClient: this._duroxideClient,
            ...(typeof this.config.workflowScripts === "boolean" ? { scripts: this.config.workflowScripts } : {}),
            sandboxScripts: createWorkflowSandboxScripts({ catalog: this._catalog!, provider: id => this._toolsSandboxProviderRegistry.get(id) }),
            ...(this.config.workflowStepKinds ? { stepKinds: this.config.workflowStepKinds } : {}),
            ...(enabled ? { testMode: resolveWorkflowTestMode(enabled.testMode), resolveAgent: createRegistryWorkflowAgentResolver(this._catalog!) } : {}),
            // Stage 2.3: packages' Workflow Definitions (attach, Make a copy, a newer version).
            ...(packages ? { packageWorkflows: packages } : {}),
            // OF-S2-7: an agent node's model chosen at start is checked against the owning session's catalog (its owner's).
            checkAgentModel: (choice, owner) => this._checkWorkflowAgentModel(choice, owner),
            ...(typeof this._workflowDecisionAdmission === "function"
                ? this._workflowDecisionAdmission()
                : PilotSwarmManagementClient.prototype._workflowDecisionAdmission.call(this)),
            // A person's Start has no parent grant; only the step's defaults and its agent's own declarations are available.
            describeAgentTools: async (node, _binding, _caller, agent) => ({ ...workflowAgentToolOffer(node, null, [],
                [...defaults, ...(agent?.tools ?? []).map(name => ({ name }))], {}, agent,
                COPILOT_NATIVE_TOOL_NAMES.filter(name => !NATIVE_EXCLUDED_TOOLS.includes(name) && name !== "task")), unchecked: true }),
        };
    }

    /** Per-request loader for shared Decision credentials so capability checks and binding pins share one SQL read. */
    private _workflowSharedCredentialsLoader(): () => Promise<ProviderCredential[]> {
        let pending: Promise<ProviderCredential[]> | null = null;
        return () => {
            if (pending) return pending;
            const store = this._catalog?.providers;
            if (!store) return Promise.resolve([]);
            const read = typeof store.sharedCredentials === "function"
                ? store.sharedCredentials()
                : store.allCredentials();
            pending = read.catch((err) => {
                pending = null;
                throw err;
            });
            return pending;
        };
    }

    /** Per-request Decision admission callbacks sharing one shared-credential read and one Cluster Decision Default read. */
    private _workflowDecisionAdmission(): {
        decisionCapability: () => Promise<ClusterDecisionCapability>;
        resolveDecisionProviderBindings: (models: string[]) => Promise<Record<string, RuntimeDecisionProviderBinding | null>>;
    } {
        const loadCredentials = typeof this._workflowSharedCredentialsLoader === "function"
            ? this._workflowSharedCredentialsLoader()
            : PilotSwarmManagementClient.prototype._workflowSharedCredentialsLoader.call(this);
        let pendingDefault: ReturnType<ProviderStore["getClusterDecisionDefault"]> | null = null;
        const loadDefault = () => {
            if (pendingDefault) return pendingDefault;
            const store = this._catalog?.providers;
            if (!store) return Promise.resolve({ provider: null, model: null, reasoning: null, context: null });
            pendingDefault = store.getClusterDecisionDefault().catch((err) => {
                pendingDefault = null;
                throw err;
            });
            return pendingDefault;
        };
        return {
            decisionCapability: () => (typeof this._workflowDecisionCapability === "function"
                ? this._workflowDecisionCapability(loadCredentials, loadDefault)
                : PilotSwarmManagementClient.prototype._workflowDecisionCapability.call(this, loadCredentials, loadDefault)),
            resolveDecisionProviderBindings: models => (typeof this._workflowDecisionProviderBindings === "function"
                ? this._workflowDecisionProviderBindings(models, loadCredentials)
                : PilotSwarmManagementClient.prototype._workflowDecisionProviderBindings.call(this, models, loadCredentials)),
        };
    }

    /** Fresh shared Decision availability; save and Start never rely on a cached chat default or first model. */
    private async _workflowDecisionCapability(
        loadCredentials?: () => Promise<ProviderCredential[]>,
        loadDefault?: () => ReturnType<ProviderStore["getClusterDecisionDefault"]>,
    ): Promise<ClusterDecisionCapability> {
        const store = this._catalog?.providers;
        if (!store || !this._modelProviders) {
            return { available: false, defaultModel: null, models: [], reason: "no_cluster_decision_default" };
        }
        const readCredentials = loadCredentials ?? this._workflowSharedCredentialsLoader();
        const readDefault = loadDefault ?? (() => store.getClusterDecisionDefault());
        const [credentials, configured] = await Promise.all([readCredentials(), readDefault()]);
        return resolveClusterDecisionCapability(this._modelProviders, credentials, configured);
    }

    private async _workflowDecisionProviderBindings(
        models: string[],
        loadCredentials?: () => Promise<ProviderCredential[]>,
    ): Promise<Record<string, RuntimeDecisionProviderBinding | null>> {
        const store = this._catalog?.providers;
        if (!store || !this._modelProviders) return Object.fromEntries(models.map(model => [model, null]));
        const readCredentials = loadCredentials ?? this._workflowSharedCredentialsLoader();
        const credentials = await readCredentials();
        return Object.fromEntries(models.map(model => [model,
            resolveRuntimeDecisionProviderBinding(this._modelProviders, credentials, model)]));
    }

    /**
     * OF-S2-7: whether `owner`, the owner of the session that owns a Workflow (its agent nodes spend as them), may use an agent
     * node's chosen model, as a session created for them would resolve it, with an explicit effort or tier the model lists
     * (OF7-R6): null when they may, else the reason in words. Without a model catalog it cannot check, so it refuses.
     */
    private async _checkWorkflowAgentModel(choice: { model: string; reasoningEffort?: string; contextTier?: string }, owner: SessionOwnerInfo | null)
        : Promise<string | null> {
        const store = this._catalog?.providers;
        if (!store || !this._modelProviders) return "this deployment has no model catalog to check it against.";
        try {
            // Review D6: as the node's spawn resolves its session (createSession: the owner's eligible providers, never the system's).
            const actor = await store.lookupUserId(owner ?? null);
            const credentials = await store.allCredentials();
            resolveRuntimeModelSelection(this._modelProviders, credentials, {
                requestedModel: choice.model, requestedReasoning: choice.reasoningEffort ?? null, requestedContext: choice.contextTier ?? null,
                eligible: (provider) => provider.class === "shared" || (actor !== null && provider.ownerUserId === actor),
                strictExplicitSettings: true,
            });
            return null;
        } catch (error: any) {
            return String(error?.message || error);
        }
    }

    private _packageWorkflowSource: PackageWorkflowSource | null = null;

    /** Stage 2.3 (session-packages.ts): the agent registry's package Workflow Definitions, when this client has the package bytes. */
    private _packageWorkflows(): PackageWorkflowSource | null {
        if (!this._catalog || !this._artifactStore) return null;
        this._packageWorkflowSource ??= createPackageWorkflowSource({ catalog: this._catalog, artifactStore: this._artifactStore });
        return this._packageWorkflowSource;
    }

    /** Whose packages a session sees: its owner's. */
    private async _sessionViewer(ownerSessionId: string): Promise<PackageViewer | null> {
        const owner = (await this._catalog!.getSession(ownerSessionId))?.owner ?? null;
        return owner?.provider && owner?.subject ? { provider: owner.provider, subject: owner.subject } : null;
    }

    private static _viewerOf(principal: { provider?: string | null; subject?: string | null } | null | undefined): PackageViewer | null {
        const provider = String(principal?.provider ?? "").trim();
        const subject = String(principal?.subject ?? "").trim();
        return provider && subject ? { provider, subject } : null;
    }

    /** A person's change needs a deployment that takes a person's workflow commands (as updateWorkflow does: 501 otherwise). */
    private _requirePersonCommands(): void {
        if (!this.config.workflowCommands) {
            throw Object.assign(new Error("This deployment does not take workflow commands from people yet; the session changes its definitions "
                + "with its workflow_definition tool."), { code: "WORKFLOW_COMMANDS_UNAVAILABLE", status: 501, expose: true });
        }
    }

    /**
     * A session definition operation's refusal for the Web API: its code, status and message, and its details, which are safe
     * to show (exposeDetails), as updateWorkflow's are. UX2D-F1: without them the portal could not say who saved a newer
     * revision, when (in the person's own time) or offer Reload, and showed the server's sentence with its UTC time.
     */
    private _definitionFailure(error: unknown): unknown {
        if (error instanceof WorkflowStoreError) {
            return Object.assign(new Error(error.message), { code: error.code, status: workflowCommandStatus(error.code), details: error.details, expose: true,
                exposeDetails: true });
        }
        return workflowAdapterFailure(error);
    }

    /** Stage 2.1: a session's Workflow Definitions with their revisions and Workflows (deleted ones with includeDeleted). */
    async listSessionWorkflowDefinitions(ownerSessionId: string, options: { includeDeleted?: boolean } = {}): Promise<Record<string, unknown>[]> {
        try {
            const host = await this._sessionForDefinitions(ownerSessionId);
            const views = await listSessionWorkflowDefinitions(host, ownerSessionId, { includeDeleted: options.includeDeleted === true });
            // Stage 2.3 (P6): a locked definition's newer package version, offered for the next Workflow.
            return (await withPackageUpdates(host, views, await this._sessionViewer(ownerSessionId))) as unknown as Record<string, unknown>[];
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Stage 2.1: one definition (by id or name) with a revision's YAML and errors (default the newest). Stage 2.1b: with that
     * revision's graph (null for one with errors), as a Workflow's view draws it, and whether this deployment takes a person's
     * save, start and delete (`personCommands`); whether this caller may send them is the portal's to add.
     */
    async readSessionWorkflowDefinition(ownerSessionId: string, ref: { definitionId?: string | null; name?: string | null; revision?: number | null })
        : Promise<Record<string, unknown>> {
        try {
            const host = await this._sessionForDefinitions(ownerSessionId);
            const read = await readSessionWorkflowDefinition(host, ownerSessionId, { definitionId: ref.definitionId ?? null, name: ref.name ?? null },
                { revision: ref.revision ?? null, graph: true });
            const [withUpdate] = await withPackageUpdates(host, [read], await this._sessionViewer(ownerSessionId));
            return { ...withUpdate, personCommands: Boolean(this.config.workflowCommands) } as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Phase 4: Read one package Workflow Definition's interface card in the context of an owning session.
     * Uses the owning session's owner as package viewer (matching Start).
     */
    async readSessionWorkflowCard(ownerSessionId: string, ref: { name: string }): Promise<Record<string, unknown>> {
        try {
            const host = await this._sessionForDefinitions(ownerSessionId);
            const name = typeof ref?.name === "string" && ref.name.trim() ? ref.name.trim() : null;
            if (!name) throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "card needs name: <package>/<name>.");
            const card = await readPackageWorkflowCard(host, ownerSessionId, requirePackageRef(name).ref, await this._sessionViewer(ownerSessionId));
            return {
                name: card.ref,
                package: card.packageName,
                version: card.semver,
                attached: card.attached !== null,
                ...(card.newerVersion ? { newerVersion: card.newerVersion } : {}),
                inputsSchema: card.interface?.inputSchema ?? null,
                exampleInputs: card.card.inputs.example,
                outcomes: card.card.outcomes,
                card: card.words,
            };
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Stage 2.1: a person saves a revision (the YAML tab's Save; E2-1..E2-4). `definitionId` and `expectedRevision` name the
     * revision the edit was based on (Q1); without them, the first save of `name`. The session gets a note on its next turn
     * ("<person> saved <name> revision N."); nothing wakes it.
     */
    async saveSessionWorkflowDefinition(ownerSessionId: string, request: { name: string; yaml: string; definitionId?: string | null; expectedRevision?: number | null;
        operationId: string }, options: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null; email?: string | null } | null;
        originatingSessionId?: string | null } = {})
        : Promise<Record<string, unknown>> {
        try {
            this._requirePersonCommands();
            const host = await this._sessionForDefinitions(ownerSessionId);
            await refuseSessionDefinitionFromInsideWorkflow(host.store, options.originatingSessionId);
            const provider = String(options.principal?.provider ?? "").trim();
            const subject = String(options.principal?.subject ?? "").trim();
            const display = String(options.principal?.displayName ?? options.principal?.email ?? "").trim() || null;
            const actor = provider && subject ? { kind: "user" as const, provider, subject, display } : { kind: "system" as const, name: "management-client" };
            const expected = request.definitionId || request.expectedRevision != null
                ? { definitionId: String(request.definitionId ?? ""), revision: Number(request.expectedRevision) } : null;
            const stored = await saveSessionWorkflowDefinition(host, { ownerSessionId: ownerSessionId, name: request.name, yaml: request.yaml, expected, actor,
                operationId: request.operationId, by: "person", personWords: display ?? (subject || "A person") });
            return { ...stored.receipt, replayed: stored.replayed } as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /** Stage 2.1: a person starts a Workflow from a revision (Start; Run again names the Workflow it repeats). */
    async startSessionWorkflowDefinition(ownerSessionId: string, request: { definitionId?: string | null; name?: string | null; revision?: number | null; runAgainOf?: string | null;
        inputs?: unknown; vars?: Record<string, unknown> | null; notifyParent?: boolean; operationId: string; key?: string;
        workspace?: SessionWorkspace | { root: string; folder?: string; extra?: Record<string, unknown> } | null | "none";
        /** Agent node models chosen at start, by state id (agent-models.ts); absent with runAgainOf: the repeated one's. */
        agentModels?: unknown;
        /** Additive Decision-node model overrides; absent with Run again retains the repeated effective bindings. */
        decisionModels?: unknown;
        /** Phase 3 I7: re-run an ended Workflow of this definition from a step (its inputs and workspace are the source's). */
        rerunFrom?: { workflowId: string; executionId?: string | null; mode?: "run_again" | "continue" | "supply" | null; result?: unknown; note?: unknown } | null;
        /** Phase 3 I7 (OQ5): an MCP server's call; it never reuses an answered approval. */
        viaMcp?: boolean },
        options: { principal?: { provider?: string | null; subject?: string | null } | null; originatingSessionId?: string | null } = {}): Promise<Record<string, unknown>> {
        try {
            this._requirePersonCommands();
            await this._assertSessionNotDetached(ownerSessionId);
            const rerunFrom = personRerunFrom(request);
            const host = await this._sessionForDefinitions(ownerSessionId);
            await refuseSessionDefinitionFromInsideWorkflow(host.store, options.originatingSessionId);
            const provider = String(options.principal?.provider ?? "").trim();
            const subject = String(options.principal?.subject ?? "").trim();
            const actor: WorkflowActor = provider && subject ? { kind: "user", provider, subject } : { kind: "system", name: "management-client" };
            const inputs = request.inputs === undefined ? {} : request.inputs;
            const inheritedWorkspace = !Object.hasOwn(request, "workspace");
            const resolveWorkspace = async (): Promise<ResolvedStartWorkspace> => {
                if (!rerunFrom && request.workspace === "none") {
                    return { workspace: "none", workspaceDefaults: null, workspaceInherited: false };
                }
                const [workspaceView, creationConfig, latestDefaultsEvents, latestWorkspaceEvents] = await Promise.all([
                    this._getSessionWorkspaceFromEvents(ownerSessionId),
                    this._catalog!.getSessionCreationConfig?.(ownerSessionId) ?? Promise.resolve(null),
                    this._catalog!.getSessionEventsBefore(ownerSessionId, Number.MAX_SAFE_INTEGER, 1, ["session.workspace_defaults"]),
                    this._catalog!.getSessionEventsBefore(ownerSessionId, Number.MAX_SAFE_INTEGER, 1, ["session.workspace_changed"]),
                ]);
                const creation = creationConfig && typeof creationConfig === "object" ? creationConfig as Record<string, unknown> : null;
                const latestWorkspaceEvent = latestWorkspaceEvents.find(event => event.eventType === "session.workspace_changed") as any;
                const workspaceRevision = Number(latestWorkspaceEvent?.data?.revision ?? workspaceView.revision ?? 0) || 0;
                const latestWorkspace = latestWorkspaceEvent
                    ? (latestWorkspaceEvent.data?.workspace && typeof latestWorkspaceEvent.data.workspace === "object"
                        ? latestWorkspaceEvent.data.workspace as SessionWorkspace : null)
                    : workspaceView.workspace;
                const capturedWorkspace = latestWorkspace
                    ?? (inheritedWorkspace && workspaceRevision === 0 && creation?.workspace && typeof creation.workspace === "object"
                        ? creation.workspace as SessionWorkspace : null);
                const defaultsEvent = latestDefaultsEvents.find(event => event.eventType === "session.workspace_defaults") as any;
                const hasCreationDefaults = creation !== null && Object.hasOwn(creation, "workspaceDefaults");
                // A re-run keeps its source Workflow's workspace, so a session with no turn yet may start one (S9).
                if (!rerunFrom && request.workspace !== "none" && !defaultsEvent && !hasCreationDefaults) {
                    throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "The Workflow was not started because this session's effective "
                        + "default folders have not been captured yet. Send one turn in the session, then start it again. Nothing was started.");
                }
                const capturedDefaults = defaultsEvent
                    ? readDefaultsRecord(Object.hasOwn(defaultsEvent.data ?? {}, "capturedDefaults")
                        ? defaultsEvent.data.capturedDefaults : defaultsEvent.data)
                    : hasCreationDefaults ? readDefaultsRecord(creation.workspaceDefaults) : null;
                const capturedWorkingDirectory = inheritedWorkspace && workspaceRevision === 0 && capturedWorkspace === null
                    && typeof creation?.workingDirectory === "string" && creation.workingDirectory
                    // A session with a sandbox has folders, never a path to hand on.
                    && ["dedicated", "shared"].includes(String((await this._catalog!.getSession(ownerSessionId))?.toolsSandboxKind)) === false
                    ? creation.workingDirectory : undefined;
                return {
                    workspace: inheritedWorkspace ? capturedWorkspace : (request.workspace ?? null),
                    workspaceDefaults: request.workspace === "none" ? null : capturedDefaults,
                    ...(capturedWorkingDirectory ? { workspaceWorkingDirectory: capturedWorkingDirectory } : {}),
                    workspaceInherited: inheritedWorkspace,
                };
            };
            return (await startSessionWorkflowDefinition(host, { ownerSessionId: ownerSessionId,
                definition: { definitionId: request.definitionId ?? null, name: request.name ?? null },
                revision: request.revision ?? null, runAgainOf: request.runAgainOf ?? null, inputs: inputs as JsonValue,
                vars: (request.vars ?? null) as { [key: string]: JsonValue } | null, notifyParent: request.notifyParent !== false, actor,
                operationId: request.operationId,
                ...(request.key !== undefined ? { key: request.key } : {}),
                ...(inheritedWorkspace ? {} : { workspace: request.workspace ?? null }),
                workspaceInherited: inheritedWorkspace,
                resolveWorkspace,
                // OF7-R4: kept as given, an explicit {} included (it clears Run again's choices); the start parses and checks it.
                ...(request.agentModels !== undefined && request.agentModels !== null ? { agentModels: request.agentModels } : {}),
                ...(request.decisionModels !== undefined && request.decisionModels !== null ? { decisionModels: request.decisionModels } : {}),
                // Phase 3 I7: OQ5 (viaMcp) and M3 (originatingSessionId) decide approval reuse and the OQ1 tool grant.
                ...(rerunFrom ? { rerunFrom, viaMcp: request.viaMcp === true, originatingSessionId: options.originatingSessionId ?? null } : {}),
            })) as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /** Stage 2.1: a person deletes a definition (Q8); refused while one of its Workflows is active (R6). */
    async deleteSessionWorkflowDefinition(ownerSessionId: string, request: { definitionId?: string | null; name?: string | null; operationId: string },
        options: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null; originatingSessionId?: string | null } = {}): Promise<Record<string, unknown>> {
        try {
            this._requirePersonCommands();
            const host = await this._sessionForDefinitions(ownerSessionId);
            await refuseSessionDefinitionFromInsideWorkflow(host.store, options.originatingSessionId);
            const provider = String(options.principal?.provider ?? "").trim();
            const subject = String(options.principal?.subject ?? "").trim();
            const actor = provider && subject ? { kind: "user" as const, provider, subject, display: options.principal?.displayName ?? null }
                : { kind: "system" as const, name: "management-client" };
            const stored = await deleteSessionWorkflowDefinition(host, {
                ownerSessionId: ownerSessionId,
                definitionId: request.definitionId ?? null,
                name: request.name ?? null,
                actor,
                operationId: request.operationId,
            });
            return { ...stored.receipt, replayed: stored.replayed } as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Phase 4: Read Workflow skills packaged with this deployment (exact name match, never path-joined).
     * Lists all available Workflow skills when `name` is omitted; returns `{ name, description, content }` when given.
     */
    async readWorkflowSkills(options: { name?: string | null } = {})
        : Promise<{ skills: Array<{ name: string; description: string }> } | { name: string; description: string; content: string }> {
        this._ensureStarted();
        try {
            const testMode = resolveWorkflowTestMode(this.config.workflowCommands?.testMode);
            const loaded = loadCachedWorkflowSkills(testMode);
            const byName = new Map<string, (typeof loaded)[number]>();
            for (const skill of loaded) {
                if (!byName.has(skill.name)) byName.set(skill.name, skill);
            }
            const sorted = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
            if (options?.name === undefined || options?.name === null) {
                return { skills: sorted.map(skill => ({ name: skill.name, description: skill.description })) };
            }
            if (typeof options.name !== "string" || !options.name.trim()) {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "name must be a non-empty Workflow skill name.");
            }
            const requested = options.name.trim();
            const found = sorted.find(skill => skill.name === requested);
            if (!found) {
                throw new WorkflowStoreError(
                    "WORKFLOW_SKILL_NOT_FOUND",
                    `No Workflow skill '${requested}' is available on this deployment. Available skills: ${sorted.map(s => s.name).join(", ")}.`,
                );
            }
            return { name: found.name, description: found.description, content: found.prompt };
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Phase 4: Pure no-write validation of Workflow YAML against this deployment's compiler, scripts posture,
     * and Cluster Decision Default capability.
     */
    async validateWorkflowDefinition(yaml: string): Promise<WorkflowValidationResult> {
        this._ensureStarted();
        try {
            if (typeof yaml !== "string") {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "yaml must be a string.");
            }
            return await validateWorkflowYaml(yaml, {
                ...(this.config.workflowScripts !== undefined ? { scripts: this.config.workflowScripts } : {}),
                ...(this.config.workflowStepKinds ? { stepKinds: { policy: this.config.workflowStepKinds } } : {}),
                decisionCapability: () => this._workflowDecisionCapability(),
            });
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * Phase 4 / Stage 2.3: Create a coordinating session for a package Workflow Definition `<package>/<name>`:
     * prepare (version-pinned) -> createSession -> attachSessionWorkflowPackage (delete on failure, S2SF-F3) -> kickoff send.
     *
     * Callers that already hold a started `PilotSwarmClient` (Portal, MCP direct mode) should pass `options.client`
     * to avoid the per-call cost of starting and initializing a temporary `PilotSwarmClient`.
     */
    async createSessionForWorkflow(ref: string, options: CreateSessionForWorkflowOptions = {}): Promise<CreatedWorkflowCoordinatingSession> {
        this._ensureStarted();
        // START-ID: the selector first, on the options as given (retired, mixed or malformed refuse before anything else).
        const selection = readCreateSelector(options, { accepted: ["identity", "identityId"], publicInput: false });
        try {
            if (options.originatingSessionId !== undefined && options.originatingSessionId !== null) {
                await refuseSessionDefinitionFromInsideWorkflow(this._catalog?.workflowStore?.() ?? null, options.originatingSessionId);
            }
            const principal = options.principal !== undefined
                ? options.principal
                : (options.owner?.provider && options.owner?.subject
                    ? { provider: options.owner.provider, subject: options.owner.subject, displayName: options.owner.displayName ?? options.owner.email ?? null }
                    : null);
            // The session is created for its owner only on that owner's own request: a signed-in caller other than the
            // owner creates nothing, so an owner-bound identity is never bound for one person on another's request.
            if (principal?.provider && principal?.subject && options.owner
                && (principal.provider !== options.owner.provider || principal.subject !== options.owner.subject)) {
                // START-ID: caller = canBind principal = owner (403 IDENTITY_OWNER_MISMATCH, the spec's fixed text).
                throw identityBindError(IDENTITY_OWNER_MISMATCH);
            }
            const prepared = await this.prepareSessionForWorkflow(ref, principal);
            let tempClient: PilotSwarmClient | null = null;
            let sessionClient: Pick<PilotSwarmClient, "createSession">;
            if (options.client) {
                sessionClient = options.client;
            } else {
                const nonNullProviders = this._toolsSandboxProviderRegistry
                    .listProviders()
                    .filter((p) => p.id !== "null");
                tempClient = new PilotSwarmClient({
                    store: this.config.store!,
                    ...(this.config.storageConfig ? { storageConfig: this.config.storageConfig } : {}),
                    ...(this.config.useManagedIdentity !== undefined ? { useManagedIdentity: this.config.useManagedIdentity } : {}),
                    ...(this.config.cmsFactsDatabaseUrl ? { cmsFactsDatabaseUrl: this.config.cmsFactsDatabaseUrl } : {}),
                    ...(this.config.aadDbUser ? { aadDbUser: this.config.aadDbUser } : {}),
                    ...(this.config.cmsSchema ? { cmsSchema: this.config.cmsSchema } : {}),
                    ...(this.config.duroxideSchema ? { duroxideSchema: this.config.duroxideSchema } : {}),
                    ...(this.config.factsSchema ? { factsSchema: this.config.factsSchema } : {}),
                    ...(this.config.factsProvider ? { factsProvider: this.config.factsProvider } : {}),
                    ...(this.config.enhancedFactsDatabaseUrl ? { enhancedFactsDatabaseUrl: this.config.enhancedFactsDatabaseUrl } : {}),
                    ...(this.config.enhancedFactsSchema ? { enhancedFactsSchema: this.config.enhancedFactsSchema } : {}),
                    ...(this.config.modelProvidersPath ? { modelProvidersPath: this.config.modelProvidersPath } : {}),
                    ...(this.config.traceWriter ? { traceWriter: this.config.traceWriter } : {}),
                    ...(nonNullProviders.length > 0 ? { toolsSandboxProviders: nonNullProviders } : {}),
                    ...(this.config.workspaceProvider ? { workspaceProvider: this.config.workspaceProvider } : {}),
                } as any);
                await tempClient.start();
                sessionClient = tempClient;
            }
            try {
                // Forward toolsSandbox selection (and enforce shared + shared_write refusal) atomically in createSession.
                const session = await sessionClient.createSession({
                    ...(options.model ? { model: options.model } : {}),
                    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
                    ...(options.contextTier ? { contextTier: options.contextTier } : {}),
                    systemMessage: prepared.systemMessage,
                    ...(options.owner ? { owner: options.owner } : {}),
                    ...(options.groupId ? { groupId: options.groupId } : {}),
                    ...(options.visibility ? { visibility: options.visibility } : {}),
                    ...(options.toolsSandbox !== undefined ? { toolsSandbox: options.toolsSandbox } : {}),
                    ...(selection.identityId !== undefined ? { identity: selection.identityId } : {}),
                    identityBindContext: options.identityBindContext ?? { surface: "sdk", route: "workflow" },
                } as any);
                // Verify the binding exists BEFORE attaching/kicking off the session.
                let boundSandbox: SessionToolsSandboxView | null = (session as any)?.toolsSandbox ?? null;
                if (!boundSandbox && options.toolsSandbox !== undefined) {
                    boundSandbox = this._toolsSandboxService
                        ? await this._toolsSandboxService.getSessionToolsSandbox(session.sessionId).catch(() => null)
                        : null;
                    if (!boundSandbox) {
                        await this.deleteSession(session.sessionId).catch(() => {});
                        throw new ToolsSandboxError({
                            code: "SANDBOX_BINDING_MISSING",
                            retryable: false,
                            message: "Workflow session creation failed to persist a pinned toolsSandbox binding.",
                        });
                    }
                }
                // START-ID post-bind check: a named create's root is bound to exactly the requested name before the
                // definition is attached or the kickoff dispatched; otherwise the fixed 503 and the root is left as written.
                // For an omitted selector the stored binding is read once here too, before anything else happens to the root.
                const storedIdentityId = selection.identityId !== undefined
                    ? await assertBoundIdentity(this._catalog, session.sessionId, selection.identityId)
                    : await storedIdentityOf(this._catalog, session.sessionId);
                try {
                    await this.attachSessionWorkflowPackage(
                        session.sessionId,
                        {
                            ref: prepared.ref,
                            operationId: `session-for-workflow:${session.sessionId}`,
                            coordinating: true,
                            title: prepared.title,
                            packageId: prepared.packageId,
                            sha256: prepared.sha256,
                        },
                        { principal },
                    );
                } catch (error) {
                    await this.deleteSession(session.sessionId).catch(() => {});
                    throw error;
                }
                if (options.client) {
                    options.onSession?.(session);
                }
                await session.send(prepared.kickoff, {
                    bootstrap: true,
                    sender: { kind: "system", display: `${prepared.ref} kickoff`, origin: "api" },
                });
                // Restore main's `.catch(() => null)` on post-kickoff read-back for Worker sessions
                // so a transient read-back error never fails a create that has already succeeded.
                const isWorkerWorkflow = (boundSandbox === null || boundSandbox.kind === "null")
                    && (options.toolsSandbox === undefined || options.toolsSandbox.kind === "null");
                const created = isWorkerWorkflow
                    ? await this.getSession(session.sessionId).catch(() => null)
                    : await this.getSession(session.sessionId);
                return {
                    sessionId: session.sessionId,
                    model: created?.model || null,
                    reasoningEffort: created?.reasoningEffort || (options.reasoningEffort as string | undefined) || undefined,
                    workflowRef: prepared.ref,
                    title: prepared.title,
                    toolsSandbox: created?.toolsSandbox ?? boundSandbox ?? null,
                    // The verified stored identity, never the request's value.
                    ...(storedIdentityId ? { identityId: storedIdentityId } : {}),
                };
            } finally {
                if (tempClient) {
                    await tempClient.stop().catch(() => {});
                }
            }
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    // ─── Stage 2.3: packages' Workflow Definitions ─────────────────────────────────────────

    /**
     * P1, P2: every package Workflow Definition `viewer` can make a session for (the new-session picker's Workflows group), each
     * with its package and the words of its card. Empty when this client cannot read packages.
     */
    async listCreatableWorkflows(viewer: { provider?: string | null; subject?: string | null } | null): Promise<Record<string, unknown>[]> {
        this._ensureStarted();
        const source = this._packageWorkflows();
        if (!source) return [];
        try {
            const entries = await source.list(PilotSwarmManagementClient._viewerOf(viewer));
            // S2SF-F4: what each definition shows of its effects, whatever its card says (read from its checked bytes).
            const facts = await Promise.all(entries.map(entry => packageWorkflowFacts(source, entry)));
            return entries.map((entry, index) => {
                const card = entry.workflow.card;
                const schema = entry.workflow.interface.inputSchema as { properties?: Record<string, unknown>; required?: unknown } | null;
                const required = Array.isArray(schema?.required) ? schema!.required.filter((key): key is string => typeof key === "string") : [];
                return {
                    ref: entry.ref, name: entry.workflow.name, package: entry.packageName, packageTitle: entry.packageTitle, semver: entry.semver,
                    scope: entry.scope, mine: entry.mine, description: card.description, whenToUse: card.whenToUse, model: card.model,
                    // OF-S2-7: what the author says some agent nodes need, in words (never a model name); none: every node uses your default.
                    modelHints: Object.fromEntries(Object.entries(card.modelHints ?? {}).map(([id, hint]) => [id, workflowModelHintWords(hint)])),
                    inputs: Object.keys(schema?.properties ?? {}).map(key => ({ name: key, required: required.includes(key) })),
                    outcomes: card.outcomes, asks: card.asks, effects: card.effects,
                    checked: facts[index] ? { scripts: facts[index]!.scripts, agents: facts[index]!.agents, words: workflowEffectFactsWords(facts[index]!) } : null,
                };
            });
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * P2, P3, D8: what a coordinating session for `ref` is made with: its title, its instructions (the card, and how to
     * coordinate it), the first message that asks it to greet the person, and the card's suggested model.
     */
    async prepareSessionForWorkflow(ref: string, viewer: { provider?: string | null; subject?: string | null } | null)
        : Promise<{ ref: string; title: string; systemMessage: string; kickoff: string; model: string | null; semver: string; packageId: string; sha256: string }> {
        this._ensureStarted();
        try {
            const source = this._packageWorkflows();
            const entry = await findPackageWorkflow({ packageWorkflows: source ?? undefined }, ref, PilotSwarmManagementClient._viewerOf(viewer));
            const card = entry.workflow.card;
            const inputs = entry.workflow.interface.inputSchema !== null;
            // S2SF-F4: the instructions say what the definition shows of its effects, whatever its card says.
            const facts = await packageWorkflowFacts(source, entry);
            return {
                // S2SF-F3: the exact version these instructions describe, for the attach (attachSessionWorkflowPackage's packageId, sha256).
                ref: entry.ref, semver: entry.semver, packageId: entry.packageId, sha256: entry.sha256, model: card.model,
                title: `${entry.workflow.name} · ${entry.packageName}`,
                systemMessage: coordinatingInstructions(entry.ref, entry.semver, card, entry.workflow.interface, facts),
                kickoff: `A person made this session to run the Workflow Definition ${entry.ref} (${entry.packageName} ${entry.semver}). Greet them in one `
                    + `short sentence, say in one or two sentences what it does, and ${inputs ? "ask for each input it needs that you do not have" : "ask whether to start it now"}. `
                    + "Do not start it before they answer.",
            };
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /**
     * P2, P5, P6: attach the package's active version of `ref` to a session, locked. `coordinating`: the session was made for it
     * from the new-session picker; its session row records the reference (the session list's Workflow badge) and its title
     * names it. `packageId` and `sha256` (from prepareSessionForWorkflow; S2SF-F3): attach exactly that version, or nothing
     * (PACKAGE_VERSION_CHANGED when another is active now, PACKAGE_WORKFLOW_NOT_FOUND when the package is gone). A person's
     * newer-version choice (Use it for the next Workflow) is updateSessionWorkflowPackage.
     */
    async attachSessionWorkflowPackage(ownerSessionId: string, request: { ref: string; operationId: string; coordinating?: boolean; title?: string | null;
        packageId?: string | null; sha256?: string | null; newerOnly?: boolean },
        options: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null } = {}): Promise<Record<string, unknown>> {
        try {
            const host = await this._sessionForDefinitions(ownerSessionId);
            const provider = String(options.principal?.provider ?? "").trim();
            const subject = String(options.principal?.subject ?? "").trim();
            const actor = provider && subject ? { kind: "user" as const, provider, subject, display: options.principal?.displayName ?? null }
                : { kind: "system" as const, name: "management-client" };
            if ((request.packageId == null) !== (request.sha256 == null)) {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "A package version is named by both its packageId and its sha256.");
            }
            const stored = await attachSessionPackageWorkflow(host, { ownerSessionId: ownerSessionId, ref: request.ref, viewer: await this._sessionViewer(ownerSessionId),
                actor, operationId: request.operationId, by: request.coordinating ? "system" : "person",
                ...(request.coordinating ? { workflowRef: request.ref } : {}),
                ...(request.packageId != null && request.sha256 != null ? { version: { packageId: String(request.packageId), sha256: String(request.sha256) } } : {}),
                ...(request.newerOnly === true ? { newerOnly: true } : {}) });
            if (request.coordinating && request.title) await this._catalog!.updateSession(ownerSessionId, { title: request.title });
            return { ...stored.receipt, replayed: stored.replayed } as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /** P6: a person attaches the package's newer version to a locked definition, for the session's next Workflow. */
    async updateSessionWorkflowPackage(ownerSessionId: string, request: { definitionId?: string | null; name?: string | null; operationId: string },
        options: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null } | null; originatingSessionId?: string | null } = {}): Promise<Record<string, unknown>> {
        try {
            this._requirePersonCommands();
            const host = await this._sessionForDefinitions(ownerSessionId);
            await refuseSessionDefinitionFromInsideWorkflow(host.store, options.originatingSessionId);
            // Review PRS-002: refused for a session inside a Workflow before the definition is looked up (as the attach it makes).
            await requireSessionDefinitionsWritable(host, ownerSessionId);
            const reqDefId = typeof request.definitionId === "string" && request.definitionId.trim() ? request.definitionId.trim() : null;
            const reqName = typeof request.name === "string" && request.name.trim() ? request.name.trim() : null;
            if (!reqDefId && !reqName) {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID", "updateSessionWorkflowPackage needs definitionId or name.");
            }
            const storedOp = await host.store.sessionDefinitions.readStoredOperation?.<SessionAttachReceipt>(ownerSessionId, request.operationId);
            if (storedOp) {
                if (storedOp.kind !== "attach") {
                    throw new WorkflowStoreError("OPERATION_CONFLICT", `Operation ${request.operationId} was used for a different request; use another operation id.`);
                }
                const matchesId = !reqDefId || storedOp.receipt.definitionId === reqDefId;
                const matchesName = !reqName || storedOp.receipt.name === reqName;
                if (!matchesId || !matchesName) {
                    throw new WorkflowStoreError("OPERATION_CONFLICT", `Operation ${request.operationId} was used for a different request; use another operation id.`);
                }
                return { ...storedOp.receipt, replayed: true } as unknown as Record<string, unknown>;
            }
            const definition = reqDefId
                ? await host.store.sessionDefinitions.readDefinition(reqDefId)
                : await host.store.sessionDefinitions.readDefinitionByName(ownerSessionId, reqName!);
            if (reqDefId && reqName && definition && definition.ownerSessionId === ownerSessionId && definition.name !== reqName) {
                throw new WorkflowStoreError("WORKFLOW_COMMAND_INVALID",
                    `definition_id ${reqDefId} is ${definition.name}, not ${reqName}. Pass either definition_id or name, or matching values.`);
            }
            if (!definition || definition.ownerSessionId !== ownerSessionId || definition.deletedAt !== null || !definition.locked) {
                throw new WorkflowStoreError("DEFINITION_NOT_FOUND", reqName
                    ? `This session has no package Workflow Definition named ${reqName}.`
                    : "This session has no package Workflow Definition with that id.");
            }
            // S2SF-F6 / L4: only the same package's strictly greater version (PACKAGE_NOT_NEWER for a rollback or another package).
            return await this.attachSessionWorkflowPackage(ownerSessionId, { ref: definition.name, operationId: request.operationId, newerOnly: true }, options);
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    /** E2-7, P5: a person's Make a copy of a locked definition: an editable definition of the session's own, at revision 1. */
    async copySessionWorkflowDefinition(ownerSessionId: string, request: { definitionId?: string | null; name?: string | null; revision?: number | null; operationId: string },
        options: { principal?: { provider?: string | null; subject?: string | null; displayName?: string | null; email?: string | null } | null; originatingSessionId?: string | null } = {})
        : Promise<Record<string, unknown>> {
        try {
            this._requirePersonCommands();
            const host = await this._sessionForDefinitions(ownerSessionId);
            await refuseSessionDefinitionFromInsideWorkflow(host.store, options.originatingSessionId);
            const provider = String(options.principal?.provider ?? "").trim();
            const subject = String(options.principal?.subject ?? "").trim();
            const display = String(options.principal?.displayName ?? options.principal?.email ?? "").trim() || null;
            const actor = provider && subject ? { kind: "user" as const, provider, subject, display } : { kind: "system" as const, name: "management-client" };
            const stored = await copySessionPackageWorkflow(host, {
                ownerSessionId: ownerSessionId,
                definitionId: request.definitionId ?? null,
                name: request.name ?? null,
                revision: request.revision ?? null,
                actor,
                operationId: request.operationId,
                personWords: display ?? (subject || "A person"),
            });
            return { ...stored.receipt, replayed: stored.replayed } as unknown as Record<string, unknown>;
        } catch (error) {
            throw this._definitionFailure(error);
        }
    }

    async getWorkflowCapabilities(): Promise<Record<string, unknown> | null> {
        let decision: ClusterDecisionCapability | undefined;
        const store = this._catalog?.providers;
        if (store) {
            try {
                const readCredentials = typeof store.sharedCredentials === "function"
                    ? store.sharedCredentials()
                    : store.allCredentials();
                const [credentials, configured] = await Promise.all([readCredentials, store.getClusterDecisionDefault()]);
                decision = resolveClusterDecisionCapability(this._modelProviders,
                    [...credentials].sort((a, b) => a.name.localeCompare(b.name)), configured);
            } catch {
                // Decision is an optional catalog capability. A failed provider/default read must not remove the
                // ordinary Workflow capability advertisement. Admission remains fail-closed.
                decision = { available: false, defaultModel: null, models: [], reason: "cluster_decision_default_ineligible" };
            }
        }
        return workflowCapabilities({
            read: typeof this._catalog?.workflowStore === "function",
            commands: this.config?.workflowCommands ?? null,
            decision,
        });
    }

    /**
     * Session workspaces: the session's workspace view.
     * - `view.workspace`, `view.defaults`, `view.path`, `view.extraPaths` ALWAYS stay
     *   the session's own durable record from workspace events so Set dialogs,
     *   MCP `set_session_workspace`, and Workflow starts never write back `readOnly`
     *   or sandbox checkout paths.
     * - Worker (`null`) sessions read strictly in 2 SQL statements (same as main)
     *   via the single-statement `getSessionWorkspaceEventsWithSandboxHint` CTE.
     * - Managed (`dedicated` | `shared`) sessions attach a view-only `sandboxProjection`
     *   for callers with owner file access (`canReadFiles !== false`), TTL-cached per
     *   `(sandboxId, workspaceRef, lifetimeId)` with read-only fallback on provider errors.
     */
    async getSessionWorkspace(sessionId: string): Promise<SessionWorkspaceView> {
        this._ensureStarted();
        const read: { lifetimeId?: string | null } = {};
        const { view } = await this._getSessionWorkspaceWithSandbox(sessionId, read);
        return this._withOwnFolders(sessionId, await this._withFoldersToShow(sessionId, view, read.lifetimeId), read.lifetimeId);
    }

    /**
     * Adds the folders that only the tab shows (WorkspaceProvider.foldersToShow). A Worker session and a caller without
     * access to the files have no projection, and get none. They do not depend on the sandbox: they are there also when it
     * is over, when the session left it, or when its folders cannot be checked. The answer is kept for some seconds, for this
     * lifetime of the session and this sandbox. When the provider fails, the last one stays for a minute, so that an open folder
     * does not go away at once. `lifetimeId` is the one that the view was read for: a session that was made again with the same ID
     * meanwhile gives nothing to it.
     */
    private async _withFoldersToShow(sessionId: string, view: SessionWorkspaceView, lifetimeId: string | null | undefined): Promise<SessionWorkspaceView> {
        const provider = this.config.workspaceProvider;
        const projection = view.sandboxProjection;
        if (!provider?.foldersToShow || !projection || !lifetimeId) return view;
        const access = this._portalAccessHintStorage?.getStore?.();
        if (access?.sessionId === sessionId && access.lifetimeId && access.lifetimeId !== lifetimeId) return view;
        const binding = await (this._catalog as unknown as PgSessionCatalog).getSessionSandboxBinding(sessionId, lifetimeId);
        if (!binding?.sandboxId) return view;
        const key = JSON.stringify([sessionId, lifetimeId, binding.sandboxId]);
        const now = Date.now();
        let known = this._foldersToShow.get(key);
        if (!known || now - known.askedAt >= FOLDERS_TO_SHOW_CACHE_MS) {
            const before = known?.answer;
            known = {
                askedAt: now,
                answer: this._askFoldersToShow(provider, sessionId, lifetimeId, binding.sandboxId).then((folders) => ({ at: now, folders }), async () => {
                    const last = await before;
                    return last && now - last.at < FOLDERS_TO_SHOW_KEPT_MS ? last : { at: 0, folders: [] };
                }),
            };
            this._foldersToShow.delete(key);
            this._foldersToShow.set(key, known);
            if (this._foldersToShow.size > 1024) this._foldersToShow.delete(this._foldersToShow.keys().next().value!);
        }
        const { folders: shown } = await known.answer;
        return shown.length > 0 ? { ...view, sandboxProjection: { ...projection, shown } } : view;
    }

    /**
     * The sandbox of the session, for a look at its own files. Null when there is none, when it is over, or when the session with this
     * ID is not the one of `lifetimeId` any more. An old binding stays in the table, so it is the one of the session as it is now.
     */
    private async _sandboxToLookInto(sessionId: string, lifetimeId: string): Promise<ToolsSandboxRow | null> {
        const catalog = this._catalog as unknown as PgSessionCatalog | null;
        if (typeof catalog?.getSessionSandboxBinding !== "function" || typeof catalog.getToolsSandbox !== "function") return null;
        const binding = await catalog.getSessionSandboxBinding(sessionId);
        if (!binding?.sandboxId || binding.lifetimeId !== lifetimeId || binding.membershipState !== "active") return null;
        const sandbox = await catalog.getToolsSandbox(binding.sandboxId);
        return !sandbox || sandbox.overAt || sandbox.computeState === "deleting" || sandbox.computeState === "deleted" ? null : sandbox;
    }

    /** The lifetime for which the web server checked the access. Undefined for a caller in this process, who has no such check. */
    private _allowedLifetime(sessionId: string): string | undefined {
        const access = this._portalAccessHintStorage?.getStore?.();
        return access?.sessionId === sessionId ? access.lifetimeId ?? undefined : undefined;
    }

    /** The own folders of a profile. A provider without `files` has none. An answer is kept for half a minute, and for one when the next one fails. */
    private async _ownFoldersOf({ providerId, profileId }: { providerId: string; profileId: string }): Promise<readonly ToolsSandboxOwnFolder[]> {
        const provider = this._toolsSandboxProviderRegistry.get(providerId);
        if (!provider?.files) return [];
        const now = Date.now();
        let known = this._ownFolders.get(providerId);
        if (!known || now - known.askedAt >= OWN_FOLDERS_CACHE_MS) {
            const before = known?.answer;
            known = {
                askedAt: now,
                answer: raceWithTimeoutAndSignal(() => provider.listProfiles(), {
                    timeoutMs: OWN_FOLDERS_TIMEOUT_MS, makeTimeoutError: () => new Error("the sandbox provider gave no answer about its profiles"),
                }).then((profiles) => ({ at: now, folders: new Map(profiles.map((raw) => {
                    const { profileId: id, ownFolders = [] } = validateToolsSandboxProfile(raw);
                    return [id, ownFolders] as const;
                })) })).catch(async () => {
                    return (await before) ?? { at: 0, folders: new Map() };
                }),
            };
            this._ownFolders.set(providerId, known);
        }
        const { at, folders } = await known.answer;
        // Looked at for each use: time passes also while an answer is kept.
        return Date.now() - at < OWN_FOLDERS_KEPT_MS ? folders.get(profileId) ?? [] : [];
    }

    /**
     * Adds what is only in the sandbox (ToolsSandboxProfile.ownFolders and ToolsSandboxFiles.workspaceRoots). Only for a caller with access to the files, who
     * has a projection. This starts nothing and asks the sandbox nothing.
     */
    private async _withOwnFolders(sessionId: string, view: SessionWorkspaceView, lifetimeId: string | null | undefined): Promise<SessionWorkspaceView> {
        if (!view.sandboxProjection || !lifetimeId || !this._toolsSandboxProviderRegistry?.listProviders().some((provider) => provider.files)) return view;
        const allowed = this._allowedLifetime(sessionId);
        // The session or its sandbox is another one now. The folder of this host must not take the place of the one in the sandbox, not even for this one answer.
        // The view can be about a sandbox of any provider, so the roots of all count.
        const rootsOfAll = this._toolsSandboxProviderRegistry.listProviders().flatMap((provider) => provider.files?.workspaceRoots ?? []);
        const changed = (unavailable = "The sandbox of this session changes now. Refresh in a moment.", roots: readonly string[] = rootsOfAll): SessionWorkspaceView => {
            return roots.length === 0 ? view : { ...view, sandboxProjection: {
                ...view.sandboxProjection!, filesInSandbox: { roots, note: "the agent works here, read-only", instance: "", unavailable },
            } };
        };
        if (allowed && allowed !== lifetimeId) return changed();
        const before = await this._sandboxToLookInto(sessionId, lifetimeId);
        if (!before) {
            // The session is over, or it left the sandbox after the projection was made.
            const catalog = this._catalog as unknown as PgSessionCatalog;
            const binding = await catalog.getSessionSandboxBinding?.(sessionId);
            const last = binding?.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId) : null;
            if (last?.overAt && binding!.lifetimeId === lifetimeId) {
                // A provider that mounts the clone itself has its files here, also when the session is over. So only its own roots count.
                return changed(SANDBOX_SESSION_OVER_MESSAGE, this._toolsSandboxProviderRegistry.get(last.providerId)?.files?.workspaceRoots ?? []);
            }
            return changed();
        }
        const folders = await this._ownFoldersOf(before);
        // This needs no answer of the provider. A question that fails would show the folder of this host, where nobody works.
        const roots = this._toolsSandboxProviderRegistry.get(before.providerId)?.files?.workspaceRoots ?? [];
        if (folders.length + roots.length === 0) return view;
        // The provider can need a moment for its profiles, and the session can leave the sandbox meanwhile.
        const sandbox = await this._sandboxToLookInto(sessionId, lifetimeId);
        if (!sandbox || sandbox.sandboxId !== before.sandboxId) return changed();
        const note = `in the sandbox, read-only${sandbox.lifetime === "shared" ? ", shared by your sessions there" : ""}`;
        const instance = createHash("sha256").update(JSON.stringify([sessionId, lifetimeId, sandbox.sandboxId])).digest("hex").slice(0, 16);
        const state = sandbox.computeState === "running" ? {}
            : sandbox.computeState === "starting" ? { unavailable: SANDBOX_STARTING_MESSAGE } : { unavailable: SANDBOX_ASLEEP_MESSAGE, asleep: true as const };
        // A host can say "not shown yet" about the same folder. That is not true any more. Such an entry has no root: with one, it is another folder.
        const shown = view.sandboxProjection.shown?.filter(({ name, root, unavailable }) => root || !unavailable || !folders.some((folder) => folder.name === name));
        return { ...view, sandboxProjection: {
            ...view.sandboxProjection, ...(shown ? { shown } : {}), own: folders.map(({ name, path }) => ({ name, path, note, instance, ...state })),
            ...(roots.length > 0 ? { filesInSandbox: { roots, note: "the agent works here, read-only", instance, ...state } } : {}),
        } };
    }

    /**
     * One call of the Workspace tab in a folder that is only in the sandbox. It is no command: nothing is recorded, no lease is
     * taken, a sandbox that sleeps goes on sleeping, and one that is awake does not stay awake longer.
     *
     * The access was checked before, for one lifetime of the session. So the answer goes out only if the session, its sandbox and
     * the start are still the same after the read. All else, also an error that says something about a file, is withheld.
     *
     * `place`: a folder of the session whose files are in the sandbox. Without it, `call.folder` names an own folder of the profile.
     */
    private async _lookIntoSandbox(sessionId: string, call: Record<string, unknown>, config: WorkspaceFilesConfig, signal?: AbortSignal, place?: PlaceInSandbox): Promise<Record<string, any>> {
        const codes = WORKSPACE_FILE_ERROR_CODES;
        const isGit = call.op === "git";
        if (isGit && (call.what === "checkout" || call.what === "restore")) {
            throw workspaceFileError(codes.READ_ONLY, "this folder is in the sandbox, and only its agent changes it");
        }
        // One end for the whole request: the wait for its turn, the checks and the read. A late answer goes nowhere.
        const endsAt = Date.now() + (config.timeoutMs ?? DEFAULT_WORKSPACE_FILE_TIMEOUT_MS);
        const left = () => Math.max(1, endsAt - Date.now());
        const release = await acquireFileCallSlot(call.op === "read" ? "read" : SANDBOX_LOOK_OP, Math.min(config.queueWaitMs ?? DEFAULT_FILE_CALL_WAIT_MS, left()));
        try {
            return await raceWithTimeoutAndSignal((within) => this._readFromSandbox(sessionId, call, { ...config, endsAt }, within, place), {
                timeoutMs: left(), ...(signal ? { signal } : {}), makeTimeoutError: () => workspaceFileError(codes.TIMEOUT, "the sandbox gave no answer in time"),
            });
        } finally {
            release();
        }
    }

    private async _readFromSandbox(sessionId: string, call: Record<string, unknown>, config: WorkspaceFilesConfig & { endsAt: number }, signal: AbortSignal, place?: PlaceInSandbox): Promise<Record<string, any>> {
        const codes = WORKSPACE_FILE_ERROR_CODES;
        const isGit = call.op === "git";
        const unknown = () => workspaceFileError(codes.FOLDER_UNKNOWN, `the session has no folder "${String(call.folder)}"`);
        const lifetimeId = this._allowedLifetime(sessionId) ?? (await (this._catalog as unknown as PgSessionCatalog).getSessionSandboxBinding?.(sessionId))?.lifetimeId;
        const sandbox = lifetimeId ? await this._sandboxToLookInto(sessionId, lifetimeId) : null;
        const folder = place ? { name: place.name, path: place.path } : (sandbox && (await this._ownFoldersOf(sandbox)).find(({ name }) => ownFolderId(name) === call.folder));
        const files = sandbox && this._toolsSandboxProviderRegistry.get(sandbox.providerId)?.files;
        if (!lifetimeId || !sandbox || !folder || !files) throw place?.unavailable ? workspaceFileError(codes.FOLDER_UNKNOWN, place.unavailable) : unknown();
        const asleep = (state: string) => {
            const reason = state === "starting" ? SANDBOX_STARTING_MESSAGE : SANDBOX_ASLEEP_MESSAGE;
            if (!isGit) throw workspaceFileError(codes.ASLEEP, reason);
            return call.what === "repos" ? { top: false, repos: [], truncated: false, unavailable: true } : { repo: true, computeStopped: true, available: false, reason };
        };
        const { sandboxId, allocationId, providerId, profileId, profileRevision, ownerId, lifetime } = sandbox;
        if (sandbox.computeState !== "running" || !allocationId) return asleep(sandbox.computeState);
        signal.throwIfAborted();
        const reader = new SandboxFolderReader({ files, folder, ...(place?.checkout ? { checkout: { name: place.name, path: place.checkout } } : {}), binding: { sandboxId, allocationId, providerId, profileId, profileRevision, ownerId, lifetime } }, config, signal);
        const read = await (isGit ? reader.git(call) : reader.call(call)).then((answer) => ({ answer }), (error) => ({ error }));

        const now = await this._sandboxToLookInto(sessionId, lifetimeId);
        if (!now || now.sandboxId !== sandboxId || now.ownerId !== ownerId) throw unknown();
        if (now.computeState !== "running") return asleep(now.computeState);
        if (now.allocationId !== allocationId) throw workspaceFileError(codes.BUSY, "the sandbox started again meanwhile; try again");
        if ("answer" in read) return read.answer;
        if ((read.error as any)?.code === codes.ASLEEP) {
            throw workspaceFileError(codes.BUSY, "the sandbox does not answer, and may have stopped by itself. Try again, or restart the sandbox");
        }
        throw isToolsSandboxProviderError(read.error) ? workspaceFileError(codes.BUSY, "the sandbox gave no answer; try again") : read.error;
    }

    private async _askFoldersToShow(provider: WorkspaceProvider, sessionId: string, lifetimeId: string, sandboxId: string): Promise<WorkspaceFolderToShow[]> {
        const row = await this._catalog!.getSession(sessionId);
        const sandbox = await (this._catalog as unknown as PgSessionCatalog).getToolsSandbox(sandboxId);
        if (!row || row.lifetimeId !== lifetimeId || !sandbox) return [];
        const answer = await raceWithTimeoutAndSignal((signal) => provider.foldersToShow!({
            sessionId, rootSessionId: row.rootSessionId ?? sessionId, owner: row.owner ?? null, providerId: sandbox.providerId, signal,
        }), { timeoutMs: FOLDERS_TO_SHOW_TIMEOUT_MS, makeTimeoutError: () => new Error("the workspace provider gave no answer about folders to show") });
        // The provider knows only the ID of the session, so its answer can be about a newer one.
        if ((await this._catalog!.getSession(sessionId))?.lifetimeId !== lifetimeId) return [];
        const names = new Set<string>();
        return (Array.isArray(answer) ? answer : []).filter((one) => {
            const ok = typeof one?.name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(one.name) && !names.has(one.name) && typeof one.root === "string"
                && typeof one.folder === "string" && one.folder.split("/").every((part) => part !== "" && part !== "." && part !== "..");
            if (ok) names.add(one.name);
            return ok;
        });
    }

    private _makeUnavailableSandboxProjection(
        code: string,
        message: string,
        opts?: { stale?: boolean },
    ): SessionWorkspaceSandboxProjection {
        return {
            workspace: null,
            path: null,
            extraPaths: undefined,
            defaults: null,
            status: "unavailable",
            lastError: { code, message },
            commandsUnavailable: true,
            ...(opts?.stale ? { stale: true } : {}),
        };
    }

    /** `read` gets the lifetime of the session that the view is about. */
    private async _getSessionWorkspaceWithSandbox(
        sessionId: string,
        read: { lifetimeId?: string | null },
    ): Promise<{ view: SessionWorkspaceView; sandboxWorkspace?: ToolsSandboxWorkspace; computeState?: import("./tools-sandbox.js").ToolsSandboxComputeState }> {
        const types = ["session.workspace_changed", "session.workspace_unavailable", "session.workspace_available", "session.workspace_adopted", "session.workspace_defaults", "session.workspace_opened"];
        const WINDOW = 200;
        const catalog = this._catalog as unknown as PgSessionCatalog | null;
        const activeHint = this._portalAccessHintStorage?.getStore?.();

        let fetched: any[];
        let turnStarted: any[];
        let sandboxHint: {
            sessionExists: boolean;
            lifetimeId: string | null;
            kind: ToolsSandboxSelection["kind"] | null;
            sandboxId: string | null;
            membershipState: string | null;
            workingDirectory: { folder: string; relativePath: string } | null;
            ownerProvider: string | null;
            ownerSubject: string | null;
        } | null = null;

        const knownNullFromHint = Boolean(
            activeHint
            && activeHint.sessionId === sessionId
            && activeHint.toolsSandboxKind === "null",
        );
        if (!knownNullFromHint && catalog && typeof catalog.getSessionWorkspaceEventsWithSandboxHint === "function") {
            // Single-statement CTE reads workspace events AND current sandbox binding
            // metadata together — strictly 2 SQL statements total on every Worker path
            // (direct SDK, NodeSdkTransport, MCP, and PortalRuntime, cold or warm).
            // When PortalRuntime already confirmed Worker (`null`) via getSessionAccess,
            // run plain getSessionEventsBefore so Worker portal calls touch zero sandbox tables.
            const [evWithHint, ts] = await Promise.all([
                catalog.getSessionWorkspaceEventsWithSandboxHint(sessionId, Number.MAX_SAFE_INTEGER, WINDOW, types),
                catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.turn_started"]),
            ]);
            fetched = evWithHint.events;
            turnStarted = ts;
            sandboxHint = evWithHint.sandboxHint;
            read.lifetimeId = sandboxHint?.lifetimeId;
        } else {
            [fetched, turnStarted] = await Promise.all([
                this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, WINDOW, types),
                this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.turn_started"]),
            ]);
            if (knownNullFromHint) {
                this._noteKnownNullSandboxSession?.(sessionId, activeHint?.lifetimeId);
            }
        }

        const eventView = await this._buildSessionWorkspaceViewFromEvents(sessionId, fetched, turnStarted, WINDOW);

        // Non-CMS mock catalog (unit tests without sandbox tables): return record view as-is.
        if (!sandboxHint) {
            return { view: eventView };
        }
        // Unknown session row: preserve main behavior.
        if (!sandboxHint.sessionExists) {
            return { view: eventView };
        }
        // Worker session: zero extra queries, zero provider calls, no sandboxProjection!
        if (sandboxHint.kind === "null") {
            this._noteKnownNullSandboxSession?.(sessionId, sandboxHint.lifetimeId);
            return { view: eventView };
        }
        // Fresh managed binding overrides & evicts any stale cached Worker entry.
        this._knownNullSandboxSessions?.delete(sessionId);

        // Callers without owner file access (e.g. shared_read/shared_write chat viewers
        // hitting session:read getSessionWorkspace) receive the record view and NEVER trigger
        // workspace provider calls under the owner's identity. First of all: every projection below is only for the others.
        if (activeHint && activeHint.sessionId === sessionId && activeHint.canReadFiles === false) {
            return { view: eventView };
        }

        // Missing durable binding row on an existing session fails closed (unavailable),
        // never returning the owner's home view with status "ready".
        if (!sandboxHint.kind || !sandboxHint.sandboxId || typeof catalog?.getToolsSandbox !== "function") {
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "SANDBOX_BINDING_MISSING",
                        `Session "${sessionId}" is missing its durable ToolsSandbox binding.`,
                    ),
                },
            };
        }

        // Detached, revoked, or detaching members get unavailable with empty pane folders.
        if (sandboxHint.membershipState !== "active") {
            this._invalidateSandboxDescribeCache({ sandboxId: sandboxHint.sandboxId, sessionId });
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "SANDBOX_DETACHED",
                        `Session "${sessionId}" membership is ${sandboxHint.membershipState ?? "inactive"}.`,
                    ),
                },
            };
        }

        const sb = await catalog.getToolsSandbox(sandboxHint.sandboxId);
        if (!sb) {
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "SANDBOX_BINDING_MISSING",
                        `ToolsSandbox "${sandboxHint.sandboxId}" for session "${sessionId}" is missing.`,
                    ),
                },
            };
        }

        // Sandboxes that are deleting or deleted get unavailable in the pane.
        if (sb.computeState === "deleting" || sb.computeState === "deleted") {
            this._invalidateSandboxDescribeCache({ sandboxId: sb.sandboxId, sessionId });
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "SANDBOX_DELETED",
                        `Sandbox "${sb.sandboxId}" is ${sb.computeState}.`,
                    ),
                },
            };
        }

        const wp = this.config.workspaceProvider ?? null;
        // Managed session without describeForSandbox fails closed (unavailable).
        if (!wp?.describeForSandbox) {
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "WORKSPACE_UNSUPPORTED",
                        "Workspace provider does not support ToolsSandbox describeForSandbox.",
                    ),
                },
            };
        }

        const lifetimeKey = sandboxHint.lifetimeId ?? "";
        const lastGoodKey = `${sb.sandboxId}\0${sb.workspaceRef ?? ""}\0${lifetimeKey}`;

        // Prepare Dedicated effective workspace record (including pre-turn-1 creation_config.workspace).
        let dedEffWorkspace: SessionWorkspace | null = eventView.workspace ?? null;
        if (sandboxHint.kind === "dedicated" && !dedEffWorkspace && eventView.revision === 0
            && typeof catalog.getSessionCreationConfig === "function") {
            const cc = await catalog.getSessionCreationConfig(sessionId).catch(() => null);
            if (cc?.workspace && typeof cc.workspace === "object") {
                dedEffWorkspace = cc.workspace as SessionWorkspace;
            }
        }
        // A Windows session has its folder from its creation: before any workspace event, the saved
        // choice is shown (the provider verifies it below). A later change or clear is never undone.
        // TLA+: docs/formal/tools-sandbox/ToolsSandboxLifecycle.tla ListStartFolder
        let dedEffDefaults = eventView.defaults ?? null;
        const windows = sb.profileSnapshot?.sandboxOs === "windows" ? { sandboxOs: "windows" as const } : {};
        if (sandboxHint.kind === "dedicated" && "sandboxOs" in windows && !dedEffDefaults && eventView.revision === 0
            && !eventView.workspace && typeof catalog.getSessionCreationConfig === "function") {
            dedEffDefaults = readDefaultsRecord((await catalog.getSessionCreationConfig(sessionId))?.workspaceDefaults);
        }
        const revisionKey = sandboxHint.kind === "dedicated"
            ? `${eventView.revision}:${dedEffWorkspace ? `${dedEffWorkspace.root}/${dedEffWorkspace.folder ?? ""}:${Object.entries(dedEffWorkspace.extra ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v.root}/${v.folder ?? ""}`).join(",")}` : "none"}:${dedEffDefaults?.workingFolder ? `${dedEffDefaults.workingFolder.root}/${dedEffDefaults.workingFolder.folder ?? ""}` : ""}:${(dedEffDefaults?.extra ?? []).map((e) => `${e.name}=${e.root}/${e.folder ?? ""}`).sort().join(",")}`
            : `${eventView.revision}:${sb.workspaceRevision ?? ""}`;
        const cacheKey = `${lastGoodKey}\0${revisionKey}\0${sb.allocationId ?? ""}`;

        // The home sub-folder rule: a projection served without a fresh
        // describe (cache, last-good, worker events) is checked first. A
        // failed or refused check serves no folder.
        let policyOwner: SessionOwnerInfo | null | undefined;
        const homePolicyRefusal = async (projection: { workspace?: unknown; defaults?: unknown } | null | undefined) => {
            const folders = workspaceFolderRefs(projection?.workspace as any ?? null, projection?.defaults as any ?? null);
            if (folders.length === 0) return null;
            if (policyOwner === undefined) policyOwner = (await catalog.getSession(sessionId).catch(() => null))?.owner ?? null;
            return refuseManagedHomeSubFolder(wp, { sessionId, owner: policyOwner }, folders);
        };
        const serveNoFolder = (code: string, message: string): { view: SessionWorkspaceView } => {
            this._sandboxLastGoodProjection?.delete(lastGoodKey);
            this._sandboxDescribeCache?.delete(cacheKey);
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(code, message, { stale: true }),
                },
            };
        };

        // A pod with earlier folders does not run for the new ones: the portal does not use it, and it never stops it.
        const computeStateFor = (workspace: ToolsSandboxWorkspace | undefined) => (
            sb.lifetime === "dedicated" && (sb.computeState === "running" || sb.computeState === "starting")
            && workspace && sb.workspaceRevision !== null && sb.workspaceRevision !== workspace.revision
            && !onlyOptionalFoldersDiffer(sb.workspaceRevision, workspace.revision) ? "stopped" as const : sb.computeState);

        // Check short-TTL (5 s) owner describe cache BEFORE calling listRoots / describeForSandbox.
        const cached = this._sandboxDescribeCache?.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
            const blocked = await homePolicyRefusal(cached.projection);
            if (blocked) return serveNoFolder(blocked.code, blocked.message);
            const projection: SessionWorkspaceSandboxProjection = {
                ...cached.projection,
                computeState: sb.computeState,
            };
            return {
                view: { ...eventView, sandboxProjection: projection },
                sandboxWorkspace: cached.sandboxWorkspace,
                computeState: computeStateFor(cached.sandboxWorkspace),
            };
        }

        // Helper to resolve mount paths from workspaceFiles roots (+ provider listRoots if needed).
        const rootPathMap = new Map<string, string>();
        for (const r of this.config.workspaceFiles?.roots ?? []) {
            rootPathMap.set(r.name, r.path.replace(/\/+$/, ""));
        }
        if (typeof wp.listRoots === "function") {
            const listed = await wp.listRoots().catch(() => []);
            for (const r of Array.isArray(listed) ? listed : []) {
                if (r?.name && r?.path && !rootPathMap.has(r.name)) {
                    rootPathMap.set(r.name, String(r.path).replace(/\/+$/, ""));
                }
            }
        }
        const resolveMountPath = (rootName: string, folder?: string | null): string | null => {
            const rootPath = rootPathMap.get(rootName);
            if (!rootPath) return null;
            const rel = typeof folder === "string" ? folder.replace(/^\/+|\/+$/g, "") : "";
            return rel ? `${rootPath}/${rel}` : rootPath;
        };

        // One failure handler for both Shared and Dedicated.
        const handleDescribeFailure = async (code: string, message: string, policyUnverified = false): Promise<{ view: SessionWorkspaceView }> => {
            // WORKSPACE_FORBIDDEN clears all folders for BOTH Dedicated and Shared (never leak unvalidated extras/home).
            // An unchecked home sub-folder rule serves no folder either.
            if (code === "WORKSPACE_FORBIDDEN" || policyUnverified) {
                return serveNoFolder(code, message);
            }
            // Fall back to last-good projection for READS only when its revisionKey matches
            // the current workspace revision; drop stale entries from an earlier revision.
            const lastGood = this._sandboxLastGoodProjection?.get(lastGoodKey);
            if (lastGood && lastGood.revisionKey === revisionKey) {
                const blocked = await homePolicyRefusal(lastGood.projection);
                if (blocked) return serveNoFolder(blocked.code, blocked.message);
                return {
                    view: {
                        ...eventView,
                        sandboxProjection: {
                            ...lastGood.projection,
                            stale: true,
                            commandsUnavailable: true,
                            computeState: sb.computeState,
                            lastError: { code, message },
                        },
                    },
                };
            }
            if (lastGood && lastGood.revisionKey !== revisionKey) {
                this._sandboxLastGoodProjection?.delete(lastGoodKey);
            }
            // No matching last-good projection: a Dedicated session opens ONLY folders that
            // a worker reported for this session in its events (eventView.path, eventView.extraPaths,
            // eventView.defaults). NEVER compute a path from creation_config or resolveMountPath.
            // With no worker-reported folder (and always for Shared), return unavailable.
            if (sandboxHint!.kind === "dedicated") {
                const hasWorkerWorkPath = Boolean(
                    eventView.workspace
                    && typeof eventView.path === "string"
                    && eventView.path.length > 0,
                );
                const workerExtra: NonNullable<SessionWorkspace["extra"]> = {};
                const workerExtraPaths: Record<string, string> = {};
                if (eventView.workspace?.extra && eventView.extraPaths) {
                    for (const [name, ex] of Object.entries(eventView.workspace.extra)) {
                        const reported = eventView.extraPaths[name];
                        if (typeof reported === "string" && reported.length > 0) {
                            workerExtra[name] = ex;
                            workerExtraPaths[name] = reported;
                        }
                    }
                }
                const hasWorkerExtras = Object.keys(workerExtraPaths).length > 0;
                const hasWorkerDefaults = Boolean(
                    eventView.defaults
                    && (eventView.defaults.workingFolder || (eventView.defaults.extra?.length ?? 0) > 0),
                );
                if (hasWorkerWorkPath || hasWorkerExtras || hasWorkerDefaults) {
                    const projWorkspace = (hasWorkerWorkPath || hasWorkerExtras) && eventView.workspace
                        ? {
                            schema: 1 as const,
                            root: eventView.workspace.root,
                            ...(eventView.workspace.folder ? { folder: eventView.workspace.folder } : {}),
                            ...(hasWorkerExtras ? { extra: workerExtra } : {}),
                        }
                        : null;
                    const blocked = await homePolicyRefusal({ workspace: projWorkspace, defaults: hasWorkerDefaults ? eventView.defaults : null });
                    if (blocked) return serveNoFolder(blocked.code, blocked.message);
                    return {
                        view: {
                            ...eventView,
                            sandboxProjection: {
                                workspace: projWorkspace,
                                path: hasWorkerWorkPath ? eventView.path : null,
                                ...(hasWorkerExtras ? { extraPaths: workerExtraPaths } : { extraPaths: undefined }),
                                defaults: hasWorkerDefaults ? (eventView.defaults ?? null) : null,
                                status: "ready",
                                lastError: { code, message },
                                stale: true,
                                commandsUnavailable: true,
                                computeState: sb.computeState,
                                ...windows,
                            },
                        },
                    };
                }
            }
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(code, message, { stale: true }),
                },
            };
        };

        const storeProjectionCache = (
            projection: SessionWorkspaceSandboxProjection,
            sandboxWorkspace?: ToolsSandboxWorkspace,
        ) => {
            // The live state never comes from the 5 s describe cache or the last-good projection: every cache hit
            // takes it from the sandbox row.
            const { commandsUnavailable: _cu, computeState: _cs, ...baseProjection } = projection;
            if (this._sandboxDescribeCache) {
                if (this._sandboxDescribeCache.size >= 1024) {
                    const oldest = this._sandboxDescribeCache.keys().next().value;
                    if (oldest !== undefined) this._sandboxDescribeCache.delete(oldest);
                }
                this._sandboxDescribeCache.set(cacheKey, {
                    sandboxId: sb.sandboxId,
                    sessionId,
                    projection: baseProjection,
                    sandboxWorkspace,
                    expiresAt: Date.now() + PilotSwarmManagementClient.SANDBOX_DESCRIBE_CACHE_TTL_MS,
                });
            }
            if (projection.status !== "unavailable" && this._sandboxLastGoodProjection) {
                if (this._sandboxLastGoodProjection.size >= 1024) {
                    const oldest = this._sandboxLastGoodProjection.keys().next().value;
                    if (oldest !== undefined) this._sandboxLastGoodProjection.delete(oldest);
                }
                this._sandboxLastGoodProjection.set(lastGoodKey, {
                    sandboxId: sb.sandboxId,
                    sessionId,
                    revisionKey,
                    projection: baseProjection,
                    sandboxWorkspace,
                });
            }
        };

        if (sandboxHint.kind === "shared") {
            // Shared sandbox without a retained workspaceRef fails closed (unavailable).
            if (!sb.workspaceRef) {
                return {
                    view: {
                        ...eventView,
                        sandboxProjection: this._makeUnavailableSandboxProjection(
                            "SANDBOX_BINDING_MISSING",
                            `Shared sandbox "${sb.sandboxId}" is missing its retained workspace reference.`,
                        ),
                    },
                };
            }
            // Verify canonical session owner matches sandbox owner BEFORE describing.
            const sessionOwner = sandboxHint.ownerProvider && sandboxHint.ownerSubject
                ? { provider: sandboxHint.ownerProvider, subject: sandboxHint.ownerSubject }
                : null;
            if (!sessionOwner || canonicalToolsSandboxOwnerId(sessionOwner) !== sb.ownerId) {
                return {
                    view: {
                        ...eventView,
                        sandboxProjection: this._makeUnavailableSandboxProjection(
                            "WORKSPACE_FORBIDDEN",
                            `Session "${sessionId}" owner does not match shared sandbox "${sb.sandboxId}" owner.`,
                        ),
                    },
                };
            }
            // Preserve owner.email from session row when describing Shared sandbox folders.
            const fullSessionRow = await catalog.getSession(sessionId).catch(() => null);
            const describeOwner = normalizeWorkspaceSandboxOwner(fullSessionRow?.owner)
                ?? normalizeWorkspaceSandboxOwner(sessionOwner)!;

            let described: Awaited<ReturnType<typeof describeWorkspaceForSandbox>>;
            try {
                described = await describeWorkspaceForSandbox(wp, {
                    owner: describeOwner,
                    target: {
                        lifetime: "shared",
                        sandboxId: sb.sandboxId,
                        workspaceRef: sb.workspaceRef,
                        ...(sandboxHint.workingDirectory ? { workingDirectory: sandboxHint.workingDirectory } : {}),
                    },
                    providerId: sb.providerId,
                    profileId: sb.profileId,
                    profileRevision: sb.profileRevision,
                    signal: new AbortController().signal,
                });
            } catch (err: any) {
                return handleDescribeFailure(
                    typeof err?.code === "string" && err.code ? err.code : "WORKSPACE_UNAVAILABLE",
                    String(err?.message ?? err),
                );
            }
            if (!described.ok) {
                return handleDescribeFailure(described.code, described.message, described.policyUnverified === true);
            }
            const notInPod = startedWithoutFolders(sb) ? described.folderSpecs : undefined;
            if (!described.workspace || notInPod) {
                const projection: SessionWorkspaceSandboxProjection = {
                    workspace: null,
                    path: null,
                    extraPaths: undefined,
                    defaults: null,
                    status: "none",
                    lastError: null,
                    ...missingFoldersOf([...(notInPod ?? []), ...(described.missing ?? [])]),
                };
                storeProjectionCache(projection);
                return { view: { ...eventView, sandboxProjection: projection } };
            }

            // A Shared provider that omits folderSpecs means unavailable — NEVER guess from unretained sb.workspaceSpec!
            if (!Array.isArray(described.folderSpecs) || described.folderSpecs.length === 0) {
                return {
                    view: {
                        ...eventView,
                        sandboxProjection: this._makeUnavailableSandboxProjection(
                            "WORKSPACE_UNSUPPORTED",
                            "Workspace provider did not return retained folderSpecs for this shared sandbox.",
                        ),
                    },
                };
            }

            // A folder is shown when it is here now, and the pod has it.
            const inPod = new Set(foldersOfPod(described.workspace, sb.podWorkspace).folders.map((f) => f.name));
            const sbFoldersByName = new Map(described.workspace.folders.filter((f) => inPod.has(f.name)).map((f) => [f.name, f]));
            const workFolderName = described.workspace.workingDirectory?.folder ?? null;
            const workingRelativePath = described.workspace.workingDirectory?.relativePath ?? "";

            let projWorkspace: SessionWorkspaceSandboxProjection["workspace"] = null;
            let workingPath: string | null = null;
            let projDefaults: SessionWorkspaceSandboxProjection["defaults"] = null;
            const extraRecord: Record<string, { root: string; folder?: string; required?: boolean } & FolderAccess> = {};
            const extraPaths: Record<string, string> = {};
            const defaultExtras: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean } & FolderAccess> = [];

            for (const spec of described.folderSpecs) {
                const sbFolder = sbFoldersByName.get(spec.name)
                    ?? (spec.isWorking && workFolderName ? sbFoldersByName.get(workFolderName) : undefined);
                if (!sbFolder) continue;
                const folderRel = typeof spec.folder === "string" && spec.folder.length > 0 ? spec.folder : undefined;
                const mountPath = resolveMountPath(spec.root, folderRel);
                const readOnlyFlag = folderAccessOf(sbFolder);

                if (spec.isWorking && !projWorkspace && !projDefaults?.workingFolder) {
                    if (spec.home === true) {
                        projDefaults = {
                            workingFolder: {
                                name: spec.name,
                                root: spec.root,
                                ...(folderRel ? { folder: folderRel } : {}),
                                required: spec.required,
                                ...readOnlyFlag,
                            },
                            extra: defaultExtras,
                        };
                    } else {
                        projWorkspace = {
                            schema: 1,
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            ...readOnlyFlag,
                        };
                        workingPath = mountPath ?? (folderRel || spec.root);
                    }
                } else {
                    if (spec.home === true) {
                        defaultExtras.push({
                            name: spec.name,
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            home: true,
                            required: spec.required,
                            ...readOnlyFlag,
                        });
                    } else {
                        extraRecord[spec.name] = {
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            required: spec.required,
                            ...readOnlyFlag,
                        };
                        if (mountPath) extraPaths[spec.name] = mountPath;
                    }
                }
            }

            if (projWorkspace && Object.keys(extraRecord).length > 0) {
                projWorkspace = { ...projWorkspace, extra: extraRecord };
            } else if (!projWorkspace && Object.keys(extraRecord).length > 0) {
                for (const [name, ex] of Object.entries(extraRecord)) {
                    defaultExtras.push({
                        name,
                        root: ex.root,
                        ...(ex.folder ? { folder: ex.folder } : {}),
                        required: ex.required,
                        ...folderAccessOf(ex),
                    });
                }
            }
            if (!projDefaults && defaultExtras.length > 0) {
                projDefaults = { workingFolder: null, extra: defaultExtras };
            }

            const projection: SessionWorkspaceSandboxProjection = {
                workspace: projWorkspace,
                path: projWorkspace ? workingPath : null,
                ...(Object.keys(extraPaths).length > 0 ? { extraPaths } : { extraPaths: undefined }),
                defaults: projDefaults,
                status: projWorkspace || projDefaults?.workingFolder || (projDefaults?.extra && projDefaults.extra.length > 0) ? "ready" : "none",
                lastError: null,
                ...missingFoldersOf(described.folderSpecs.filter((spec) => !spec.isWorking && !spec.required && !sbFoldersByName.has(spec.name))),
                computeState: sb.computeState,
                ...windows,
                ...(workingRelativePath ? { workingRelativePath } : {}),
            };
            storeProjectionCache(projection, described.workspace);
            return {
                view: { ...eventView, sandboxProjection: projection },
                sandboxWorkspace: described.workspace,
                computeState: sb.computeState,
            };
        }

        // Dedicated sandbox: describe strictly the folders pinned for this Dedicated sandbox.
        if (!hasSandboxFolders(dedEffWorkspace, dedEffDefaults)) {
            const projection: SessionWorkspaceSandboxProjection = {
                workspace: null,
                path: null,
                extraPaths: undefined,
                defaults: null,
                status: "none",
                lastError: null,
                computeState: sb.computeState,
            };
            return { view: { ...eventView, sandboxProjection: projection }, computeState: sb.computeState };
        }
        const row = await catalog.getSession(sessionId);
        const owner = normalizeWorkspaceSandboxOwner(row?.owner);
        if (!row || !owner) {
            return {
                view: {
                    ...eventView,
                    sandboxProjection: this._makeUnavailableSandboxProjection(
                        "WORKSPACE_FORBIDDEN",
                        `Session "${sessionId}" owner is unavailable.`,
                    ),
                },
            };
        }
        let described: Awaited<ReturnType<typeof describeWorkspaceForSandbox>>;
        try {
            described = await describeWorkspaceForSandbox(wp, {
                owner,
                target: {
                    lifetime: "dedicated",
                    sandboxId: sb.sandboxId,
                    sessionId,
                    rootSessionId: row.rootSessionId ?? sessionId,
                    workspace: dedEffWorkspace,
                    defaults: dedEffDefaults,
                },
                providerId: sb.providerId,
                profileId: sb.profileId,
                profileRevision: sb.profileRevision,
                signal: new AbortController().signal,
            });
        } catch (err: any) {
            return handleDescribeFailure(
                typeof err?.code === "string" && err.code ? err.code : "WORKSPACE_UNAVAILABLE",
                String(err?.message ?? err),
            );
        }
        if (!described.ok) {
            return handleDescribeFailure(described.code, described.message, described.policyUnverified === true);
        }
        // Without a folder that the person chose, the next start is the first that can have the home.
        const notInPod = startedWithoutFolders(sb) && !dedEffWorkspace ? described.folderSpecs : undefined;
        if (!described.workspace || notInPod) {
            const projection: SessionWorkspaceSandboxProjection = {
                workspace: null,
                path: null,
                extraPaths: undefined,
                defaults: null,
                status: "none",
                lastError: null,
                ...missingFoldersOf([...(notInPod ?? []), ...(described.missing ?? [])]),
            };
            storeProjectionCache(projection);
            return { view: { ...eventView, sandboxProjection: projection } };
        }

        const inPod = new Set(foldersOfPod(described.workspace, sb.podWorkspace).folders.map((f) => f.name));
        const sbFoldersByName = new Map(described.workspace.folders.filter((f) => inPod.has(f.name)).map((f) => [f.name, f]));
        const workFolderName = described.workspace.workingDirectory?.folder ?? "work";
        const workingRelativePath = described.workspace.workingDirectory?.relativePath ?? "";
        let nextWorkspace: SessionWorkspaceSandboxProjection["workspace"] = null;
        let nextPath: string | null = null;
        const nextExtraPaths: Record<string, string> = {};
        let nextDefaults: SessionWorkspaceSandboxProjection["defaults"] = null;

        // ONE rule for the whole projection (success & failure): every opened folder
        // comes ONLY from the provider's verified `folderSpecs` or from worker-reported events
        // (`eventView.path` / `eventView.extraPaths` / `eventView.defaults`). NEVER compute an
        // extra path from an unchecked record value and NEVER match record extras by name.
        if (Array.isArray(described.folderSpecs)) {
            const extraRecord: Record<string, { root: string; folder?: string; required?: boolean } & FolderAccess> = {};
            const defaultExtras: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean } & FolderAccess> = [];
            for (const spec of described.folderSpecs) {
                const sbFolder = sbFoldersByName.get(spec.name)
                    ?? (spec.isWorking && workFolderName ? sbFoldersByName.get(workFolderName) : undefined);
                if (!sbFolder) continue;
                const folderRel = typeof spec.folder === "string" && spec.folder.length > 0 ? spec.folder : undefined;
                const mountPath = resolveMountPath(spec.root, folderRel);
                const readOnlyFlag = folderAccessOf(sbFolder);

                if (spec.isWorking && !nextWorkspace && !nextDefaults?.workingFolder) {
                    if (spec.home === true) {
                        nextDefaults = {
                            workingFolder: {
                                name: spec.name,
                                root: spec.root,
                                ...(folderRel ? { folder: folderRel } : {}),
                                required: spec.required,
                                ...readOnlyFlag,
                            },
                            extra: defaultExtras,
                        };
                    } else {
                        nextWorkspace = {
                            schema: 1,
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            ...readOnlyFlag,
                        };
                        nextPath = mountPath ?? (folderRel || spec.root);
                    }
                } else {
                    if (spec.home === true) {
                        defaultExtras.push({
                            name: spec.name,
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            home: true,
                            required: spec.required,
                            ...readOnlyFlag,
                        });
                    } else {
                        extraRecord[spec.name] = {
                            root: spec.root,
                            ...(folderRel ? { folder: folderRel } : {}),
                            required: spec.required,
                            ...readOnlyFlag,
                        };
                        if (mountPath) nextExtraPaths[spec.name] = mountPath;
                    }
                }
            }
            if (Object.keys(extraRecord).length > 0) {
                if (nextWorkspace) {
                    nextWorkspace.extra = extraRecord;
                } else {
                    for (const [name, ex] of Object.entries(extraRecord)) {
                        defaultExtras.push({ name, ...ex });
                    }
                }
            }
            if (!nextDefaults && defaultExtras.length > 0) {
                nextDefaults = { workingFolder: null, extra: defaultExtras };
            }
        } else {
            // Strict rule: provider omitted folderSpecs for Dedicated -> open ONLY
            // worker-reported folders (`eventView.path`, `eventView.extraPaths`, `eventView.defaults`).
            // Never call resolveMountPath on record/creation_config values and never name-match extras.
            // Without any worker-reported folder (e.g. before turn 1), return unavailable!
            const hasWorkerWorkPath = Boolean(
                eventView.workspace
                && typeof eventView.path === "string"
                && eventView.path.length > 0,
            );
            const workerExtra: Record<string, { root: string; folder?: string; required?: boolean } & FolderAccess> = {};
            if (eventView.workspace?.extra && eventView.extraPaths) {
                for (const [name, ex] of Object.entries(eventView.workspace.extra)) {
                    const reported = eventView.extraPaths[name];
                    if (typeof reported === "string" && reported.length > 0) {
                        const exSb = sbFoldersByName.get(name);
                        workerExtra[name] = {
                            ...ex,
                            ...folderAccessOf(exSb),
                        };
                        nextExtraPaths[name] = reported;
                    }
                }
            }
            const hasWorkerExtras = Object.keys(workerExtra).length > 0;
            if ((hasWorkerWorkPath || hasWorkerExtras) && eventView.workspace) {
                const workSb = sbFoldersByName.get(workFolderName) ?? sbFoldersByName.get("work");
                nextWorkspace = {
                    schema: 1,
                    root: eventView.workspace.root,
                    ...(eventView.workspace.folder ? { folder: eventView.workspace.folder } : {}),
                    ...folderAccessOf(workSb),
                    ...(hasWorkerExtras ? { extra: workerExtra } : {}),
                };
                nextPath = hasWorkerWorkPath ? eventView.path : null;
            }
            const reportedDefaults = eventView.defaults ?? null;
            if (reportedDefaults) {
                let nextWorkDefault = null as NonNullable<SessionWorkspaceSandboxProjection["defaults"]>["workingFolder"];
                if (!nextWorkspace && reportedDefaults.workingFolder) {
                    const defWorkName = reportedDefaults.workingFolder.name ?? "home";
                    const defWorkSb = sbFoldersByName.get(defWorkName) ?? sbFoldersByName.get(workFolderName);
                    if (defWorkSb) {
                        nextWorkDefault = {
                            ...reportedDefaults.workingFolder,
                            ...folderAccessOf(defWorkSb),
                        };
                    }
                }
                const nextDefExtras: Array<{ name: string; root: string; folder?: string; home?: true; required?: boolean } & FolderAccess> = [];
                for (const ex of reportedDefaults.extra ?? []) {
                    const exSb = sbFoldersByName.get(ex.name);
                    nextDefExtras.push({
                        ...ex,
                        ...folderAccessOf(exSb),
                    });
                }
                if (nextWorkDefault || nextDefExtras.length > 0) {
                    nextDefaults = {
                        workingFolder: nextWorkDefault,
                        extra: nextDefExtras,
                        ...(reportedDefaults.skipped ? { skipped: reportedDefaults.skipped } : {}),
                    };
                }
            }
            if (!nextWorkspace && !nextDefaults?.workingFolder && !(nextDefaults?.extra && nextDefaults.extra.length > 0)) {
                return {
                    view: {
                        ...eventView,
                        sandboxProjection: this._makeUnavailableSandboxProjection(
                            "WORKSPACE_UNSUPPORTED",
                            "Workspace provider did not return folderSpecs and no worker-reported folders are open yet.",
                        ),
                    },
                    sandboxWorkspace: described.workspace,
                };
            }
        }

        const projection: SessionWorkspaceSandboxProjection = {
            workspace: nextWorkspace,
            path: nextWorkspace ? nextPath : null,
            ...(Object.keys(nextExtraPaths).length > 0 ? { extraPaths: nextExtraPaths } : { extraPaths: undefined }),
            defaults: nextDefaults,
            status: nextWorkspace || nextDefaults?.workingFolder || (nextDefaults?.extra && nextDefaults.extra.length > 0) ? "ready" : "none",
            lastError: null,
            ...missingFoldersOf([...(described.missing ?? []), ...(described.folderSpecs ?? []).filter((spec) => !spec.isWorking && !sbFoldersByName.has(spec.name))]),
            computeState: sb.computeState,
            ...windows,
            ...(workingRelativePath ? { workingRelativePath } : {}),
        };
        storeProjectionCache(projection, described.workspace);
        return {
            view: { ...eventView, sandboxProjection: projection },
            sandboxWorkspace: described.workspace,
            computeState: computeStateFor(described.workspace),
        };
    }

    /** Whether the running pod of a Dedicated session has these folders already, so that a change to them restarts nothing. */
    private async _sandboxHasFolders(sessionId: string, next: SessionWorkspace | null, extraMode: "keep" | "replace"): Promise<boolean> {
        const provider = this.config.workspaceProvider;
        if (!provider?.describeForSandbox) return false;
        try {
            const catalog = this._catalog as unknown as PgSessionCatalog;
            const [view, row, binding] = await Promise.all([
                this._getSessionWorkspaceFromEvents(sessionId), catalog.getSession(sessionId), catalog.requireSessionSandboxBinding(sessionId),
            ]);
            const sandbox = binding.sandboxId ? await catalog.getToolsSandbox(binding.sandboxId) : null;
            const owner = normalizeWorkspaceSandboxOwner(row?.owner);
            if (!sandbox || !owner) return false;
            const extra = extraMode === "keep" ? view.workspace?.extra : undefined;
            const described = await describeWorkspaceForSandbox(provider, {
                owner,
                target: {
                    lifetime: "dedicated", sandboxId: sandbox.sandboxId, sessionId, rootSessionId: row?.rootSessionId ?? sessionId,
                    workspace: next && extra ? { ...next, extra } : next, defaults: view.defaults ?? null,
                },
                providerId: sandbox.providerId, profileId: sandbox.profileId, profileRevision: sandbox.profileRevision, signal: AbortSignal.timeout(15_000),
            });
            if (!described.ok) return false;
            const revision = sandboxFoldersRevision(described.workspace);
            return revision === sandbox.workspaceRevision || onlyOptionalFoldersDiffer(sandbox.workspaceRevision, revision) !== null;
        } catch {
            return false;
        }
    }

    private async _getSessionWorkspaceFromEvents(sessionId: string): Promise<SessionWorkspaceView> {
        const types = ["session.workspace_changed", "session.workspace_unavailable", "session.workspace_available", "session.workspace_adopted", "session.workspace_defaults", "session.workspace_opened"];
        const WINDOW = 200;
        const [fetched, turnStarted] = await Promise.all([
            this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, WINDOW, types),
            this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, ["session.turn_started"]),
        ]);
        return this._buildSessionWorkspaceViewFromEvents(sessionId, fetched, turnStarted, WINDOW);
    }

    private async _buildSessionWorkspaceViewFromEvents(
        sessionId: string,
        fetched: any[],
        turnStarted: any[],
        WINDOW: number,
    ): Promise<SessionWorkspaceView> {
        // More than a window of later events (a folder that stays away writes one for each try) must not hide what the session has.
        const hidden = fetched.length < WINDOW ? [] : ["session.workspace_changed", "session.workspace_defaults", "session.workspace_opened"]
            .filter((type) => !fetched.some((event) => event.eventType === type));
        const older = await Promise.all(hidden.map((type) => this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 1, [type])));
        const events = [...older.flat(), ...fetched]
            .sort((a: any, b: any) => Number(a.seq) - Number(b.seq));
        const latest = (type: string) => [...events].reverse().find((e: any) => e.eventType === type) as any;
        const changed = latest("session.workspace_changed");
        const workspace = (changed?.data?.workspace ?? null) as SessionWorkspace | null;
        const revision = Number(changed?.data?.revision ?? 0) || 0;
        // The revision the last turn ran under: the newest change before
        // that turn started. `adopted` and `defaults` are written by turns,
        // so a change from outside shows in `revision` before they follow.
        let turnRevision: number | null = null;
        const lastTurn = turnStarted.find((e: any) => e.eventType === "session.turn_started") as any;
        if (lastTurn) {
            const turnSeq = Number(lastTurn.seq);
            let before = [...events].reverse().find((e: any) => e.eventType === "session.workspace_changed" && Number(e.seq) < turnSeq) as any;
            if (!before && fetched.length >= WINDOW) {
                // The window may not reach back to that turn: ask for the one event.
                const [earlier] = await this._catalog!.getSessionEventsBefore(sessionId, turnSeq, 1, ["session.workspace_changed"]);
                before = earlier?.eventType === "session.workspace_changed" ? earlier : undefined;
            }
            turnRevision = Number(before?.data?.revision ?? 0) || 0;
        }
        const unavailable = latest("session.workspace_unavailable");
        const available = latest("session.workspace_available");
        const boundary = Math.max(Number(available?.seq ?? 0), Number(changed?.seq ?? 0));
        const held = Boolean(workspace && unavailable && Number(unavailable.seq) > boundary);
        let heldPrompts = 0;
        if (held) {
            const users = await this._catalog!.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 200, ["user.message"]);
            heldPrompts = users.filter((e: any) => Number(e.seq) > boundary && e.data?.workspaceQueued === true).length;
        }
        const adopted = latest("session.workspace_adopted");
        // Section 4.11: the default folders of the last turn that changed them.
        const defaults = readDefaultsRecord(latest("session.workspace_defaults")?.data);
        // Paths, from the changes in order. A path holds while its folder
        // stays the same: the working folder's path survives a change of
        // extra folders only, and an extra folder that moved without a
        // reported path has none (section 4.10). A turn that opened the
        // record's folders (session.workspace_opened) gives their paths for
        // the revision it ran under; a folder the session was created with
        // has its path only there.
        const folderKey = (folder: any) => (folder && typeof folder === "object" ? `${folder.root}\0${folder.folder ?? ""}` : "");
        const own = (map: any, name: string) => (map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, name) ? map[name] : undefined);
        let path: string | null = null;
        let pathFolder = "";
        const extraPaths: Record<string, string> = {};
        const extraFolders: Record<string, string> = {};
        let currentRecord: any = null;
        let currentRevision = 0;
        for (const event of events) {
            const data = (event as any).data ?? {};
            if ((event as any).eventType === "session.workspace_opened") {
                if (!currentRecord || Number(data.revision) !== currentRevision) continue;
                if (typeof data.path === "string") path = data.path;
                if (data.extraPaths && typeof data.extraPaths === "object") {
                    for (const [name, value] of Object.entries(data.extraPaths)) {
                        if (typeof value !== "string" || !own(currentRecord.extra, name)) continue;
                        extraPaths[name] = value;
                        extraFolders[name] = folderKey(own(currentRecord.extra, name));
                    }
                }
                continue;
            }
            if ((event as any).eventType !== "session.workspace_changed") continue;
            const record = data.workspace && typeof data.workspace === "object" ? data.workspace : null;
            currentRecord = record;
            currentRevision = Number(data.revision) || 0;
            const key = folderKey(record);
            if (key !== pathFolder) {
                path = null;
                pathFolder = key;
            }
            if (typeof data.path === "string") path = data.path;
            for (const name of Object.keys(extraPaths)) {
                if (folderKey(own(record?.extra, name)) !== extraFolders[name]) {
                    delete extraPaths[name];
                    delete extraFolders[name];
                }
            }
            if (data.extraPaths && typeof data.extraPaths === "object") {
                for (const [name, value] of Object.entries(data.extraPaths)) {
                    if (typeof value !== "string" || !own(record?.extra, name)) continue;
                    extraPaths[name] = value;
                    extraFolders[name] = folderKey(own(record?.extra, name));
                }
            }
        }
        return {
            workspace,
            revision,
            turnRevision,
            path: workspace ? path : null,
            ...(Object.keys(extraPaths).length > 0 ? { extraPaths } : {}),
            status: !workspace ? "none" : held ? "unavailable" : "ready",
            lastError: held
                ? {
                    code: String(unavailable.data?.code ?? "WORKSPACE_UNAVAILABLE"),
                    message: String(unavailable.data?.message ?? ""),
                    ...(unavailable.data?.workerNodeId ? { workerNodeId: String(unavailable.data.workerNodeId) } : {}),
                    ...(unavailable.createdAt ? { at: new Date(unavailable.createdAt).toISOString() } : {}),
                }
                : null,
            heldPrompts,
            adopted: adopted?.data
                ? {
                    agents: Array.isArray(adopted.data.agents) ? adopted.data.agents : [],
                    skills: Array.isArray(adopted.data.skills) ? adopted.data.skills : [],
                    skipped: Array.isArray(adopted.data.skipped) ? adopted.data.skipped : [],
                }
                : null,
            defaults,
        };
    }

    /**
     * Session workspace files (the portal's Workspace pane): the session's
     * folders, whether this process serves them, the size limit, and the
     * names of the roots this process serves (the Set dialog lists them).
     * `enabled` is false when no `workspaceFiles` config was given.
     */
    async listSessionWorkspaceFolders(sessionId: string): Promise<{ enabled: boolean; maxBytes: number; git: boolean; folders: WorkspaceFileFolder[]; roots: string[]; computeState?: string }> {
        this._ensureStarted();
        const config = this.config.workspaceFiles ?? null;
        // Git info in the Workspace tab runs on the canvas commands' runner.
        const gitConfigured = Boolean(this.config.canvasCommands?.allow?.includes("git"));
        if (!config) return { enabled: false, maxBytes: DEFAULT_WORKSPACE_FILE_MAX_BYTES, git: false, folders: [], roots: [] };
        const view = await this.getSessionWorkspace(sessionId);
        const windows = view.sandboxProjection?.sandboxOs === "windows";
        const git = gitConfigured && !windows && view.sandboxProjection?.commandsUnavailable !== true;
        const folders = workspaceFileFolders(view, config).map((folder) => {
            if (folder.shown || folder.inSandbox) folder = { ...folder, git: gitConfigured };
            if (!folder.available || folder.inSandbox) return folder;
            const { base } = resolveWorkspaceFileFolder([folder], folder.id, config);
            return { ...folder, base, ...(windows && !folder.shown ? { displayPath: workerPathToWindowsSandboxPath(base) } : {}) };
        });
        const computeState = view.sandboxProjection?.computeState;
        return {
            enabled: true,
            maxBytes: config.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES,
            git,
            folders,
            roots: config.roots.map((root) => root.name),
            ...(computeState ? { computeState } : {}),
        };
    }

    /**
     * @internal Carry the already-fetched `SessionAccessSnapshot` (which JOINs
     * `session_sandbox_bindings` in the same SQL round-trip) across portal file,
     * Git, and canvas calls so Worker sessions execute ZERO extra DB queries
     * and non-owner readers skip workspace provider calls.
     */
    private _runWithPortalAccessHint<T>(
        sessionId: string,
        snapshot: {
            lifetimeId?: string | null;
            toolsSandboxKind?: ToolsSandboxSelection["kind"] | null;
            toolsSandboxMembershipState?: string | null;
            canReadFiles?: boolean;
        } | null | undefined,
        fn: () => Promise<T>,
    ): Promise<T> {
        if (!snapshot || (snapshot.toolsSandboxKind === undefined && snapshot.canReadFiles === undefined)) {
            return fn();
        }
        return this._portalAccessHintStorage.run({
            sessionId,
            lifetimeId: snapshot.lifetimeId ?? null,
            toolsSandboxKind: snapshot.toolsSandboxKind ?? null,
            toolsSandboxMembershipState: snapshot.toolsSandboxMembershipState ?? null,
            ...(snapshot.canReadFiles !== undefined ? { canReadFiles: snapshot.canReadFiles } : {}),
        }, fn);
    }

    /**
     * Resolve whether a session is Worker (`"null"`) or managed (`"dedicated" | "shared"`),
     * enforcing detached-membership refusal AND fail-closed `SANDBOX_BINDING_MISSING`
     * with ZERO extra DB queries on Worker sessions routed through PortalRuntime.
     */
    private async _resolvePortalSessionSandbox(
        sessionId: string,
        opts?: {
            requireWritable?: boolean;
            workspaceViewHint?: unknown;
        },
    ): Promise<"null" | "dedicated" | "shared"> {
        const requireWritable = opts?.requireWritable === true;
        const activeHint = this._portalAccessHintStorage?.getStore();
        let kind: "null" | "dedicated" | "shared" | null | undefined;
        let membershipState: string | null | undefined;

        if (activeHint && activeHint.sessionId === sessionId) {
            kind = activeHint.toolsSandboxKind;
            membershipState = activeHint.toolsSandboxMembershipState;
        } else {
            const hasRealSandboxCatalog = typeof (this._catalog as any)?.requireSessionSandboxBinding === "function";
            if (!hasRealSandboxCatalog) {
                // Non-sandbox unit mock catalog: honor explicit test hint if supplied, else control channel, else null.
                const h = opts?.workspaceViewHint;
                if (h === "null" || h === "dedicated" || h === "shared") return h;
                const controlHost = this._toolsSandboxControl ?? this.config.toolsSandboxControl ?? null;
                if (!controlHost) return "null";
                return (await controlHost.channel.isManagedSession(sessionId)) ? "shared" : "null";
            }
            // Real CMS catalog (direct SDK call outside PortalRuntime): read authoritative
            // joined SessionRow via getSession() — never trust workspaceView.toolsSandboxKind.
            const row = await this._catalog!.getSession(sessionId);
            if (!row) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" was not found or has no durable sandbox binding.`,
                });
            }
            kind = row.toolsSandboxKind ?? row.toolsSandbox?.kind ?? null;
            membershipState = row.toolsSandbox?.membershipState ?? null;
            // If getSession row lacked a binding join (missing row in session_sandbox_bindings), fail closed!
            if (kind === null || kind === undefined) {
                throw new ToolsSandboxError({
                    code: "SANDBOX_BINDING_MISSING",
                    retryable: false,
                    message: `Session "${sessionId}" is missing its durable ToolsSandbox binding.`,
                });
            }
        }

        if (kind !== "null" && kind !== "dedicated" && kind !== "shared") {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" is missing its durable ToolsSandbox binding.`,
            });
        }
        if (requireWritable && (membershipState === "detached" || membershipState === "detaching" || membershipState === "revoked")) {
            throw new ToolsSandboxError({
                code: "SANDBOX_DETACHED",
                retryable: false,
                message: "This session was detached from its sandbox and cannot run commands or return to Worker.",
            });
        }
        if (kind !== "null") {
            // Fail closed immediately if managed session has no wired control host.
            this._requireManagedControlHost(sessionId);
        }
        return kind;
    }

    /**
     * Fail closed for a managed session when `toolsSandboxControl` is not wired.
     * Never silently fall back to local execution or unguarded disk writes.
     */
    private _requireManagedControlHost(sessionId: string): NonNullable<PilotSwarmManagementClientOptions["toolsSandboxControl"]> {
        const controlHost = this._toolsSandboxControl ?? this.config.toolsSandboxControl ?? null;
        if (!controlHost) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: `Session "${sessionId}" has a managed ToolsSandbox binding, but toolsSandboxControl is not wired on this portal host.`,
            });
        }
        return controlHost;
    }

    /** Map a portal WorkspaceFileFolder to its canonical folder name in ToolsSandboxWorkspace. */
    private _matchManagedWorkspaceFolderName(
        folder: WorkspaceFileFolder,
        workspace: ToolsSandboxWorkspace | undefined,
    ): string {
        if (!workspace) return folder.name;
        if (folder.role === "working") {
            if (workspace.workingDirectory?.folder
                && workspace.folders.some((f) => f.name === workspace.workingDirectory!.folder)) {
                return workspace.workingDirectory.folder;
            }
            if (!folder.home && workspace.folders.some((f) => f.name === "work")) {
                return "work";
            }
        }
        if (workspace.folders.some((f) => f.name === folder.name)) return folder.name;
        return folder.name;
    }

    /**
     * For a managed sandbox whose working folder is a sub-folder inside
     * the mounted checkout (e.g. `workingDirectory.relativePath = "packages/web"`),
     * return that normalized relative offset so Git and declared canvas commands
     * resolve paths inside the same sub-folder the Workspace pane and canvas
     * manifest examined.
     */
    private _resolveManagedWorkingRelativePath(
        folder: WorkspaceFileFolder,
        view: SessionWorkspaceView,
        sandboxWorkspace: ToolsSandboxWorkspace | undefined,
    ): string {
        // In a folder with a writable subfolder, the offset is only where the sandbox starts: the pane shows the top.
        if (folder.role !== "working" || folder.home || folder.writableSubfolder) return "";
        const raw = sandboxWorkspace?.workingDirectory?.relativePath
            ?? view.sandboxProjection?.workingRelativePath
            ?? "";
        return typeof raw === "string" ? raw.replace(/^\/+|\/+$/g, "") : "";
    }

    private _joinSandboxRelativePath(prefix: string, rel: string): string {
        const a = prefix.replace(/^\/+|\/+$/g, "");
        const b = rel.replace(/^\/+|\/+$/g, "");
        if (!a) return b;
        if (!b) return a;
        return `${a}/${b}`;
    }

    /** Strip a verified trailing `subpath` from `base`, staying strictly inside `rootPath`. */
    private _stripCheckoutSubpath(base: string, subpath: string, rootPath: string): string | null {
        const normBase = base.replace(/\/+$/, "");
        const normRoot = rootPath.replace(/\/+$/, "");
        const normSub = subpath.replace(/^\/+|\/+$/g, "");
        if (!normSub) return normBase;
        const suffix = `/${normSub}`;
        if (!normBase.endsWith(suffix)) return null;
        const parent = normBase.slice(0, normBase.length - suffix.length);
        if (parent !== normRoot && !parent.startsWith(`${normRoot}/`)) return null;
        return parent;
    }

    /**
     * Session workspace files: one call (list, stat, read, find, write,
     * mkdir, move, delete, zip) in one of the session's folders. Paths are relative
     * to the folder and must stay inside it. File contents travel as base64.
     * Rejects with an error whose `code` is a WORKSPACE_FILES_* code and whose
     * `status` is its HTTP status; a stale `ifMatch` is WORKSPACE_FILES_CONFLICT
     * with the file's current `etag`.
     *
     * This is the trusted, direct-mode call: the Web API allows it only to
     * the session's owner.
     */
    private async _readWorkspaceForPortalOp(
        sessionId: string,
        opts: { checkSandbox: boolean; requireWritable: boolean },
    ): Promise<{
        sandboxKind: "null" | "dedicated" | "shared";
        workspaceView: SessionWorkspaceView;
        sandboxWorkspace?: ToolsSandboxWorkspace;
        computeState?: import("./tools-sandbox.js").ToolsSandboxComputeState;
    }> {
        const hasCustomGetter = this.getSessionWorkspace !== PilotSwarmManagementClient.prototype.getSessionWorkspace;
        const hasRealSandboxCatalog = typeof (this._catalog as any)?.requireSessionSandboxBinding === "function";
        if (hasCustomGetter || !hasRealSandboxCatalog) {
            const workspaceView = await this.getSessionWorkspace(sessionId);
            const sandboxKind = opts.checkSandbox
                ? await this._resolvePortalSessionSandbox(sessionId, {
                    requireWritable: opts.requireWritable,
                    workspaceViewHint: (workspaceView as any)?.toolsSandboxKind,
                })
                : "null";
            if (sandboxKind !== "null") assertSandboxedSessionHost();
            return { sandboxKind, workspaceView };
        }
        // On real CMS catalogs, verify sandbox kind & membership BEFORE describing
        // so detached/revoked writes fail SANDBOX_DETACHED with 0 workspace provider calls.
        const sandboxKind = opts.checkSandbox
            ? await this._resolvePortalSessionSandbox(sessionId, { requireWritable: opts.requireWritable })
            : "null";
        if (sandboxKind !== "null") assertSandboxedSessionHost();
        const read: { lifetimeId?: string | null } = {};
        const { view, sandboxWorkspace, computeState } = await this._getSessionWorkspaceWithSandbox(sessionId, read);
        // The access was checked for another session with this ID, so no file of the one that is there now goes out, also when it has no sandbox.
        const allowed = this._allowedLifetime(sessionId);
        if (allowed && read.lifetimeId && allowed !== read.lifetimeId) throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.BUSY, "the session was made again meanwhile; try again");
        const workspaceView = await this._withOwnFolders(sessionId, await this._withFoldersToShow(sessionId, view, read.lifetimeId), read.lifetimeId);
        return { sandboxKind, workspaceView, sandboxWorkspace, computeState };
    }

    async sessionWorkspaceFiles(
        sessionId: string,
        call: WorkspaceFileCall,
        options?: { signal?: AbortSignal },
    ): Promise<Record<string, any>> {
        this._ensureStarted();
        const config = this.config.workspaceFiles ?? null;
        const codes = WORKSPACE_FILE_ERROR_CODES;
        if (!config) throw workspaceFileError(codes.DISABLED, "workspace files are not set up here (PORTAL_WORKSPACE_ROOTS)");
        const op = (call as any)?.op;
        if (String((call as any)?.folder ?? "").startsWith(ownFolderId("")) && (op === "git" || (WORKSPACE_FILE_OPS as readonly string[]).includes(op))) {
            if (op === "git" && !this.config.canvasCommands?.allow?.includes("git")) return { repo: false, enabled: false };
            // The same people as for each other folder of the session.
            await this._resolvePortalSessionSandbox(sessionId, { requireWritable: false });
            return this._lookIntoSandbox(sessionId, call as any, config, options?.signal);
        }
        if (op === "git") return this._sessionWorkspaceGit(sessionId, call as any, config, options?.signal);
        if (!(WORKSPACE_FILE_OPS as readonly string[]).includes(op)) {
            throw workspaceFileError(codes.PATH_INVALID, `unknown workspace file call "${String(op)}"`);
        }
        const isMutating = op === "write" || op === "mkdir" || op === "move" || op === "delete";
        const { sandboxKind, workspaceView, sandboxWorkspace, computeState } = await this._readWorkspaceForPortalOp(sessionId, {
            checkSandbox: true,
            requireWritable: isMutating,
        });
        const folders = workspaceFileFolders(workspaceView, config);
        const inSandbox = placeInSandbox(folders, (call as any).folder);
        if (inSandbox) return this._lookIntoSandbox(sessionId, call as any, config, options?.signal, inSandbox);
        // Refuse managed writes while the projection is stale or unavailable.
        if (isMutating && sandboxKind !== "null"
            && (workspaceView.sandboxProjection?.stale === true || workspaceView.sandboxProjection?.commandsUnavailable === true)) {
            throw new ToolsSandboxError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: workspaceView.sandboxProjection.lastError?.message
                    || "Workspace provider is unavailable; writes are disabled until sandbox workspace verification succeeds.",
            });
        }
        const from = resolveWorkspaceFileFolder(folders, (call as any).folder, config);
        const request: Record<string, unknown> = {
            op,
            base: from.base,
            rootPath: from.rootPath,
            path: checkWorkspaceFilePath((call as any).path),
            ...(isReadOnlyPath(from.folder, checkWorkspaceFilePath((call as any).path), isMutating ? "entry" : "inside", "person") ? { readOnly: true } : {}),
        };
        let toResolved: { folder: WorkspaceFileFolder; base: string; rootPath: string } | null = null;
        if (op === "write") {
            const c = call as Extract<WorkspaceFileCall, { op: "write" }>;
            if (typeof c.contentBase64 !== "string") throw workspaceFileError(codes.PATH_INVALID, "contentBase64 must be a string");
            request.contentBase64 = c.contentBase64;
            if (c.ifMatch === null || typeof c.ifMatch === "string") request.ifMatch = c.ifMatch;
            request.createParents = c.createParents === true;
        } else if (op === "zip" && (call as any).paths !== undefined) {
            const paths = (call as any).paths;
            if (!Array.isArray(paths) || paths.length === 0 || paths.length > 500) throw workspaceFileError(codes.PATH_INVALID, "paths must be a list of 1-500 paths in the folder");
            request.paths = paths.map((one: unknown) => checkWorkspaceFilePath(one));
        } else if (op === "find") {
            const query = (call as Extract<WorkspaceFileCall, { op: "find" }>).query;
            if (typeof query !== "string" || query.length > 200) throw workspaceFileError(codes.PATH_INVALID, "query must be text, up to 200 characters");
            request.query = query;
        } else if (op === "delete") {
            request.recursive = (call as Extract<WorkspaceFileCall, { op: "delete" }>).recursive === true;
        } else if (op === "move") {
            const c = call as Extract<WorkspaceFileCall, { op: "move" }>;
            toResolved = resolveWorkspaceFileFolder(folders, c.toFolder ?? c.folder, config);
            request.toBase = toResolved.base;
            request.toRootPath = toResolved.rootPath;
            request.toPath = checkWorkspaceFilePath(c.toPath);
            request.toName = toResolved.folder.name;
            if (isReadOnlyPath(toResolved.folder, String(request.toPath), "entry", "person")) request.toReadOnly = true;
        }
        if (isMutating && (request.readOnly === true || request.toReadOnly === true)) {
            throw workspaceFileError(codes.READ_ONLY, readOnlyMessage(request.readOnly === true ? from.folder : toResolved!.folder, "person"));
        }
        const recordChange = this._recordsFileChange(sessionId, op, from.folder.name, request);
        let result: Record<string, any>;
        if (sandboxKind === "null") {
            result = await runWorkspaceFileCall(request, config);
            if (isMutating) await recordChange(null, result).catch(() => {});
        } else if (op === "write" || op === "mkdir" || op === "move" || op === "delete") {
            const controlHost = this._requireManagedControlHost(sessionId);
            // Reuse the already-verified sandboxWorkspace so a save never describes twice!
            const ctx = await controlHost.resolveContext(sessionId, { preResolvedWorkspace: sandboxWorkspace });
            const folderName = this._matchManagedWorkspaceFolderName(from.folder, ctx.workspace);
            const toFolderName = toResolved
                ? this._matchManagedWorkspaceFolderName(toResolved.folder, ctx.workspace)
                : undefined;
            result = await controlHost.channel.runPortalFileCall({
                sessionId,
                surface: "portal",
                workspace: ctx.workspace,
                filesConfig: config,
                op,
                folderName,
                toFolderName,
                request,
                operationId: typeof (call as any).operationId === "string" ? (call as any).operationId : undefined,
                signal: options?.signal,
                recordChange,
            });
        } else {
            // Pure reads on managed sessions take NO writer lease and refuse symlinks.
            result = await runWorkspaceFileCall({ ...request, noLinks: true }, config);
        }
        if (op === "list") {
            showWritableSubfolder(result, from.folder, String(request.path), "person");
        }
        return result;
    }

    /**
     * A change that the owner made: the agent is told at its next turn (session-proxy reads these). A sandboxed session has a record
     * from before the change too, so it hears of a save whose end nobody reported.
     */
    private _recordsFileChange(sessionId: string, op: string, folder: string, request: Record<string, unknown>, extra: Record<string, unknown> = {}) {
        return async (changeId: string | null, end?: Record<string, any> | "unchanged"): Promise<void> => {
            const result = end === "unchanged" ? undefined : end;
            const change: WorkspaceFileChange = {
                op: op as WorkspaceFileChange["op"],
                folder,
                path: String(request.path),
                ...(op === "write" ? { created: result?.created === true } : {}),
                ...(op === "move" ? { toFolder: String(request.toName), toPath: String(request.toPath) } : {}),
                ...(changeId ? { changeId } : {}),
                ...(end === "unchanged" ? { unchanged: true as const } : {}),
            };
            await this._catalog!.recordEvents(sessionId, [{ eventType: result ? WORKSPACE_FILES_CHANGED_EVENT : WORKSPACE_FILES_CHANGING_EVENT, data: { ...change, ...extra } }]);
        };
    }

    /**
     * Git for the Workspace tab, read-only: `{ op: "git", folder, what:
     * "status" | "log" | "show" | "file", repo?, since?, skip?, sha?, rev?, path? }`
     * (see workspace-git.ts), and `what: "repos"`: is the folder itself a
     * repository, and which folders inside it are (a clone in the person's
     * own folder, say), up to 3 levels down.
     *
     * `repo` is a folder inside the session folder that holds `.git`; empty
     * is the folder itself. Git runs there on the canvas commands' local
     * runner and never looks above the session folder, so a deployment
     * without that runner answers `{ repo: false, enabled: false }`.
     */
    private async _sessionWorkspaceGit(
        sessionId: string,
        call: Record<string, unknown>,
        config: WorkspaceFilesConfig,
        signal?: AbortSignal,
    ): Promise<Record<string, any>> {
        const commands = this.config.canvasCommands ?? null;
        if (!commands || !commands.allow.includes("git")) return { repo: false, enabled: false };
        const { sandboxKind, workspaceView, sandboxWorkspace, computeState } = await this._readWorkspaceForPortalOp(sessionId, {
            checkSandbox: true,
            // Git in the sandbox needs a session that is still in it. A folder that only the tab shows does not.
            requireWritable: !String(call.folder ?? "").startsWith("shown:"),
        });
        const folders = workspaceFileFolders(workspaceView, config);
        const inSandbox = placeInSandbox(folders, call.folder);
        if (inSandbox) {
            const below = this._resolveManagedWorkingRelativePath(folders.find((folder) => folder.id === call.folder)!, workspaceView, sandboxWorkspace);
            return this._lookIntoSandbox(sessionId, call, config, signal, { ...inSandbox, checkout: below ? this._stripCheckoutSubpath(inSandbox.path, below, "/") : null });
        }
        // A folder that only the tab shows is not in the sandbox, so its Git runs here, as for a session on the Worker.
        const isShown = folders.some((folder) => folder.shown && folder.id === call.folder);
        // A Windows sandbox has no Git here: nothing is searched and no compute starts.
        if (!isShown && workspaceView.sandboxProjection?.sandboxOs === "windows") return { repo: false, enabled: false };
        const isManaged = sandboxKind !== "null" && !isShown;
        const writes = call.what === "checkout" || call.what === "restore";
        let effectiveComputeState = computeState ?? workspaceView.sandboxProjection?.computeState;
        if (isManaged && effectiveComputeState === undefined && typeof (this._catalog as any)?.getSessionSandboxBinding === "function") {
            const bind = await (this._catalog as any).getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = bind?.sandboxId ? await (this._catalog as any).getToolsSandbox?.(bind.sandboxId).catch(() => null) : null;
            effectiveComputeState = sb?.computeState;
        }
        // While provider is unavailable / projection stale, Git commands are unavailable.
        if (isManaged && (workspaceView.sandboxProjection?.stale === true || workspaceView.sandboxProjection?.commandsUnavailable === true)) {
            if (writes) {
                throw new ToolsSandboxError({
                    code: "WORKSPACE_UNAVAILABLE",
                    retryable: true,
                    message: workspaceView.sandboxProjection.lastError?.message
                        || "Workspace provider is unavailable; Git mutations are disabled.",
                });
            }
            if (call.what === "repos") {
                return { top: false, repos: [], truncated: false, unavailable: true };
            }
            return { repo: false, enabled: false };
        }
        const from = resolveWorkspaceFileFolder(folders, call.folder, config);
        const workingRelPrefix = isManaged
            ? this._resolveManagedWorkingRelativePath(from.folder, workspaceView, sandboxWorkspace)
            : "";
        const checkoutRootBase = workingRelPrefix
            ? this._stripCheckoutSubpath(from.base, workingRelPrefix, from.rootPath)
            : null;
        const at = { base: from.base, rootPath: from.rootPath, ...(isManaged || isShown ? { noLinks: true } : {}) };
        const isRepo = async (dir: string) => {
            try {
                await runWorkspaceFileCall({ op: "stat", ...at, path: dir ? `${dir}/.git` : ".git" }, config);
                return true;
            } catch (error: any) {
                if (error?.code !== WORKSPACE_FILE_ERROR_CODES.NOT_FOUND && error?.code !== WORKSPACE_FILE_ERROR_CODES.NOT_A_FOLDER) {
                    throw error;
                }
            }
            // For a sub-folder checkout (Shared or Dedicated), `.git` lives at
            // the retained checkout root above the pane's working sub-folder.
            if (!dir && checkoutRootBase) {
                try {
                    await runWorkspaceFileCall({
                        op: "stat",
                        base: checkoutRootBase,
                        rootPath: from.rootPath,
                        noLinks: true,
                        path: ".git",
                    }, config);
                    return true;
                } catch (error: any) {
                    if (error?.code === WORKSPACE_FILE_ERROR_CODES.NOT_FOUND || error?.code === WORKSPACE_FILE_ERROR_CODES.NOT_A_FOLDER) return false;
                    throw error;
                }
            }
            return false;
        };
        if (call.what === "repos") {
            const top = await isRepo("");
            // Inside a repository, nested ones are not searched (as git itself treats them).
            const found = top ? { repos: [], truncated: false } : await runWorkspaceFileCall({ op: "repos", ...at, path: "" }, config);
            return { top, repos: found.repos ?? [], truncated: Boolean(found.truncated) };
        }
        const repo = checkWorkspaceFilePath(call.repo ?? "");
        if (repo.split("/").some((part) => part === "." || part === "..")) {
            throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.PATH_INVALID, "repo must be a folder inside the session folder");
        }
        if (!(await isRepo(repo))) return { repo: false };
        // The repository's folder must be a real folder inside the session
        // folder (a link out of it is refused by the stat).
        if (repo) {
            const place = await runWorkspaceFileCall({ op: "stat", ...at, path: repo, noLinks: true }, config);
            if (place.kind !== "dir") return { repo: false };
        }
        if (writes && isReadOnlyPath(from.folder, repo, "inside")) {
            throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.READ_ONLY, readOnlyMessage(from.folder));
        }
        // Managed Git reads (status/log/show/compare/file) MUST NEVER wake stopped or
        // stopping compute. Read the sandbox row first (already fetched on real CMS catalogs)
        // and answer { repo: true, computeStopped: true } without acquiring. Explicit person
        // Git writes (checkout / restore) may still restart stopped compute.
        if (isManaged && !writes) {
            if (effectiveComputeState === "stopped" || effectiveComputeState === "stopping") {
                return {
                    repo: true,
                    computeStopped: true,
                    available: false,
                    reason: effectiveComputeState === "stopping"
                        ? "Compute is stopping; Git status will resume once compute runs again."
                        : await this._whyStopped(sessionId, workspaceView),
                };
            }
        }
        let runGit: (args: string[], maxOutputBytes?: number) => Promise<any>;
        if (isManaged) {
            const controlHost = this._requireManagedControlHost(sessionId);
            const operationId = typeof call.operationId === "string" ? call.operationId.trim() : "";
            if (!operationId) {
                throw new ToolsSandboxError({
                    code: "INVALID_INPUT",
                    retryable: false,
                    message: "Managed portal workspace Git commands require a client-supplied operationId.",
                });
            }
            let author: { name: string; email: string } | undefined;
            if (writes) {
                const row: any = await this._catalog!.getSession(sessionId).catch(() => null);
                author = sanitizeControlAuthor(row?.owner ?? null);
            }
            const ctx = await controlHost.resolveContext(sessionId, { preResolvedWorkspace: sandboxWorkspace });
            const targetFolderName = this._matchManagedWorkspaceFolderName(from.folder, ctx.workspace);
            const gitRelativePath = this._joinSandboxRelativePath(workingRelPrefix, repo);
            const transientEntryPatterns = ctx.workspace?.transientEntryPatterns;
            const gitTimeoutSeconds = writes ? CONTROL_GIT_WRITE_TIMEOUT_SECONDS : CONTROL_GIT_READ_TIMEOUT_SECONDS;
            let subCommandOrdinal = 0;
            runGit = async (args: string[], maxOutputBytes?: number) => {
                const ordinal = subCommandOrdinal++;
                return controlHost.channel.runCommand({
                    sessionId,
                    operationId,
                    subCommandOrdinal: ordinal,
                    toolName: "workspace_git",
                    gitWhat: typeof call.what === "string" ? call.what : undefined,
                    executionClass: writes ? "write" : "read",
                    arguments: {
                        program: "git",
                        args,
                        directory: { folder: targetFolderName, relativePath: gitRelativePath },
                        timeoutSeconds: gitTimeoutSeconds,
                        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
                        ...(author ? { author } : {}),
                    },
                    targetFolder: targetFolderName,
                    catalog: ctx.catalog,
                    workspace: ctx.workspace,
                    signal,
                });
            };
            const result = await workspaceGit(runGit, call, transientEntryPatterns ? { transientEntryPatterns } : undefined);
            if (writes && result?.done) {
                const change: WorkspaceFileChange = {
                    op: "git",
                    folder: from.folder.name,
                    path: repo,
                    git: call.what === "checkout"
                        ? { action: "checkout", to: result.to, from: result.from, detached: Boolean(result.detached), stashed: Boolean(result.stashed) }
                        : { action: "restore" },
                };
                await this._catalog!.recordEvents(sessionId, [{ eventType: WORKSPACE_FILES_CHANGED_EVENT, data: change }]).catch(() => {});
            }
            return result;
        } else {
            const cwd = repo ? `${from.base.replace(/\/+$/, "")}/${repo}` : from.base;
            const refused = await sandboxFolderRefusal(cwd);
            if (refused) return { repo: true, available: false, reason: refused };
            // The two calls that change the repository: never under a running
            // turn (the agent works in the same folder), and a stash is the
            // owner's, so git needs their name.
            let author: { name: string; email: string } | null = null;
            if (writes) {
                const row: any = await this._catalog!.getSession(sessionId).catch(() => null);
                if (row?.state === "running") throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.BUSY, "the agent is in a turn in this folder; try again when it is idle");
                const owner = row?.owner ?? null;
                author = owner?.email ? { name: String(owner.displayName || owner.email), email: String(owner.email) } : { name: "PilotSwarm Workspace tab", email: "workspace@pilotswarm.invalid" };
            }
            runGit = (args: string[], maxOutputBytes?: number) => runCanvasCommandLocally({ program: "git", args }, cwd, { top: from.base, isStrict: from.folder.shown === true, timeoutSeconds: writes ? 60 : 15, maxOutputBytes, author });
        }
        let result: any;
        try {
            result = await workspaceGit(runGit, call);
        } catch (error: any) {
            // The folder is not below ".sandbox", but its git folder or its files are.
            if (error?.message === SANDBOX_REPOSITORY) return { repo: true, available: false, reason: SANDBOX_REPOSITORY };
            throw error;
        }
        // The agent is told at its next turn, as for files the owner changed.
        if (writes && result?.done) {
            const change: WorkspaceFileChange = {
                op: "git",
                folder: from.folder.name,
                path: repo,
                git: call.what === "checkout"
                    ? { action: "checkout", to: result.to, from: result.from, detached: Boolean(result.detached), stashed: Boolean(result.stashed) }
                    : { action: "restore" },
            };
            await this._catalog!.recordEvents(sessionId, [{ eventType: WORKSPACE_FILES_CHANGED_EVENT, data: change }]).catch(() => {});
        }
        return result;
    }

    /**
     * canvas-ws: one call from a canvas app to its session's folders. The
     * call is checked against the `workspace` block of the app's
     * CANVAS-APP-MANIFEST, read from the canvas document the agent drew
     * (never from the page). Paths are "<folder>/<path>", where the working
     * folder is "work".
     *
     * Calls: info, list, stat, read, write, mkdir, move, delete, zip, run,
     * watch. The Web API allows them only to the session's owner.
     */
    async canvasWorkspace(
        sessionId: string,
        slot: number,
        call: Record<string, any>,
        options?: { signal?: AbortSignal },
    ): Promise<Record<string, any>> {
        this._ensureStarted();
        const config = this.config.workspaceFiles ?? null;
        const W = WORKSPACE_FILE_ERROR_CODES;
        const X = CANVAS_WS_ERROR_CODES;
        if (!config) throw workspaceFileError(W.DISABLED, "workspace files are not set up here (PORTAL_WORKSPACE_ROOTS)");
        const canvasSlot = normalizeShareSlot(slot);
        const op = String(call?.op ?? "");
        const isCanvasMutating = op === "run" || op === "write" || op === "mkdir" || op === "move" || op === "delete";
        if (!["info", "list", "stat", "read", "write", "mkdir", "move", "delete", "zip", "run", "watch"].includes(op)) {
            throw canvasWsError(X.PARAM_INVALID, `unknown canvas workspace call "${op}"`);
        }
        const { declaration, error: manifestError } = await this._canvasWorkspaceDeclaration(sessionId, canvasSlot);
        if (!declaration) {
            throw canvasWsError(X.UNDECLARED, manifestError
                ? `this canvas app's manifest is broken, so it has no workspace access: ${manifestError}`
                : "this canvas app declared no workspace access (a \"workspace\" block in its CANVAS-APP-MANIFEST)");
        }
        const { sandboxKind, workspaceView, sandboxWorkspace, computeState } = await this._readWorkspaceForPortalOp(sessionId, {
            checkSandbox: op !== "info" && op !== "watch",
            requireWritable: isCanvasMutating,
        });
        // A canvas app gets the folders of the session, also when their files are in the sandbox, not those that only the tab shows.
        const folders = workspaceFileFolders(workspaceView, config).filter((folder) => !folder.shown && !folder.id.startsWith(ownFolderId("")));
        const byName = new Map(folders.map((folder) => [canvasFolderName(folder), folder]));
        const commands = this.config.canvasCommands ?? null;

        if (op === "info") {
            const commandFolders = new Set(Object.values(declaration.commands).map((command) => command.in.split("/")[0]));
            const infoComputeState = computeState ?? workspaceView.sandboxProjection?.computeState;
            const infoComputeStopped = infoComputeState === "stopped" || infoComputeState === "stopping";
            return {
                folders: [...byName.entries()]
                    .filter(([name]) => commandFolders.has(name) || canvasDirListable(declaration, name))
                    .map(([name, folder]) => ({
                        name,
                        role: folder.role,
                        home: folder.home,
                        available: folder.available,
                        ...folderAccessOf(folder),
                        ...(folder.inSandbox ? { inSandbox: true, ...(folder.unavailable ? { unavailable: folder.unavailable } : {}), ...(folder.asleep ? { asleep: true } : {}) } : {}),
                    })),
                read: declaration.read,
                write: declaration.write,
                watch: declaration.watch,
                commands: Object.fromEntries(Object.entries(declaration.commands).map(([name, command]) => [name, { in: command.in, params: command.params ?? {} }])),
                commandsEnabled: Boolean(commands) && workspaceView.sandboxProjection?.commandsUnavailable !== true,
                maxBytes: config.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES,
                ...(infoComputeState ? { computeState: infoComputeState } : {}),
                ...(infoComputeStopped ? { computeStopped: true } : {}),
            };
        }
        if (op === "watch") {
            if (!declaration.watch) throw canvasWsError(X.DENIED, "this canvas app did not declare \"watch\": true");
            return { watching: true };
        }
        const isManaged = sandboxKind !== "null";
        let effectiveComputeState = computeState ?? workspaceView.sandboxProjection?.computeState;
        if (isManaged && effectiveComputeState === undefined && typeof (this._catalog as any)?.getSessionSandboxBinding === "function") {
            const bind = await (this._catalog as any).getSessionSandboxBinding(sessionId).catch(() => null);
            const sb = bind?.sandboxId ? await (this._catalog as any).getToolsSandbox?.(bind.sandboxId).catch(() => null) : null;
            effectiveComputeState = sb?.computeState;
        }
        if (isCanvasMutating && isManaged
            && (workspaceView.sandboxProjection?.stale === true || workspaceView.sandboxProjection?.commandsUnavailable === true)) {
            throw new ToolsSandboxError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: workspaceView.sandboxProjection.lastError?.message
                    || "Workspace provider is unavailable; canvas writes and commands are disabled.",
            });
        }
        const locate = (value: unknown) => {
            const where = splitCanvasPath(value);
            const folder = byName.get(where.folder);
            if (!folder) throw canvasWsError(X.FOLDER_UNKNOWN, `the session has no folder "${where.folder}" ("work" is the working folder)`);
            const inSandbox = placeInSandbox(folders, folder.id);
            const { base, rootPath } = inSandbox ? { base: inSandbox.path, rootPath: inSandbox.path } : resolveWorkspaceFileFolder(folders, folder.id, config);
            return { ...where, canvasPath: where.path ? `${where.folder}/${where.path}` : where.folder, folder, base, rootPath, inSandbox };
        };
        const deny = (target: string, what: string) => canvasWsError(X.DENIED, `this canvas app may not ${what} ${target}`);
        // Every file call for a canvas refuses a path through a link: the
        // app's paths are checked as written, so the path must be the place.
        const fileCall = (request: Record<string, unknown>) => runWorkspaceFileCall({ ...request, noLinks: true }, config);
        const lookAt = async (where: ReturnType<typeof locate>, request: Record<string, unknown>) => {
            if (!where.inSandbox) return await fileCall(request);
            const seen = await this._lookIntoSandbox(sessionId, { op: request.op, path: request.path, folder: canvasFolderName(where.folder) }, config, options?.signal, where.inSandbox);
            if (seen.kind === "link") throw workspaceFileError(W.OUTSIDE, "the path goes through a link; canvas apps do not follow links");
            return seen;
        };

        if (op === "run") {
            const name = String(call.command ?? "");
            const command = Object.prototype.hasOwnProperty.call(declaration.commands, name) ? declaration.commands[name] : null;
            if (!command) throw canvasWsError(X.COMMAND_UNKNOWN, `this canvas app declared no command "${name}"`);
            if (!commands) throw canvasWsError(X.COMMANDS_DISABLED, "this deployment does not run canvas commands");
            if (!commands.allow.includes(command.run[0])) throw canvasWsError(X.PROGRAM_NOT_ALLOWED, `this deployment does not run "${command.run[0]}" for canvas apps`);
            // The command's folder: a session folder, or a folder inside one,
            // inside it on disk too (a link out of it is refused).
            const home = locate(command.in);
            const isStopped = isManaged && (effectiveComputeState === "stopped" || effectiveComputeState === "stopping");
            // Nobody can look into a sandbox that sleeps. The answer below says so, and nothing runs.
            const canLook = !(home.inSandbox && isStopped);
            const place = canLook ? await lookAt(home, { op: "stat", base: home.base, rootPath: home.rootPath, path: checkWorkspaceFilePath(home.path) }) : { kind: "dir" };
            if (place.kind !== "dir") throw canvasWsError(X.PARAM_INVALID, `the command's folder ${command.in} is not a folder`);
            const inside = (rel: string) => home.path === "" || rel === home.path || rel.startsWith(`${home.path}/`);
            const checked = checkCanvasCommandParams(command, call.params);
            const values: Record<string, string | null> = {};
            for (const [param, { type, value }] of Object.entries(checked)) {
                if (type !== "path" || value === null) {
                    values[param] = value;
                    continue;
                }
                const where = locate(value);
                if (where.folder.id !== home.folder.id || !inside(where.path)) throw canvasWsError(X.PARAM_INVALID, `"${param}" must be inside ${command.in}/`);
                // A command can read what a path names: a file must be one the
                // app may read; a folder, one it may read all of (a command such
                // as git log -p reads every file inside). A path the app may not
                // read is refused whether or not it exists.
                const fileReadable = canvasPathAllowed(declaration, where.canvasPath, "read");
                const treeReadable = canvasTreeReadable(declaration, where.canvasPath);
                if (!fileReadable && !treeReadable) throw deny(where.canvasPath, "read");
                if (!canLook) continue;
                let kind: string | null = null;
                try {
                    kind = (await lookAt(where, { op: "stat", base: where.base, rootPath: where.rootPath, path: checkWorkspaceFilePath(where.path) })).kind;
                } catch (error: any) {
                    if (error?.code !== W.NOT_FOUND) throw error;
                }
                // In a sandbox, "other" can be anything that the provider has no name for.
                if (kind === "dir" ? !treeReadable : !fileReadable || (where.inSandbox && kind === "other")) throw deny(where.canvasPath, "read");
                // Relative to the command's folder.
                const rel = home.path === "" ? where.path : where.path.slice(home.path.length).replace(/^\//, "");
                values[param] = rel === "" ? "." : rel.startsWith("-") ? `./${rel}` : rel;
            }
            const owner = await this._catalog!.getSession(sessionId).then((row: any) => row?.owner ?? null).catch(() => null);
            const argv = canvasCommandArgv(command, values);
            let ran: any;
            if (isManaged) {
                // Declared canvas commands can be invoked on a timer by canvas page JS
                // without a human click. Never wake stopped or stopping compute from canvas-ws;
                // answer { computeStopped: true } without acquiring so compute starts only on
                // the session's next tool call or an explicit person Git write. (Lost is handled
                // above before commandsUnavailable.)
                if (isStopped) {
                    return {
                        computeStopped: true,
                        available: false,
                        reason: effectiveComputeState === "stopping"
                            ? "Compute is stopping; declared canvas commands will resume once compute runs again."
                            : home.inSandbox?.unavailable === SANDBOX_SESSION_OVER_MESSAGE ? SANDBOX_SESSION_OVER_MESSAGE : await this._whyStopped(sessionId, workspaceView),
                    };
                }
                const controlHost = this._requireManagedControlHost(sessionId);
                const operationId = typeof call.operationId === "string" ? call.operationId.trim() : "";
                if (!operationId) {
                    throw new ToolsSandboxError({
                        code: "INVALID_INPUT",
                        retryable: false,
                        message: "Managed canvas workspace commands require a client-supplied operationId.",
                    });
                }
                const safeAuthor = owner ? sanitizeControlAuthor(owner) : undefined;
                const ctx = await controlHost.resolveContext(sessionId, { preResolvedWorkspace: sandboxWorkspace });
                const targetFolderName = this._matchManagedWorkspaceFolderName(home.folder, ctx.workspace);
                const workingRelPrefix = this._resolveManagedWorkingRelativePath(home.folder, workspaceView, ctx.workspace);
                const cmdRelativePath = this._joinSandboxRelativePath(workingRelPrefix, home.path);
                ran = await controlHost.channel.runCommand({
                    sessionId,
                    operationId,
                    subCommandOrdinal: 0,
                    toolName: "canvas_command",
                    arguments: {
                        program: argv.program,
                        args: argv.args,
                        directory: { folder: targetFolderName, relativePath: cmdRelativePath },
                        timeoutSeconds: command.timeoutSeconds ?? CONTROL_CANVAS_COMMAND_DEFAULT_TIMEOUT_SECONDS,
                        ...(command.maxOutputBytes !== undefined ? { maxOutputBytes: command.maxOutputBytes } : {}),
                        ...(safeAuthor ? { author: safeAuthor } : {}),
                    },
                    targetFolder: targetFolderName,
                    catalog: ctx.catalog,
                    workspace: ctx.workspace,
                    signal: options?.signal,
                });
            } else {
                const author = owner?.email ? { name: String(owner.displayName || owner.email), email: String(owner.email) } : null;
                const cwd = home.path ? `${home.base.replace(/\/+$/, "")}/${home.path}` : home.base;
                ran = await runCanvasCommandLocally(argv, cwd, {
                    top: home.base,
                    timeoutSeconds: command.timeoutSeconds,
                    maxOutputBytes: command.maxOutputBytes,
                    author,
                });
            }
            // A command may change files (git restore, commit): the agent's
            // next turn is told it ran. Once a minute per command and folder,
            // so a page that polls git status does not flood the session.
            const noteKey = `${sessionId}\0${name}\0${home.folder.id}\0${home.path}`;
            const now = Date.now();
            if (now - (this._canvasRunNoted.get(noteKey) ?? 0) >= 60_000) {
                this._canvasRunNoted.set(noteKey, now);
                if (this._canvasRunNoted.size > 1000) this._canvasRunNoted.delete(this._canvasRunNoted.keys().next().value!);
                const change: WorkspaceFileChange = { op: "run", folder: home.folder.name, path: home.path, command: name };
                await this._catalog!.recordEvents(sessionId, [{ eventType: WORKSPACE_FILES_CHANGED_EVENT, data: { ...change, via: "canvas" } }]).catch(() => {});
            }
            return ran;
        }

        const target = locate(call.path);
        let toTarget: ReturnType<typeof locate> | null = null;
        if (!["list", "stat", "read"].includes(op) && (target.inSandbox || (op === "move" && locate(call.toPath).inSandbox))) {
            throw workspaceFileError(op === "zip" ? W.DISABLED : W.READ_ONLY,
                "the files of this folder are in the sandbox. A canvas app can list and read them and run its commands there, but it cannot change them or download a whole folder");
        }
        const request: Record<string, unknown> = {
            op,
            base: target.base,
            rootPath: target.rootPath,
            path: checkWorkspaceFilePath(target.path),
            ...(isReadOnlyPath(target.folder, checkWorkspaceFilePath(target.path), op === "list" ? "inside" : "entry") ? { readOnly: true } : {}),
        };
        switch (op) {
            case "list": {
                if (!canvasDirListable(declaration, target.canvasPath)) throw deny(target.canvasPath, "list");
                const listed = await lookAt(target, request);
                showWritableSubfolder(listed, target.folder, String(request.path));
                const entries = (listed.entries ?? []).filter((entry: any) => {
                    if (entry.kind === "link") return false;
                    const child = `${target.canvasPath}/${entry.name}`;
                    const isDir = entry.kind === "dir" || (entry.kind === "link" && entry.target === "dir");
                    return isDir ? canvasDirListable(declaration, child) : canvasPathAllowed(declaration, child, "read");
                }).map((entry: any) => {
                    const child = `${target.canvasPath}/${entry.name}`;
                    const isDir = entry.kind === "dir" || (entry.kind === "link" && entry.target === "dir");
                    const writable = !isReadOnlyPath(target.folder, path.posix.join(target.path, entry.name), isDir ? "inside" : "entry") && (isDir ? canvasDirWritable(declaration, child) : canvasPathAllowed(declaration, child, "write"));
                    return { ...entry, path: child, ...(writable ? {} : { readOnly: true }) };
                });
                return { path: target.canvasPath, entries, truncated: listed.truncated === true };
            }
            case "stat": {
                // A folder the app may list, or a file it may read. A path that
                // is neither answers the same whether or not it exists.
                const fileReadable = canvasPathAllowed(declaration, target.canvasPath, "read");
                if (!fileReadable && !canvasDirListable(declaration, target.canvasPath)) throw deny(target.canvasPath, "read");
                let stat: Record<string, any>;
                try {
                    stat = await lookAt(target, request);
                } catch (error: any) {
                    if (!fileReadable && error?.code === W.NOT_FOUND) throw deny(target.canvasPath, "read");
                    throw error;
                }
                if (stat.kind !== "dir" && !fileReadable) throw deny(target.canvasPath, "read");
                return { path: target.canvasPath, ...stat };
            }
            case "read": {
                if (!canvasPathAllowed(declaration, target.canvasPath, "read")) throw deny(target.canvasPath, "read");
                const read = await lookAt(target, request);
                return { path: target.canvasPath, ...read, readOnly: request.readOnly === true || read.readOnly === true || !canvasPathAllowed(declaration, target.canvasPath, "write") };
            }
            case "zip":
                if (!canvasTreeReadable(declaration, target.canvasPath)) throw deny(target.canvasPath, "download everything in");
                return { path: target.canvasPath, ...(await fileCall(request)) };
            case "write":
                if (!canvasPathAllowed(declaration, target.canvasPath, "write")) throw deny(target.canvasPath, "write");
                if (request.readOnly === true) throw workspaceFileError(W.READ_ONLY, readOnlyMessage(target.folder));
                if (typeof call.contentBase64 !== "string") throw canvasWsError(X.PARAM_INVALID, "contentBase64 must be a string");
                request.contentBase64 = call.contentBase64;
                if (call.ifMatch === null || typeof call.ifMatch === "string") request.ifMatch = call.ifMatch;
                request.createParents = call.createParents === true;
                break;
            case "mkdir":
                if (!canvasDirWritable(declaration, target.canvasPath)) throw deny(target.canvasPath, "make the folder");
                if (request.readOnly === true) throw workspaceFileError(W.READ_ONLY, readOnlyMessage(target.folder));
                break;
            case "delete": {
                if (request.readOnly === true) throw workspaceFileError(W.READ_ONLY, readOnlyMessage(target.folder));
                request.recursive = call.recursive === true;
                const deleting = await fileCall({ ...request, op: "stat" });
                const allowed = deleting.kind !== "dir"
                    ? canvasPathAllowed(declaration, target.canvasPath, "write")
                    : request.recursive
                        ? canvasTreeWritable(declaration, target.canvasPath)
                        : canvasDirWritable(declaration, target.canvasPath);
                if (!allowed) throw deny(target.canvasPath, request.recursive ? "delete everything in" : "delete");
                break;
            }
            case "move": {
                toTarget = locate(call.toPath);
                if (!canvasPathAllowed(declaration, target.canvasPath, "write")) throw deny(target.canvasPath, "move");
                if (!canvasPathAllowed(declaration, toTarget.canvasPath, "write")) throw deny(toTarget.canvasPath, "write");
                if (request.readOnly === true || isReadOnlyPath(toTarget.folder, checkWorkspaceFilePath(toTarget.path))) {
                    throw workspaceFileError(W.READ_ONLY, readOnlyMessage(request.readOnly === true ? target.folder : toTarget.folder));
                }
                // A folder carries its contents: both places must be writable all the way down.
                const moving = await fileCall({ ...request, op: "stat" });
                if (moving.kind === "dir" && !(canvasTreeWritable(declaration, target.canvasPath) && canvasTreeWritable(declaration, toTarget.canvasPath))) {
                    throw deny(target.canvasPath, "move the folder");
                }
                request.toBase = toTarget.base;
                request.toRootPath = toTarget.rootPath;
                request.toPath = checkWorkspaceFilePath(toTarget.path);
                request.toName = toTarget.folder.name;
                break;
            }
        }
        const recordChange = this._recordsFileChange(sessionId, op, target.folder.name, request, { via: "canvas" });
        let result: Record<string, any>;
        if (isManaged) {
            const controlHost = this._requireManagedControlHost(sessionId);
            const ctx = await controlHost.resolveContext(sessionId, { preResolvedWorkspace: sandboxWorkspace });
            const folderName = this._matchManagedWorkspaceFolderName(target.folder, ctx.workspace);
            const toFolderName = toTarget
                ? this._matchManagedWorkspaceFolderName(toTarget.folder, ctx.workspace)
                : undefined;
            result = await controlHost.channel.runPortalFileCall({
                sessionId,
                surface: "canvas",
                workspace: ctx.workspace,
                filesConfig: config,
                op,
                folderName,
                toFolderName,
                request,
                operationId: typeof call.operationId === "string" ? call.operationId : undefined,
                signal: options?.signal,
                recordChange,
            });
        } else {
            result = await fileCall(request);
            await recordChange(null, result).catch(() => {});
        }
        return { path: target.canvasPath, ...result };
    }

    /**
     * The canvas's `workspace` block, from the document drawn at the slot's
     * latest revision; `error` when its manifest is broken.
     */
    private async _canvasWorkspaceDeclaration(sessionId: string, slot: number): Promise<{ declaration: CanvasWorkspaceDeclaration | null; error?: string }> {
        // The draw event carries the checked block with its own rev (written
        // after the page's upload), so a call during a redraw gets the old
        // page's block with the old rev, never a mix.
        const latest = await latestCanvasEventData(this._catalog, sessionId, slot);
        if (latest.rev === 0) return { declaration: null };
        const data = latest.data ?? {};
        if (Object.prototype.hasOwnProperty.call(data, "workspace")) {
            const checked = normalizeCanvasWorkspaceManifest(data.workspace);
            const error = typeof data.manifestError === "string" ? data.manifestError : checked.error;
            return { declaration: checked.workspace, ...(error ? { error } : {}) };
        }
        // A canvas drawn before the event carried the block: read the page.
        const rev = latest.rev;
        const key = `${sessionId}:${slot}`;
        const cached = this._canvasDeclarations.get(key);
        if (cached && cached.rev === rev) return cached.found;
        if (!this._artifactStore) throw workspaceFileError(WORKSPACE_FILE_ERROR_CODES.DISABLED, "canvas apps need the artifact store here");
        const html = await this._artifactStore.downloadArtifactText(sessionId, canvasArtifactFilename(slot));
        const extraction = extractCanvasAppManifest(html);
        const found = { declaration: extraction.manifest?.workspace ?? null, ...(extraction.error ? { error: extraction.error } : {}) };
        this._canvasDeclarations.delete(key);
        this._canvasDeclarations.set(key, { rev, found });
        if (this._canvasDeclarations.size > 500) this._canvasDeclarations.delete(this._canvasDeclarations.keys().next().value!);
        return found;
    }

    /**
     * Session workspaces: "retry now". Interrupts a workspace wait; the retry
     * turn runs the held prompts, or holds them again with no model call.
     * `retried` is false when the session was not waiting on its workspace.
     */
    async retrySessionWorkspace(sessionId: string, opts?: { timeoutMs?: number; identityAccess?: IdentityAccess }): Promise<{ retried: boolean } | { status: "pending"; commandId: string }> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "retrySessionWorkspace");
        await this._assertSessionNotDetached(sessionId);
        this._invalidateSandboxDescribeCache({ sessionId });
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "workspace");
        const id = buildLifecycleCommandId("retry-workspace");
        await this._sendWorkspaceCommand(sessionId, { cmd: "retry_workspace", id }, opts?.identityAccess);
        const resp = await this._awaitCommandResponse(sessionId, id, commandWaitMs(opts?.timeoutMs, 60_000));
        if (!resp) return { status: "pending", commandId: id };
        if (resp.error) throw new Error(resp.error);
        return { retried: Boolean((resp.result as any)?.retried) };
    }

    /**
     * Session workspaces: send a set or retry command. A session that has not
     * run its first turn has no orchestration to answer it yet; that is a
     * WORKSPACE_SESSION_NOT_STARTED error (409) that says what to do instead.
     */
    private async _sendWorkspaceCommand(sessionId: string, command: { cmd: string; id: string; args?: Record<string, unknown> },
        identityAccess: IdentityAccess | undefined): Promise<void> {
        try {
            await this.sendCommand(sessionId, command, { identityAccess });
        } catch (error: any) {
            if (error?.orchestrationNotStarted !== true) throw error;
            throw Object.assign(new Error(
                "WORKSPACE_SESSION_NOT_STARTED: the session has not run its first turn; pass workspace at create time "
                + "(createSession `workspace`, MCP create_session workspace_root/workspace_folder), or set it after the first turn",
            ), { code: "WORKSPACE_SESSION_NOT_STARTED", status: 409 });
        }
    }

    private async _awaitCommandResponse(sessionId: string, id: string, timeoutMs: number): Promise<SessionCommandResponse | null> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const resp = await this.getCommandResponse(sessionId, id).catch(() => null);
            if (resp) return resp;
            await sleep(300);
        }
        return null;
    }

    /**
     * Regenerate a session's Copilot transcript in place (epoch rebirth,
     * proposal §4): archive → distill → flip, applied by the orchestration at
     * a turn boundary. Enqueue-then-observe — outcomes arrive as
     * session.regenerate_* events; the cmd handler is the gate authority
     * (too_young / already_pending / cooldown refusals emit
     * session.regenerate_refused).
     */
    async regenerateSession(
        sessionId: string,
        opts?: { handoff?: string; instructions?: string; distillMode?: "llm" | "deterministic"; distillerModel?: string; distillerReasoningEffort?: string; distillerContextTier?: string; model?: string; source?: string; force?: boolean; identityAccess?: IdentityAccess },
    ): Promise<{ attemptId: string }> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "regenerateSession");
        await this._assertSessionNotDetached(sessionId);
        const session = await this.getSession(sessionId).catch(() => null);
        if (!session) throw new Error(`Session ${sessionId.slice(0, 8)} was not found`);
        if ((session as any).isSystem) {
            throw Object.assign(
                new Error("System sessions are excluded from regeneration (use restartSystemSession)"),
                { code: "REGENERATE_UNSUPPORTED" },
            );
        }
        if ((session as any).serviceKind) {
            throw Object.assign(
                new Error("Service sessions are runtime machinery and are excluded from regeneration"),
                { code: "REGENERATE_UNSUPPORTED" },
            );
        }
        if (session.sessionKind === "workflow") {
            throw Object.assign(
                new Error("Workflow sessions run a workflow graph and have no conversation to regenerate"),
                { code: "REGENERATE_UNSUPPORTED" },
            );
        }
        await this._assertOrchestrationVersionSupported(`session-${sessionId}`, sessionId, "regenerateSession");
        const store = this._requireProviders();
        if (!this._modelProviders) throw new Error("Provider type catalog is unavailable");
        const actor = session.owner ? await store.lookupUserId(session.owner) : null;
        const credentials = await store.allCredentials();
        const eligible = (provider: ProviderCredential) =>
            provider.class === "shared" || (actor !== null && provider.ownerUserId === actor);
        const resolveRequested = (
            model: string,
            reasoning?: string | null,
            context?: string | null,
        ) => resolveRuntimeModelSelection(this._modelProviders!, credentials, {
            requestedModel: model,
            requestedReasoning: reasoning,
            requestedContext: context,
            eligible,
        });

        let targetModel = opts?.model;
        let distillerModel = opts?.distillerModel;
        let distillerReasoningEffort = opts?.distillerReasoningEffort;
        let distillerContextTier = opts?.distillerContextTier;
        if (targetModel) {
            try {
                targetModel = resolveRequested(targetModel).model;
            } catch (error: any) {
                if (error?.code === "MODEL_AMBIGUOUS") throw error;
                if (error?.code === "MODEL_UNRESOLVED") {
                    throw Object.assign(
                        new Error(`Unknown model: ${opts?.model}. ${error.message}`),
                        { code: "MODEL_UNRESOLVED" },
                    );
                }
                throw new Error(`Unknown model: ${opts?.model}. ${error?.message || String(error)}`);
            }
        }
        if (distillerModel) {
            try {
                const resolved = resolveRequested(
                    distillerModel,
                    distillerReasoningEffort,
                    distillerContextTier,
                );
                distillerModel = resolved.model;
                distillerReasoningEffort = resolved.reasoning ?? undefined;
                distillerContextTier = resolved.context ?? undefined;
            } catch (error: any) {
                if (error?.code === "MODEL_AMBIGUOUS") throw error;
                if (error?.code === "MODEL_UNRESOLVED") {
                    throw Object.assign(
                        new Error(`Unknown distiller model: ${opts?.distillerModel}. ${error.message}`),
                        { code: "MODEL_UNRESOLVED" },
                    );
                }
                throw new Error(`Unknown distiller model: ${opts?.distillerModel}. ${error?.message || String(error)}`);
            }
        }
        // Dead-model guard: the reborn session's grounding turn runs on the
        // session's model. If that model no longer resolves (a common regen
        // trigger is exactly a removed model), regenerating verbatim would
        // discard the transcript and then wedge on the dead model. Require a
        // live replacement rather than making a broken session strictly worse.
        const currentModel = (session as any).model as string | undefined;
        if (!targetModel && currentModel) {
            try {
                resolveRequested(currentModel);
            } catch (error: any) {
                if (error?.code === "MODEL_AMBIGUOUS") throw error;
                throw Object.assign(new Error(
                    `Session model '${currentModel}' is no longer available; pass a replacement model to regenerate this session. `
                    + `${error?.message || String(error)}`,
                ), { code: "MODEL_UNRESOLVED" });
            }
        }
        const attemptId = buildLifecycleCommandId("regenerate");
        await this.sendCommand(sessionId, {
            cmd: "regenerate",
            id: attemptId,
            args: {
                ...(opts?.handoff ? { handoff: String(opts.handoff).slice(0, 4_000) } : {}),
                ...(opts?.instructions ? { instructions: String(opts.instructions).slice(0, 4_000) } : {}),
                ...(opts?.distillMode === "deterministic" ? { distill_mode: "deterministic" } : {}),
                ...(distillerModel ? { distillerModel } : {}),
                ...(distillerReasoningEffort ? { distillerReasoningEffort } : {}),
                ...(distillerContextTier ? { distillerContextTier } : {}),
                ...(targetModel ? { model: targetModel } : {}),
                ...(opts?.force ? { force: true } : {}),
                source: opts?.source ?? "operator",
            },
        }, { identityAccess: opts?.identityAccess });
        return { attemptId };
    }

    /**
     * Steer the session's running turn: add guidance that the model receives
     * at its next model call (session turn control,
     * docs/proposals/session-turn-control.md section 4.3).
     *
     * Needs the `sessions.steering` feature for `opts.caller.viewer` (cluster
     * scope without a viewer). The steer is recorded as a `user.steer`
     * session event in the same transaction that checks a turn-control turn
     * is running; its one outcome (`session.control_outcome`) is written when
     * the turn ends.
     *
     * Retry with the same `requestId` only after a transport failure: the
     * retry gets the first answer (`repeat: true`) and records nothing new.
     * After `no_turn` or `legacy_turn`, send the text as an ordinary message
     * with a new client message id instead; never retry that request id.
     *
     * `opts.caller` is trusted: the Web API overwrites it from the
     * authenticated request. The text size limit is the ordinary message
     * limit of the transport (the Web API's JSON body limit).
     *
     * Convert a queued message: pass its client message id as
     * `replacesClientMessageId` and its text as `text`. A delivered steer
     * replaces the message, which then never runs as its own turn. Refused
     * `already_received` once the message reached a turn; a new request for
     * the same message repeats the first answer while its steer is open or
     * delivered. A steer that is not delivered leaves the message queued.
     * `replacesClientMessageId` must be one of the `clientMessageIds` given in
     * `options.clientMessageIds` when the message was sent; a message sent
     * without client message ids cannot be converted (the steer is accepted
     * but the message also runs).
     */
    async steerSessionTurn(sessionId: string, opts: SteerTurnOptions): Promise<SteerTurnResult> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "steerSessionTurn", { sharedWrite: true });
        await this._assertSessionNotDetached(sessionId);
        const text = opts?.text;
        if (typeof text !== "string" || !text.trim()) {
            throw invalidTurnControlRequest("steerSessionTurn requires non-empty text");
        }
        const requestId = validTurnControlRequestId(opts?.requestId, "steerSessionTurn");
        if (requestId === undefined) {
            throw invalidTurnControlRequest("steerSessionTurn requires a requestId");
        }
        const replaces = validReplacesClientMessageId(opts?.replacesClientMessageId);
        if ((await this._catalog!.getSession(sessionId).catch(() => null))?.sessionKind === "workflow") {
            throw workflowNotConversationalError(sessionId);
        }
        // A person's steer into a workflow agent state's subtree is refused; a parent agent's (agent-stamped) passes.
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "steer", opts?.caller?.sender);
        await this._assertOrchestrationVersionSupported(`session-${sessionId}`, sessionId, "steerSessionTurn");
        // The flag gates new steers only. The catalog checks it under the
        // session row lock after its request-id retry lookup, so a retry of
        // an already recorded request id still gets its first answer (or
        // request_id_reused) after the flag was turned off.
        const steeringAllowed = await this._steeringEnabled(opts?.caller);
        const added = await this._turnControlAdd(sessionId, "steer", text, requestId, opts?.caller, steeringAllowed, replaces);
        if ("refused" in added) return { outcome: added.refused };
        return {
            outcome: "accepted",
            steerId: added.seq,
            turn: added.turn,
            ...(added.repeat ? { repeat: true as const } : {}),
        };
    }

    /**
     * Stop the session's running turn without completing, cancelling or
     * deleting the session.
     *
     * A turn that listens for controls (orchestration 1.0.81 and later) gets
     * the Stop as a `user.stop` session event; this method then waits for
     * its outcome. An older turn (`legacy_turn`) takes the earlier event
     * path. Stop is never gated by a feature flag. Valid for system sessions
     * too; only group/container rows are not sessions and cannot be stopped.
     *
     * On the turn-control path, pass `requestId` to make a retry after a
     * transport failure safe: it reuses the recorded control. The legacy
     * event path does not deduplicate requests by this id.
     *
     * Outcomes:
     *  - stopped: the turn ended stopped.
     *  - too_late: the Stop was accepted after the turn's model run had
     *    finished; the turn completed normally.
     *  - stop_forced: legacy path only.
     *  - no_active_turn: nothing was running (`detail` names any other
     *    refusal, for example `not_found`).
     *  - timeout: no outcome was observed before `timeoutMs`. `controlSeq`
     *    identifies the accepted Stop, not proof that it is still open.
     *    Read its outcome before deciding whether another action is needed.
     */
    async stopSessionTurn(sessionId: string, opts?: StopTurnOptions): Promise<StopTurnResult> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, opts?.identityAccess, "stopSessionTurn", { sharedWrite: true });
        // Stopping an in-flight turn is a safety action and stays allowed on detached sessions.
        const reason = opts?.reason ?? "Stopped by user";
        if (typeof reason !== "string") {
            throw invalidTurnControlRequest("stopSessionTurn reason must be a string");
        }
        const requestId = validTurnControlRequestId(opts?.requestId, "stopSessionTurn") ?? crypto.randomUUID();
        const timeoutMs = validStopTimeoutMs(opts?.timeoutMs);
        // Stage 2.4 (PR 235 a7562559): a Workflow session has no turn: Stop answers so, with no turn control recorded.
        // Its run stops with the Workflow's own Stop or Cancel.
        const target = await this._catalog!.getSession(sessionId);
        if (target?.sessionKind === "workflow") {
            return { outcome: "no_active_turn", detail: "a Workflow session has no turn; stop or cancel its Workflow instead" };
        }
        await this._assertOrchestrationVersionSupported(`session-${sessionId}`, sessionId, "stopSessionTurn");
        const added = await this._turnControlAdd(sessionId, "stop", reason, requestId, opts?.caller);
        if ("refused" in added) {
            if (added.refused === "legacy_turn") {
                return this._legacyStopSessionTurn(sessionId, { reason, timeoutMs });
            }
            if (added.refused === "no_turn") {
                const cancelledSignalWait = await this._tryStopParkedSignalWait(sessionId, reason, requestId, timeoutMs);
                if (cancelledSignalWait) return cancelledSignalWait;
                return { outcome: "no_active_turn", detail: "no turn is running" };
            }
            return { outcome: "no_active_turn", detail: added.refused };
        }
        return this._waitForStopOutcome(sessionId, added.seq, added.turn, timeoutMs);
    }

    /**
     * If the session is currently parked on a durable `wait_for_signal` or `wait_for_any`,
     * send a `waitId`-scoped `cancel_signal_wait` command and await confirmation.
     * Re-reads live KV `signals.state.v1` rather than a stale CMS status snapshot.
     */
    private async _tryStopParkedSignalWait(
        sessionId: string,
        reason: string,
        requestId: string,
        timeoutMs: number,
    ): Promise<StopTurnResult | null> {
        const signalState = await this.getSessionSignalState(sessionId).catch(() => null);
        const waitId = signalState?.pendingWait?.waitId;
        if (!waitId || signalState?.interrupted) return null;
        const orchId = `session-${sessionId}`;
        const cmdId = `stop-signal-${requestId}`;
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify({
                type: "cmd",
                cmd: "cancel_signal_wait",
                id: cmdId,
                args: { waitId, reason, winner: "stop" },
            }),
            sessionId,
        });
        const deadline = Date.now() + Math.max(1_000, Math.min(timeoutMs, 15_000));
        const respKey = commandResponseKey(cmdId);
        while (Date.now() < deadline) {
            try {
                const raw = await this._duroxideClient.getValue(orchId, respKey);
                if (raw) {
                    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
                    if (parsed?.result?.cancelled) {
                        return { outcome: "stopped", detail: "signal wait stopped" };
                    }
                    return null;
                }
            } catch {}
            await new Promise((r) => setTimeout(r, 100));
        }
        return { outcome: "timeout", detail: "signal wait cancel enqueued; confirmation timed out" };
    }

    /**
     * Read the metadata-only durable signal state (`signals.state.v1` KV projection)
     * for a session: active wait/race, buffered signal metadata (never raw payloads),
     * and last race outcome.
     */
    async getSessionSignalState(sessionId: string): Promise<SessionSignalStateView> {
        this._ensureStarted();
        const session = await this._catalog!.getSession(sessionId);
        if (!session) {
            throw createSignalError("NOT_FOUND", 404, `Session ${sessionId.slice(0, 8)} was not found.`);
        }
        const empty: SessionSignalStateView = {
            version: 1,
            pendingWait: null,
            interrupted: false,
            bufferedCount: 0,
            bufferLimit: SIGNAL_BUFFER_LIMIT,
            buffered: [],
            lastRaceOutcome: null,
        };
        if (!this._duroxideClient || typeof this._duroxideClient.getValue !== "function") {
            return empty;
        }
        try {
            const raw = await this._duroxideClient.getValue(`session-${sessionId}`, SIGNAL_STATE_KV_KEY);
            if (!raw) return empty;
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== "object") return empty;
            return {
                version: 1,
                pendingWait: parsed.pendingWait ?? null,
                interrupted: parsed.interrupted === true,
                bufferedCount: Number(parsed.bufferedCount) || 0,
                bufferLimit: Number(parsed.bufferLimit) || SIGNAL_BUFFER_LIMIT,
                buffered: Array.isArray(parsed.buffered) ? parsed.buffered : [],
                lastRaceOutcome: parsed.lastRaceOutcome ?? null,
            };
        } catch {
            return empty;
        }
    }

    /**
     * Raise a typed durable signal (`SessionSignalV1`) into a session.
     * Start-aware for pending sessions (starts at latest orchestration version 1.0.89+)
     * and enforces terminal-session (410) and version (409 SIGNALS_UNSUPPORTED) checks.
     */
    async raiseSignal(
        sessionId: string,
        name: string,
        opts?: RaiseSignalOptions,
    ): Promise<RaiseSignalReceipt> {
        this._ensureStarted();
        const signalId = opts?.signalId ?? crypto.randomUUID();
        const { envelope } = buildSignalEnvelope({
            name,
            signalId,
            source: opts?.source ?? { kind: "api" },
            data: opts?.data,
            payloadRef: opts?.payloadRef,
            wake: opts?.wake === true,
        });

        const session = await this._catalog!.getSession(sessionId);
        if (!session) {
            throw createSignalError("NOT_FOUND", 404, `Session ${sessionId.slice(0, 8)} was not found.`);
        }
        if ((session as any).serviceKind) {
            throw createSignalError("INVALID_SIGNAL", 409, `Session ${sessionId.slice(0, 8)} is a service session and cannot accept signals.`);
        }
        if (session.sessionKind === "workflow") {
            throw createSignalError("INVALID_SIGNAL", 409, `Session ${sessionId.slice(0, 8)} is a Workflow session and does not accept session signals.`);
        }
        await assertSignalTarget(this._catalog, sessionId, "Raise signal");
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "event");

        await this._assertSessionNotDetached(sessionId);

        const orchId = `session-${sessionId}`;
        await this._assertOrchestrationVersionSupported(orchId, sessionId, "raiseSignal");

        if (session.state === "failed" || session.state === "cancelled" || session.state === "completed") {
            throw createSignalError("SESSION_TERMINAL", 410, `Session ${sessionId.slice(0, 8)} is terminal (${session.state}) and cannot accept signals.`);
        }

        let status: string | undefined;
        try {
            status = (await this._duroxideClient.getStatus(orchId))?.status;
        } catch {
            status = undefined;
        }
        if (status === "Completed" || status === "Failed" || status === "Terminated") {
            throw createSignalError("SESSION_TERMINAL", 410, `Session ${sessionId.slice(0, 8)} is terminal and cannot accept signals.`);
        }

        if (status === "Running") {
            const version = await this._readOrchestrationVersion(orchId);
            if (version && !isSignalSupportedOrchestrationVersion(version)) {
                throw createSignalError(
                    "SIGNALS_UNSUPPORTED",
                    409,
                    `Session ${sessionId.slice(0, 8)} runs orchestration ${version}; durable signals require 1.0.89+.`,
                );
            }
        } else {
            const startVersion = DURABLE_SESSION_LATEST_VERSION;
            const input: Record<string, unknown> = {
                sessionId,
                config: {
                    ...(session.toolsSandboxKind === "dedicated" ? savedFolders(await this._catalog!.getSessionCreationConfig?.(sessionId)) : {}),
                    ...(session.model ? { model: session.model } : {}),
                    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
                    ...(session.contextTier ? { contextTier: session.contextTier } : {}),
                },
                sourceOrchestrationVersion: startVersion,
                iteration: 0,
                blobEnabled: true,
                idleTimeout: session.parentSessionId ? -1 : 1_800,
                inputGracePeriod: session.parentSessionId ? -1 : 30,
                ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
                ...(session.isSystem ? { isSystem: true } : {}),
                ...(session.agentId ? { agentId: session.agentId } : {}),
            };
            await this._duroxideClient.startOrchestrationVersioned(
                orchId,
                DURABLE_SESSION_ORCHESTRATION_NAME,
                input,
                startVersion,
            );
            await this._catalog!.updateSession(sessionId, {
                orchestrationId: orchId,
                ...(envelope.wake ? { state: "running" } : {}),
                lastActiveAt: new Date(),
            }).catch(() => {});
        }

        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify({ signal: envelope }),
            sessionId,
        });

        return {
            sessionId,
            signalId: envelope.signalId,
            name: envelope.name,
            wake: envelope.wake,
            raisedAt: envelope.raisedAt,
            accepted: true,
        };
    }

    /** Resolve `sessions.steering` for the caller's viewer (cluster scope without one). */
    private async _steeringEnabled(caller: TurnControlCaller | undefined): Promise<boolean> {
        // Always on (code-owned): no catalog read; stored settings do not apply.
        if (isAlwaysOn(STEERING_FEATURE_KEY)) return true;
        const features = this._catalog?.features;
        if (!features) return false;
        const snapshot = await features.snapshot([STEERING_FEATURE_KEY]);
        const definition = snapshot?.definitions?.find((row) => row.featureKey === STEERING_FEATURE_KEY);
        if (!definition) return false;
        const settings = Array.isArray(snapshot.settings) ? snapshot.settings : [];
        const cluster = settings.find((row) => row.featureKey === STEERING_FEATURE_KEY && row.scope === "cluster");
        const principal = caller?.viewer?.principal;
        const user = principal
            ? settings.find((row) => row.featureKey === STEERING_FEATURE_KEY && row.scope === "user"
                && row.owner?.provider === principal.provider && row.owner?.subject === principal.subject)
            : undefined;
        return resolveFeatureDefinition(definition, cluster, user).enabled;
    }

    /** Add a control; a catalog without the turn-control procedures answers like a legacy turn. */
    private async _turnControlAdd(
        sessionId: string,
        kind: "steer" | "stop",
        text: string,
        requestId: string,
        caller: TurnControlCaller | undefined,
        steeringAllowed = true,
        replacesClientMessageId?: string,
    ): Promise<TurnControlAddResult> {
        const actor = normalizeMessageSender(caller?.sender) ?? null;
        try {
            return await this._catalog!.turnControlAdd(sessionId, kind, text, requestId, actor, steeringAllowed, replacesClientMessageId);
        } catch (error) {
            if (error instanceof TurnControlUnavailableError) {
                // Without the procedures nothing was recorded, so no retry can be owed an answer.
                return kind === "steer" && !steeringAllowed ? { refused: "steering_disabled" } : { refused: "legacy_turn" };
            }
            throw error;
        }
    }

    /** Poll the accepted Stop's outcome (P6). */
    private async _waitForStopOutcome(sessionId: string, seq: number, turn: number, timeoutMs: number): Promise<StopTurnResult> {
        const deadline = Date.now() + Math.max(0, timeoutMs);
        let after = seq;
        for (;;) {
            // A failed read reaches the caller: it is not an empty page. A
            // retry with the same request id is safe and reads again.
            const page = await this._catalog!.getSessionEvents(
                sessionId, after, OUTCOME_PAGE_LIMIT, [TURN_CONTROL_EVENT_TYPES.outcome],
            );
            for (const event of page) {
                if (event.seq > after) after = event.seq;
                const data = event.data as Partial<ControlOutcomeEventData> | null;
                if (Number(data?.seq) !== seq) continue;
                if (data?.outcome === "stopped" || data?.outcome === "too_late") {
                    return { outcome: data.outcome, turnIndex: turn, controlSeq: seq };
                }
            }
            if (page.length >= OUTCOME_PAGE_LIMIT) continue;
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await sleep(Math.min(TURN_CONTROL_OUTCOME_POLL_MS, remaining));
        }
        return {
            outcome: "timeout",
            turnIndex: turn,
            controlSeq: seq,
            detail: "the Stop was accepted; no outcome was observed before the timeout",
        };
    }

    /**
     * Today's Stop path for turns that do not listen for controls
     * (orchestration 1.0.80 and older): a stop event on the turn-scoped stop
     * queue (stopTurn.<activeTurnIndex>) that the orchestration races
     * against the in-flight runTurn activity, then a poll of the KV
     * command-response channel.
     *
     * Called by stopSessionTurn on a `legacy_turn` refusal.
     */
    private async _legacyStopSessionTurn(
        sessionId: string,
        opts?: { reason?: string; timeoutMs?: number },
    ): Promise<StopTurnResult> {
        this._ensureStarted();
        const row = await this._catalog!.getSession(sessionId).catch(() => null);
        if (!row || row.deletedAt) {
            return { outcome: "no_active_turn", detail: "session not found" };
        }
        const turnIndex = row.activeTurnIndex;
        if (row.state !== "running" || turnIndex == null) {
            return {
                outcome: "no_active_turn",
                detail: `session is not running a turn (state=${row.state})`,
            };
        }

        const orchId = `session-${sessionId}`;
        const id = buildLifecycleCommandId("stop-turn");
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: stopTurnQueueName(turnIndex),
            payload: JSON.stringify({
                id,
                reason: opts?.reason ?? "Stopped by user",
                requestedAt: Date.now(),
            }),
            sessionId,
            beforeSend: () => this._assertOrchestrationLive(orchId, sessionId, "stopSessionTurn"),
        });

        const timeoutMs = opts?.timeoutMs ?? 30_000;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const resp = await this.getCommandResponse(sessionId, id).catch(() => null);
            if (resp) {
                if (resp.error) {
                    return { outcome: "no_active_turn", turnIndex, detail: resp.error };
                }
                const result = (resp.result ?? {}) as Partial<StopTurnResult>;
                return {
                    outcome: result.outcome ?? "stopped",
                    turnIndex: result.turnIndex ?? turnIndex,
                    ...(result.detail ? { detail: result.detail } : {}),
                };
            }
            await sleep(400);
        }
        // If the turn ended between the CMS read and the enqueue, the stop
        // event rots unread in a dead turn-scoped queue (harmless) and no
        // response will ever appear.
        return {
            outcome: "timeout",
            turnIndex,
            detail: "no stop response before timeout; refresh session state",
        };
    }

    /**
     * Restart a system session: dispose of the current one as the
     * disposition says, then start a fresh one for the same agent.
     * With startReplacement: false, remove the session and start nothing.
     */
    async restartSystemSession(
        agentIdOrSessionId: string,
        options: RestartSystemSessionOptions,
    ): Promise<RestartSystemSessionResult> {
        this._ensureStarted();
        if (!options?.disposition) {
            throw Object.assign(
                new Error(
                    "restartSystemSession requires a disposition: complete, terminate, or hard_delete "
                    + "(HTTP callers send it inside the options envelope: {\"options\":{\"disposition\":\"complete\"}})",
                ),
                { code: "INVALID_REQUEST" },
            );
        }

        const disposition = normalizeSystemRestartDisposition(options.disposition);
        if (options.startReplacement === false) {
            return this._removeSystemSession(agentIdOrSessionId, disposition, options);
        }
        const plan = this._resolveSystemAgentPlan(agentIdOrSessionId);
        const sessionId = plan.sessionId;
        const reason = options.reason ?? `Restarting system session ${plan.agent.id}`;
        const existingRow = await this._catalog!.getSession(sessionId);
        const previousSessionExisted = Boolean(existingRow);
        const providerStore = this._catalog!.providers;
        let persistedRoute: DefaultTuple | null = null;
        let persistedSource: string | null = null;
        if (providerStore) {
            const [defaults, overrides, credentials] = await Promise.all([
                providerStore.getDefaults(null),
                providerStore.listSystemAgentModels(),
                providerStore.allCredentials(),
            ]);
            const override = overrides.find((candidate) => candidate.agentId === plan.agent.id);
            if (override) {
                persistedRoute = override;
                persistedSource = "agent_override";
            } else if (defaults.system.provider && defaults.system.model) {
                persistedRoute = defaults.system;
                persistedSource = "system_default";
            } else {
                persistedRoute = this._firstAvailableTuple(
                    credentials,
                    (provider) => provider.class === "shared" || provider.systemUseEnabled === true,
                );
                persistedSource = persistedRoute ? "first_available" : null;
            }
        }
        let defaultModel = options.model
            ?? persistedRoute?.model
            ?? existingRow?.model
            ?? this._modelProviders?.defaultModel;
        if (!defaultModel) {
            throw new Error("Cannot restart system session without a configured default model");
        }
        let restartReasoning = Object.prototype.hasOwnProperty.call(options, "reasoningEffort")
            ? options.reasoningEffort ?? null
            : persistedRoute?.reasoning ?? existingRow?.reasoningEffort ?? null;
        let restartContext = Object.prototype.hasOwnProperty.call(options, "contextTier")
            ? options.contextTier ?? null
            : persistedRoute?.context ?? existingRow?.contextTier ?? null;
        let restartSource = options.modelResolutionSource ?? persistedSource ?? existingRow?.modelResolutionSource ?? "manual_restart";
        if (providerStore) {
            if (!this._modelProviders) {
                throw new Error("Cannot restart system session without a provider type catalog");
            }
            const credentials = await providerStore.allCredentials();
            const validated = resolveRuntimeModelSelection(this._modelProviders, credentials, {
                requestedModel: defaultModel,
                requestedReasoning: restartReasoning,
                requestedContext: restartContext,
                eligible: (provider) => provider.class === "shared" || provider.systemUseEnabled === true,
            });
            defaultModel = validated.model;
            restartReasoning = validated.reasoning as ReasoningEffort | null;
            restartContext = validated.context as ContextTier | null;
            if (!options.modelResolutionSource && !persistedSource) restartSource = validated.source;
        }
        const operationId = options.operationId ?? `manual:${buildLifecycleCommandId("system-restart")}`;
        const claimId = buildLifecycleCommandId("system-restart-claim");
        if (providerStore) {
            const claim = await providerStore.claimSystemRestart({
                agentId: plan.agent.id,
                operationId,
                claimId,
                model: defaultModel,
                reasoning: restartReasoning,
                context: restartContext,
                disposition,
            });
            if (claim !== "claimed") {
                return {
                    agentId: plan.agent.id,
                    agentName: plan.agent.name,
                    sessionId,
                    disposition,
                    previousSessionExisted,
                    startResults: [],
                    skippedReason: claim,
                };
            }
        }

        if (existingRow && !existingRow.isSystem) {
            throw new Error(`Session ${sessionId.slice(0, 8)} exists but is not a system session`);
        }

        try {
        if (existingRow) {
            await this._disposeSystemSession(sessionId, disposition, reason, "restart", options.timeoutMs);
        }

        const startResults = await startSystemAgents({
            catalog: this._catalog!,
            duroxideClient: this._duroxideClient,
            agents: this._systemAgents,
            defaultModel,
            defaultReasoningEffort: restartReasoning as ReasoningEffort | null,
            defaultContextTier: restartContext as ContextTier | null,
            modelResolutionSource: restartSource,
            blobEnabled: this.config.blobEnabled,
            dehydrateThreshold: this.config.waitThreshold ?? DEFAULT_SYSTEM_AGENT_DEHYDRATE_THRESHOLD,
            agentId: plan.agent.id,
            // The retained session id already has ledger rows from earlier
            // lifetimes; advance its ledger base so the new lifetime's
            // settles land on fresh keys instead of silently colliding.
            ...(providerStore ? {
                prepareRetainedSessionLedger: async (sid: string) => { await providerStore.bumpLedgerBase(sid); },
            } : {}),
        });
        const newSession = await this.getSession(sessionId).catch(() => null);
        if (!newSession) {
            throw new Error(`System session ${plan.agent.id} was not recreated`);
        }

        await providerStore?.finishSystemRestart(plan.agent.id, claimId, null);

        return {
            agentId: plan.agent.id,
            agentName: plan.agent.name,
            sessionId,
            disposition,
            previousSessionExisted,
            startResults,
        };
        } catch (error: any) {
            await providerStore?.finishSystemRestart(plan.agent.id, claimId, error?.message || String(error));
            throw error;
        }
    }

    /**
     * End the current lifetime of a system session. The disposition says how
     * the orchestration stops; then the CMS row and its facts are archived.
     * A missing orchestration instance is not an error.
     */
    private async _disposeSystemSession(
        sessionId: string,
        disposition: "complete" | "terminate" | "hard_delete",
        reason: string,
        purpose: "restart" | "removal",
        timeoutMs?: number,
    ): Promise<void> {
        if (disposition === "complete") {
            const view = await this.getSession(sessionId).catch(() => null);
            if (view && view.status !== "completed" && view.status !== "failed" && view.status !== "cancelled") {
                try {
                    await this.sendCommand(sessionId, {
                        cmd: "done",
                        id: buildLifecycleCommandId(`done-system-${purpose}`),
                        args: { reason },
                    });
                    await this._waitForSession(
                        sessionId,
                        (current) => current != null && (current.status === "completed" || current.status === "failed" || current.status === "cancelled"),
                        timeoutMs ?? SESSION_COMMAND_SETTLE_TIMEOUT_MS,
                    );
                } catch (err) {
                    if (!isIgnorableRestartCommandError(err)) throw err;
                }
            }
            await this._deleteSystemOrchestrationInstance(sessionId);
            await this._archiveSystemSessionForRestart(sessionId, "completed", reason);
        } else if (disposition === "terminate") {
            await this._terminateSystemOrchestrationInstance(sessionId, reason, purpose);
            await this._archiveSystemSessionForRestart(sessionId, "cancelled", `Terminated for ${purpose}: ${reason}`);
        } else {
            await this._deleteSystemOrchestrationInstance(sessionId);
            await this._archiveSystemSessionForRestart(sessionId, "failed", `Hard-deleted for ${purpose}: ${reason}`);
        }
    }

    /**
     * restartSystemSession with startReplacement: false. Removes a system
     * session and starts nothing in its place:
     *
     *   1. Find the session. A known agent gives its session id. An agent
     *      this client does not know (an orphan) is found by its session
     *      row: by session id, then by the id derived from the agent id,
     *      then by the agent id on the system rows (child agents).
     *   2. Refuse while a live worker loads the agent, or does not report
     *      which agents it loads. That worker would create it again.
     *   3. Stop the orchestration as the disposition says, then archive the
     *      row (it is soft-deleted, like on a restart).
     *
     * It does not take the rollout claim of a restart: there is no model to
     * roll out, and archiving a row twice is harmless.
     */
    private async _removeSystemSession(
        agentIdOrSessionId: string,
        disposition: "complete" | "terminate" | "hard_delete",
        options: RestartSystemSessionOptions,
    ): Promise<RestartSystemSessionResult> {
        let plan: SystemAgentSessionPlan | null = null;
        try {
            plan = this._resolveSystemAgentPlan(agentIdOrSessionId);
        } catch (err: any) {
            if (err?.code !== "NOT_FOUND") throw err;
        }

        let row: SessionRow | null = null;
        if (plan) {
            row = await this._catalog!.getSession(plan.sessionId);
        } else {
            const target = String(agentIdOrSessionId).trim();
            const candidates = [...new Set([target, target.replace(/^session-/, ""), systemAgentUUID(target)])];
            for (const candidate of candidates) {
                row = await this._catalog!.getSession(candidate);
                if (row) break;
            }
            if (!row) {
                // A child system agent's session id also depends on its
                // parent's, so look for the agent id among the system rows.
                const systemRows = await this._catalog!.listSessionsPage({ systemFilter: "only", limit: 200 });
                const matches = systemRows.filter((candidate) => candidate.isSystem && candidate.agentId === target);
                if (matches.length > 1) {
                    throw Object.assign(
                        new Error(
                            `Several system sessions have agent id "${target}": `
                            + `${matches.map((match) => match.sessionId).join(", ")}. Pass the session id.`,
                        ),
                        { code: "INVALID_REQUEST" },
                    );
                }
                row = matches[0] ?? null;
            }
        }
        // A session that is not a system session gets the same answer as a
        // missing one: an admin whose scope is the cluster must not learn
        // that a person's private session exists.
        if (!plan && (!row || !row.isSystem)) {
            throw Object.assign(new Error(`No system session found for "${String(agentIdOrSessionId).trim()}".`), { code: "NOT_FOUND" });
        }

        const sessionId = plan?.sessionId ?? row!.sessionId;
        if (row && !row.isSystem) {
            throw Object.assign(
                new Error(`Session ${sessionId.slice(0, 8)} is not a system session. Use deleteSession to remove it.`),
                { code: "INVALID_REQUEST" },
            );
        }
        const agentId = plan?.agent.id ?? row?.agentId ?? null;

        const blocking = await this._workersThatWouldRecreate(agentId, sessionId);
        if (blocking.length > 0) {
            throw Object.assign(
                new Error(
                    `Cannot remove system session ${sessionId.slice(0, 8)} (agent ${agentId ?? "unknown"}): `
                    + `a live worker would create it again: ${blocking.join(", ")}. `
                    + "Remove the agent from those workers and restart them, then try again.",
                ),
                { code: SYSTEM_AGENT_LOADED, status: 409 },
            );
        }

        const reason = options.reason ?? `Removing system session ${agentId ?? sessionId}`;
        if (row) {
            await this._disposeSystemSession(sessionId, disposition, reason, "removal", options.timeoutMs);
        }
        return {
            agentId: agentId ?? sessionId,
            agentName: plan?.agent.name ?? agentId ?? sessionId,
            sessionId,
            disposition,
            previousSessionExisted: Boolean(row),
            startResults: [],
            retired: true,
        };
    }

    /**
     * Live workers that would create this system session again: the ones
     * that report its session (or, for older workers, its agent) as loaded,
     * and the ones that do not report their loaded agents at all.
     *
     * A worker is live while its last heartbeat is younger than 90 s, or
     * than 3 of its own heartbeat intervals when it reports a longer one.
     */
    private async _workersThatWouldRecreate(agentId: string | null, sessionId: string): Promise<string[]> {
        const now = Date.now();
        const blocking: string[] = [];
        for (const worker of await this._catalog!.listWorkers()) {
            const reported = (worker.state?.["system-agents"] ?? undefined) as
                { loaded?: unknown; sessions?: unknown; heartbeatMs?: unknown } | undefined;
            const heartbeatMs = typeof reported?.heartbeatMs === "number" && Number.isFinite(reported.heartbeatMs) && reported.heartbeatMs > 0
                ? reported.heartbeatMs
                : 0;
            const liveWindowMs = Math.max(LIVE_WORKER_HEARTBEAT_MS, 3 * heartbeatMs);
            if (new Date(worker.updatedAt).getTime() < now - liveWindowMs) continue;
            const loaded = reported?.loaded;
            if (!Array.isArray(loaded)) {
                blocking.push(`${worker.workerNodeId} (does not report its system agents)`);
                continue;
            }
            // The session ids the worker would create. A child agent's id
            // depends on its parent's, so the agent id alone matches rows
            // the worker would not create (after the agent moved).
            const sessions = reported?.sessions;
            const wouldCreate = Array.isArray(sessions)
                ? sessions.includes(sessionId)
                : loaded.some((id) => typeof id === "string" && (id === agentId || systemAgentUUID(id) === sessionId));
            if (wouldCreate) blocking.push(worker.workerNodeId);
        }
        return blocking;
    }

    // ─── Session Events ──────────────────────────────────────

    /**
     * Get a provider-capped page of CMS events for a session, ordered ascending by seq.
     * Omit afterSeq (or pass undefined) for the latest page; pass 0 for the first page
     * (oldest events first) or a positive sequence number for the next forward page.
     * Use forward paging from 0 or getSessionEventsBefore() backward paging to drain complete history.
     * eventTypes narrows the page to those event types server-side (e.g. chat
     * message types for transcript paging); omit for the full stream.
     */
    async getSessionEvents(sessionId: string, afterSeq?: number, limit?: number, eventTypes?: string[]): Promise<import("./cms.js").SessionEvent[]> {
        this._ensureStarted();
        return this._catalog!.getSessionEvents(sessionId, afterSeq, limit, eventTypes);
    }

    /**
     * The canvas data plane's last-value rows for one session (migration
     * 0047): current doc pointer + latest merged tick per slot. The browser's
     * snapshot source on subscribe and on seq gaps. Empty when the plane is
     * absent (older deployment) — callers fall back to canvas_data events.
     */
    /** Public view link status for one canvas — never the token itself. */
    async getCanvasShareLink(sessionId: string, slot: number): Promise<{ exists: boolean; createdAt?: string; createdBy?: string }> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.getCanvasShareLinkInfo !== "function") return { exists: false };
        return catalog.getCanvasShareLinkInfo(sessionId, normalizeShareSlot(slot));
    }

    /**
     * Mint-or-rotate the ONE public view token for a canvas. The raw token
     * is generated here, returned exactly once, and only its sha256 hash is
     * stored — a rotate makes the previous link dead the moment the row
     * lands.
     */
    async resetCanvasShareLink(sessionId: string, slot: number, createdBy: string): Promise<{ token: string }> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.setCanvasShareLink !== "function") {
            throw new Error("this deployment predates canvas share links");
        }
        const { randomBytes, createHash } = await import("node:crypto");
        const token = randomBytes(32).toString("base64url");
        const hash = createHash("sha256").update(token, "utf8").digest("hex");
        await catalog.setCanvasShareLink(sessionId, normalizeShareSlot(slot), hash, createdBy || "");
        return { token };
    }

    /**
     * SERVER-INTERNAL: hash lookup for the token doors (WS subscribe and the
     * share doc/live routes). Deliberately NOT a wire operation — the raw
     * resolve must never be callable by clients.
     */
    async resolveCanvasShareTokenHash(tokenHash: string): Promise<{ sessionId: string; slot: number } | null> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.resolveCanvasShareToken !== "function") return null;
        return catalog.resolveCanvasShareToken(tokenHash);
    }

    async removeCanvasShareLink(sessionId: string, slot: number): Promise<{ removed: boolean }> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.removeCanvasShareLink !== "function") return { removed: false };
        return { removed: await catalog.removeCanvasShareLink(sessionId, normalizeShareSlot(slot)) };
    }

    async getCanvasLive(sessionId: string): Promise<Array<{ slot: number; seq: number; docRev: number; docSha: string; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.getCanvasLive !== "function") return [];
        if (typeof catalog?.canvasLiveAvailable === "function" && !(await catalog.canvasLiveAvailable())) return [];
        return catalog.getCanvasLive(sessionId);
    }

    async getLive(sessionId: string, topics?: string[]): Promise<Array<{ topic: string; seq: number; payload: Record<string, unknown>; updatedBy: string; updatedAt: string }>> {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.getLive !== "function") return [];
        if (typeof catalog?.liveAvailable === "function" && !(await catalog.liveAvailable())) return [];
        return catalog.getLive(sessionId, topics);
    }

    // ── The canvas KV store (migration 0064) ─────────────────────────
    //
    // Doors 1 (signed-in) and 2 (link, read-only) land here with a RESOLVED
    // principal; every rule is the SDK chokepoint's (canvas-kv.ts). The
    // runtime has already gated session read for door 1.

    /** The workflow store, when this catalog has one (the workflow human-input policy reads lineage from it). */
    private _workflowStoreOrNull(): import("./workflow/store.js").WorkflowStore | null {
        const catalog = this._catalog as any;
        return typeof catalog?.workflowStore === "function" ? catalog.workflowStore() : null;
    }

    /**
     * What a person may send to a session, by its workflow lineage (design 03
     * human-input denial): prompts, answers and steers are refused to a
     * session in a workflow agent state's subtree. Read access and lifecycle
     * controls are decided by the session's access rules, not here.
     */
    async getWorkflowInputPolicy(sessionId: string): Promise<WorkflowInputCapabilities> {
        this._ensureStarted();
        const store = this._workflowStoreOrNull();
        return workflowInputCapabilities(store ? await store.readWorkflowLineage(sessionId) : null);
    }

    private _canvasKvStore(): CanvasKvStore {
        this._ensureStarted();
        const catalog = this._catalog as any;
        if (typeof catalog?.canvasKvWrite !== "function") {
            throw Object.assign(new Error("this deployment's catalog predates the canvas KV store (migration 0064)"), { code: "NOT_FOUND" });
        }
        return catalog as CanvasKvStore;
    }

    private _mapCanvasKvErrors<T>(run: () => Promise<T>): Promise<T> {
        return run().catch((error: any) => {
            if (error instanceof CanvasKvError) {
                error.code = error.code === "INVALID_KEY" ? "INVALID_REQUEST" : error.code;
            }
            throw error;
        });
    }

    async readCanvasKv(
        sessionId: string,
        slot: number,
        principal: CanvasKvPrincipal,
        query: { prefix?: string | null; limit?: number | null; after?: string | null; key?: string | null } = {},
    ): Promise<CanvasKvReadResult> {
        return this._mapCanvasKvErrors(() => readCanvasKv(this._canvasKvStore(), sessionId, slot, principal, query));
    }

    async writeCanvasKv(
        sessionId: string,
        slot: number,
        principal: CanvasKvPrincipal,
        ops: CanvasKvWriteOp[],
    ): Promise<{ results: CanvasKvWriteResult[]; me: CanvasKvMe }> {
        // A person's write to a canvas of a workflow agent state's subtree is refused; the session's own agent writes as before.
        if (principal?.kind !== "agent") await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "canvas");
        return this._mapCanvasKvErrors(() => writeCanvasKv(this._canvasKvStore(), sessionId, slot, principal, ops));
    }

    /** Door 2: a link bearer reads; the link door is read-only until phase 4. */
    async readCanvasKvForLink(
        sessionId: string,
        slot: number,
        query: { prefix?: string | null; limit?: number | null; after?: string | null; key?: string | null } = {},
    ): Promise<CanvasKvReadResult> {
        const principal: CanvasKvPrincipal = { kind: "link", writerId: "link", label: null, writeEnabled: false };
        return this._mapCanvasKvErrors(() => readCanvasKv(this._canvasKvStore(), sessionId, slot, principal, query));
    }

    async setCanvasKvAccess(sessionId: string, slot: number, access: "owner" | "readers" | "link"): Promise<void> {
        const store = this._canvasKvStore() as any;
        await store.setCanvasKvAccess(sessionId, slot, access);
    }

    /**
     * Graph-search forensics (enhancedfactstore 07 P4): the `graph.searched`
     * events a session emitted — what graph queries it ran and how many results
     * each returned. Powers the agent-tuner graph-debug skill. Reads the latest
     * page of session events and filters to `graph.searched`.
     */
    async getSessionGraphSearches(sessionId: string, limit?: number): Promise<Array<{ seq: number; at: string; kind: string; query: unknown; resultCount: number }>> {
        this._ensureStarted();
        // Pull a generous page and filter; graph searches are sparse vs. all events.
        const events = await this._catalog!.getSessionEvents(sessionId, undefined, limit ?? 500);
        return events
            .filter((e: any) => e.eventType === "graph.searched")
            .map((e: any) => {
                const d = e.data ?? {};
                return { seq: e.seq, at: d.at ?? "", kind: d.kind ?? "", query: d.query, resultCount: d.resultCount ?? 0 };
            });
    }

    /**
     * Get a provider-capped older page before a sequence number, ordered by seq.
     * Call repeatedly with the oldest returned seq to drain complete history.
     */
    async getSessionEventsBefore(sessionId: string, beforeSeq: number, limit?: number, eventTypes?: string[]): Promise<import("./cms.js").SessionEvent[]> {
        this._ensureStarted();
        return this._catalog!.getSessionEventsBefore(sessionId, beforeSeq, limit, eventTypes);
    }

    /**
     * Get bounded event-emitter diagnostics for noisy worker/event buckets.
     */
    async getTopEventEmitters(opts: { since: Date; limit?: number }): Promise<TopEventEmitterRow[]> {
        this._ensureStarted();
        assertValidDate(opts.since, "since");
        const limit = clampInteger(opts.limit, DEFAULT_TOP_EVENT_EMITTER_LIMIT, 1, MAX_TOP_EVENT_EMITTER_LIMIT);
        return this._catalog!.getTopEventEmitters(opts.since, limit);
    }

    // ─── Status Watching ─────────────────────────────────────

    /**
     * Get current orchestration status for a session.
     * Returns parsed customStatus + orchestration status.
     */
    async getSessionStatus(sessionId: string): Promise<SessionStatusChange> {
        this._ensureStarted();
        const orchId = `session-${sessionId}`;
        const status = await this._duroxideClient.getStatus(orchId);
        let customStatus: any = null;
        if (status.customStatus) {
            try {
                customStatus = typeof status.customStatus === "string"
                    ? JSON.parse(status.customStatus)
                    : status.customStatus;
            } catch {}
        }
        return {
            customStatus,
            customStatusVersion: status.customStatusVersion || 0,
            orchestrationStatus: status.status,
        };
    }

    /**
     * Get per-orchestration runtime stats for a session, when supported by the provider.
     */
    async getOrchestrationStats(sessionId: string): Promise<SessionOrchestrationStats | null> {
        this._ensureStarted();
        const orchId = `session-${sessionId}`;
        const [statsResult, infoResult] = await Promise.allSettled([
            this._duroxideClient.getOrchestrationStats(orchId),
            this._duroxideClient.getInstanceInfo(orchId),
        ]);

        const output: SessionOrchestrationStats = {};

        if (statsResult.status === "fulfilled") {
            const stats = statsResult.value;
            if (stats && typeof stats === "object") {
                const historyEventCount = Number(stats.historyEventCount);
                if (Number.isFinite(historyEventCount)) output.historyEventCount = historyEventCount;

                const historySizeBytes = Number(stats.historySizeBytes);
                if (Number.isFinite(historySizeBytes)) output.historySizeBytes = historySizeBytes;

                const queuePendingCount = Number(stats.queuePendingCount);
                if (Number.isFinite(queuePendingCount)) output.queuePendingCount = queuePendingCount;

                const kvUserKeyCount = Number(stats.kvUserKeyCount);
                if (Number.isFinite(kvUserKeyCount)) output.kvUserKeyCount = kvUserKeyCount;

                const kvTotalValueBytes = Number(stats.kvTotalValueBytes);
                if (Number.isFinite(kvTotalValueBytes)) output.kvTotalValueBytes = kvTotalValueBytes;
            }
        }

        if (infoResult.status === "fulfilled") {
            const info = infoResult.value;
            if (info && typeof info.orchestrationVersion === "string" && info.orchestrationVersion.trim()) {
                output.orchestrationVersion = info.orchestrationVersion;
            }
        }

        return Object.keys(output).length > 0 ? output : null;
    }

    /**
     * Read the duroxide execution history for a session's current (or specified) execution.
     * Returns the raw event list from the duroxide orchestration engine.
     */
    async getExecutionHistory(sessionId: string, executionId?: number): Promise<ExecutionHistoryEvent[] | null> {
        this._ensureStarted();
        const orchId = `session-${sessionId}`;
        try {
            let execId = executionId;
            if (execId == null) {
                const executions: number[] = await this._duroxideClient.listExecutions(orchId);
                if (!Array.isArray(executions) || executions.length === 0) return null;
                execId = executions[executions.length - 1];
            }
            const events = await this._duroxideClient.readExecutionHistory(orchId, execId);
            if (!Array.isArray(events)) return null;
            return events.map((e: any) => ({
                eventId: Number(e.eventId) || 0,
                kind: String(e.kind || ""),
                ...(e.sourceEventId != null ? { sourceEventId: Number(e.sourceEventId) } : {}),
                timestampMs: Number(e.timestampMs) || 0,
                ...(e.data != null ? { data: String(e.data) } : {}),
            }));
        } catch {
            return null;
        }
    }

    /**
     * Get the latest KV-backed response payload for a session.
     */
    async getLatestResponse(sessionId: string): Promise<SessionResponsePayload | null> {
        this._ensureStarted();
        return this._readJsonValue<SessionResponsePayload>(sessionId, RESPONSE_LATEST_KEY);
    }

    // ── Session Metric Summaries ──────────────────────────────

    async getSessionMetricSummary(sessionId: string): Promise<SessionMetricSummary | null> {
        this._ensureStarted();
        return this._catalog!.getSessionMetricSummary(sessionId);
    }

    // ── Session footprint (sensor) ────────────────────────────

    private _footprintCache: FootprintCache | null = null;

    /**
     * Control-plane footprint for one session (never wakes it). TTL-cached
     * (§11 — TTL-only staleness by design); pass bypassCache for tests.
     */
    async getSessionFootprint(
        sessionId: string,
        opts?: { bypassCache?: boolean },
    ): Promise<SessionFootprint> {
        this._ensureStarted();
        if (!this._footprintCache) this._footprintCache = new FootprintCache();
        if (!opts?.bypassCache) {
            const cached = this._footprintCache.get(sessionId);
            if (cached) return cached;
        }
        const catalog = this._catalog!;
        const footprint = await computeSessionFootprint(
            {
                getSession: (id) => catalog.getSession(id),
                getSessionEventStats: (id, afterSeq) => catalog.getSessionEventStats(id, afterSeq),
                getSessionCompactionStats: (id, afterSeq) =>
                    catalog.getSessionCompactionStats(id, afterSeq),
                getSessionEventsBefore: (id, beforeSeq, limit, eventTypes) =>
                    catalog.getSessionEventsBefore(id, beforeSeq, limit, eventTypes),
                getSessionMetricSummary: (id) => catalog.getSessionMetricSummary(id),
                getDescendantSessionIds: (id) => catalog.getDescendantSessionIds(id),
                ...(this._factStore
                    ? { getSessionFactsStats: (id: string) => this.getSessionFactsStats(id) }
                    : {}),
                getOrchestrationStats: async (id) =>
                    (await this.getOrchestrationStats(id)) as Record<string, unknown> | null,
                getEpochBoundarySeq: async (id) => {
                    const rows = await catalog.getSessionEventsBefore(
                        id, Number.MAX_SAFE_INTEGER, 1, ["session.epoch_committed"],
                    );
                    return rows.length > 0 ? Number((rows[0] as any).seq) : null;
                },
            },
            sessionId,
        );
        this._footprintCache.set(footprint);
        return footprint;
    }

    /** Per-session token totals grouped by provider:model:reasoning, with turn count. */
    async getSessionTokensByModel(sessionId: string): Promise<TokensByModelRow[]> {
        this._ensureStarted();
        return this._catalog!.getSessionTokensByModel(sessionId);
    }

    async getSessionTreeStats(sessionId: string): Promise<SessionTreeStats | null> {
        this._ensureStarted();
        return this._catalog!.getSessionTreeStats(sessionId);
    }

    async getFleetStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<FleetStats> {
        this._ensureStarted();
        return this._catalog!.getFleetStats(opts);
    }

    async getUserStats(opts?: { includeDeleted?: boolean; since?: Date }): Promise<UserStats> {
        this._ensureStarted();
        const stats = await this._catalog!.getUserStats(opts);
        const sessionIds = [...new Set(stats.users.flatMap((user) =>
            user.byModel.flatMap((bucket) => bucket.sessionIds || []),
        ))];
        if (sessionIds.length === 0) return stats;

        const historySizeBySessionId = new Map<string, number>();
        await Promise.allSettled(sessionIds.map(async (sessionId) => {
            const orchestrationStats = await this.getOrchestrationStats(sessionId);
            const size = Number(orchestrationStats?.historySizeBytes);
            if (Number.isFinite(size) && size > 0) {
                historySizeBySessionId.set(sessionId, size);
            }
        }));

        let totalOrchestrationHistorySizeBytes = 0;
        for (const user of stats.users) {
            let userOrchestrationSize = 0;
            for (const bucket of user.byModel) {
                bucket.totalOrchestrationHistorySizeBytes = (bucket.sessionIds || [])
                    .reduce((sum, sessionId) => sum + (historySizeBySessionId.get(sessionId) || 0), 0);
                userOrchestrationSize += bucket.totalOrchestrationHistorySizeBytes;
            }
            user.totalOrchestrationHistorySizeBytes = userOrchestrationSize;
            totalOrchestrationHistorySizeBytes += userOrchestrationSize;
        }
        stats.totals.totalOrchestrationHistorySizeBytes = totalOrchestrationHistorySizeBytes;
        return stats;
    }

    // ─── User Profile (Admin Console) ───────────────────────

    /**
     * Read a single user's profile (settings + key-set flag). Returns
     * `null` when the principal has no row yet — callers should treat
     * that as the unconfigured state.
     *
     * The raw GitHub Copilot key is intentionally NOT returned here.
     * The Admin Console only needs to know whether one is set so it can
     * render "configured" / "not configured" affordances; the worker's
     * per-user token resolver reads the actual key directly from CMS.
     */
    async getUserProfile(principal: UserPrincipal): Promise<UserProfile | null> {
        this._ensureStarted();
        return this._catalog!.getUserProfile(principal);
    }

    /**
     * Replace the user's `profile_settings` JSON document. Creates the
     * user row lazily so settings can be saved before the principal has
     * created any sessions.
     * Saved multi-dashboard MoA settings are retained when a legacy client
     * omits them or submits an older schema; clear them with a v3 layout.
     */
    async setUserProfileSettings(
        principal: UserPrincipal,
        settings: Record<string, unknown>,
    ): Promise<UserProfile> {
        this._ensureStarted();
        return this._catalog!.setUserProfileSettings(principal, settings);
    }

    /**
     * Set or clear the per-user GitHub Copilot key. Pass `null` (or an
     * all-whitespace string) to remove the override and revert the user
     * to the worker's env-supplied default token.
     *
     * Warm sessions belonging to this user will rebind to the new
     * CopilotClient on their next `runTurn` (the SessionManager
     * detects the token change and recycles the warm handle).
     */
    async setUserGitHubCopilotKey(
        principal: UserPrincipal,
        key: string | null,
    ): Promise<UserProfile> {
        this._ensureStarted();
        return this._catalog!.setUserGitHubCopilotKey(principal, key);
    }

    /**
     * Set or clear the SYSTEM user's GitHub Copilot key (admin surface).
     * Ownerless system sessions resolve this key through the same per-user
     * path as owned sessions resolve their owner's key. The system user row
     * is created lazily on first set. `actor` — the admin performing the
     * change — is recorded in the system user's profile settings for audit
     * (pass `null` on anonymous/no-auth deployments).
     */
    async setSystemGitHubCopilotKey(
        actor: UserPrincipal | null,
        key: string | null,
    ): Promise<SystemGitHubCopilotKeyStatus> {
        this._ensureStarted();
        await this._catalog!.setUserGitHubCopilotKey(SYSTEM_USER_PRINCIPAL, key);
        const cleared = !(typeof key === "string" && key.trim().length > 0);
        await this._catalog!.setUserProfileSettings(SYSTEM_USER_PRINCIPAL, {
            githubCopilotKey: {
                changedBy: actor?.email || actor?.displayName || actor?.subject || "anonymous",
                changedAt: new Date().toISOString(),
                cleared,
            },
        });
        return this.getSystemGitHubCopilotKeyStatus();
    }

    /**
     * Whether a System GitHub Copilot key is configured, and who last
     * changed it. Never returns the key itself.
     */
    async getSystemGitHubCopilotKeyStatus(): Promise<SystemGitHubCopilotKeyStatus> {
        this._ensureStarted();
        const profile = await this._catalog!.getUserProfile(SYSTEM_USER_PRINCIPAL);
        const meta = (profile?.profileSettings as any)?.githubCopilotKey ?? {};
        return {
            configured: Boolean(profile?.githubCopilotKeySet),
            changedBy: typeof meta.changedBy === "string" ? meta.changedBy : null,
            changedAt: typeof meta.changedAt === "string" ? meta.changedAt : null,
        };
    }

    /**
     * Get per-session skill usage. Returns one row per (kind, name, plugin)
     * for either static skills (`skill.invoked`) or learned-knowledge reads
     * (`learned_skill.read`) the session has performed.
     */
    async getSessionSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SkillUsageRow[]> {
        this._ensureStarted();
        return this._catalog!.getSessionSkillUsage(sessionId, opts);
    }

    /**
     * Get skill usage rolled up across the spawn tree rooted at the given
     * session. Returns per-session breakdown, a flat rolled-up summary,
     * and total invocation count.
     */
    async getSessionTreeSkillUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeSkillUsage> {
        this._ensureStarted();
        return this._catalog!.getSessionTreeSkillUsage(sessionId, opts);
    }

    /**
     * Get fleet-wide skill usage broken down by `agentId` and skill kind.
     * Pass `since` for time-windowed reads (recommended for the default UI).
     */
    async getFleetSkillUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetSkillUsage> {
        this._ensureStarted();
        return this._catalog!.getFleetSkillUsage(opts);
    }

    /** Get per-session retrieval usage for enhanced facts, learned skills, and graph reads. */
    async getSessionRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<RetrievalUsageRow[]> {
        this._ensureStarted();
        return this._catalog!.getSessionRetrievalUsage(sessionId, opts);
    }

    /** Get retrieval usage rolled up across the spawn tree rooted at the given session. */
    async getSessionTreeRetrievalUsage(sessionId: string, opts?: { since?: Date }): Promise<SessionTreeRetrievalUsage> {
        this._ensureStarted();
        return this._catalog!.getSessionTreeRetrievalUsage(sessionId, opts);
    }

    /** Get fleet-wide retrieval usage broken down by agent and operation. */
    async getFleetRetrievalUsage(opts?: { since?: Date; includeDeleted?: boolean }): Promise<FleetRetrievalUsage> {
        this._ensureStarted();
        return this._catalog!.getFleetRetrievalUsage(opts);
    }

    /** Get exact graph node-key search/load usage for one session. */
    async getSessionGraphNodeUsage(sessionId: string, opts?: { since?: Date; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<GraphNodeUsageRow[]> {
        this._ensureStarted();
        return this._catalog!.getSessionGraphNodeUsage(sessionId, opts);
    }

    /** Get exact graph node-key search/load usage across the fleet. */
    async getFleetGraphNodeUsage(opts?: { since?: Date; includeDeleted?: boolean; limit?: number; nodeKeyLike?: string; kind?: GraphNodeUsageKind }): Promise<FleetGraphNodeUsage> {
        this._ensureStarted();
        return this._catalog!.getFleetGraphNodeUsage(opts);
    }

    /** Get requested graph edge-search shapes for one session. */
    async getSessionGraphEdgeSearchUsage(sessionId: string, opts?: { since?: Date; limit?: number }): Promise<GraphEdgeSearchUsageRow[]> {
        this._ensureStarted();
        return this._catalog!.getSessionGraphEdgeSearchUsage(sessionId, opts);
    }

    /**
     * Per-session non-shared facts, bucketed by knowledge namespace
     * (`skills` | `asks` | `intake` | `config` | `(other)`). Counts and
     * total `pg_column_size(value)` bytes only — never the values themselves.
     */
    async getSessionFactsStats(sessionId: string): Promise<{ sessionId: string; rows: FactsStatsRow[]; totalCount: number; totalBytes: number }> {
        this._ensureStarted();
        if (!this._factStore) return { sessionId, rows: [], totalCount: 0, totalBytes: 0 };
        const rows = await this._factStore.getSessionFactsStats(sessionId);
        return {
            sessionId,
            rows,
            totalCount: rows.reduce((acc, r) => acc + r.factCount, 0),
            totalBytes: rows.reduce((acc, r) => acc + r.totalValueBytes, 0),
        };
    }

    /**
     * Facts stats rolled up across the spawn tree rooted at `sessionId`.
     * Resolves descendant ids from the CMS first, then aggregates in the
     * facts schema. Returns per-session breakdown plus a flat roll-up.
     */
    async getSessionTreeFactsStats(sessionId: string): Promise<{
        rootSessionId: string;
        sessionIds: string[];
        rolledUp: FactsStatsRow[];
        totalCount: number;
        totalBytes: number;
    }> {
        this._ensureStarted();
        if (!this._factStore) {
            return { rootSessionId: sessionId, sessionIds: [sessionId], rolledUp: [], totalCount: 0, totalBytes: 0 };
        }
        const descendants = await this._catalog!.getDescendantSessionIds(sessionId);
        const ids = Array.from(new Set([sessionId, ...descendants]));
        const rolledUp = await this._factStore.getFactsStatsForSessions(ids);
        return {
            rootSessionId: sessionId,
            sessionIds: ids,
            rolledUp,
            totalCount: rolledUp.reduce((acc, r) => acc + r.factCount, 0),
            totalBytes: rolledUp.reduce((acc, r) => acc + r.totalValueBytes, 0),
        };
    }

    /**
     * Shared (cross-session) facts bucketed by namespace. Used for the
     * fleet "Facts" card to spot Facts Manager activity at a glance.
     */
    async getSharedFactsStats(): Promise<{ rows: FactsStatsRow[]; totalCount: number; totalBytes: number }> {
        this._ensureStarted();
        if (!this._factStore) return { rows: [], totalCount: 0, totalBytes: 0 };
        const rows = await this._factStore.getSharedFactsStats();
        return {
            rows,
            totalCount: rows.reduce((acc, r) => acc + r.factCount, 0),
            totalBytes: rows.reduce((acc, r) => acc + r.totalValueBytes, 0),
        };
    }

    // ─── Facts data-plane (Web API surface) ──────────────────────────
    //
    // These expose the FactStore/EnhancedFactStore data-plane so the Web API
    // can serve remote callers (e.g. the MCP server over --api-url) without a
    // direct database connection. The runtime derives the AccessContext from
    // the authenticated principal (see _apiAccessContext): under today's
    // binary-admission model an admitted caller is a privileged operator
    // (equivalent to the direct-DB placement the MCP server uses today), so
    // reads are unrestricted. Per-user fact scoping is future work; the derived
    // context — never client-supplied — is where it will land.

    private _requireFactStore(): FactStore {
        this._ensureStarted();
        if (!this._factStore) throw new Error("Facts store is not available on this deployment.");
        return this._factStore;
    }

    private _requireEnhancedFactStore(method: string) {
        const store = this._requireFactStore();
        if (!isEnhancedFactStore(store)) {
            const err = new EnhancedFactsUnsupportedError(method);
            (err as any).code = "FACTS_ENHANCED_UNSUPPORTED";
            throw err;
        }
        return store;
    }

    private _requireGraphStore(): GraphStore {
        this._ensureStarted();
        if (!this._graphStore) {
            const err = new Error("Graph store is not available on this deployment.");
            (err as any).code = "GRAPH_UNSUPPORTED";
            throw err;
        }
        return this._graphStore;
    }

    /**
     * Access context for API-brokered facts/graph reads — server-derived,
     * never from the client. Admin callers (and no-auth deployments) read
     * unrestricted, like an operator with direct DB access. A non-admin
     * admitted caller is limited to SHARED facts: private/session-scoped facts
     * of other sessions are off-limits (see _scopeReadForRole, which also drops
     * a client-supplied sessionId so it cannot target another session).
     */
    private _apiAccessContext(admin: boolean): AccessContext {
        return admin ? { unrestricted: true } : {};
    }

    /** Restrict a non-admin facts read to shared visibility; admins read as requested. */
    private _scopeReadForRole<T extends { scope?: string; sessionId?: string; namespace?: string }>(query: T, admin: boolean): T {
        if (admin) return query;
        return { ...query, scope: "shared", sessionId: undefined };
    }

    /** Capabilities of this deployment's fact/graph stores — the remote form of isEnhancedFactStore/isGraphStore. */
    factsCapabilities(): FactsCapabilities & { graph: boolean } {
        this._ensureStarted();
        const enhanced = Boolean(this._factStore && isEnhancedFactStore(this._factStore));
        const caps = enhanced ? (this._factStore as EnhancedFactStore).capabilities : { search: false, embedder: false };
        return { search: caps.search, embedder: caps.embedder, graph: Boolean(this._graphStore) };
    }

    async readFacts(query: ReadFactsQuery, opts?: { admin?: boolean; sessionId?: string }): Promise<{ count: number; facts: FactRecord[] }> {
        const admin = opts?.admin === true;
        // sessionId is stamped by the authenticated surface after a READ gate.
        // It grants one session, never unrestricted access to caller-supplied keys.
        if (!admin && opts?.sessionId) {
            await this._refuseIdentityFactTarget([opts.sessionId], "readFacts");
            return this._requireFactStore().readFacts({ ...query, sessionId: opts.sessionId }, { readerSessionId: opts.sessionId, grantedSessionIds: [opts.sessionId] });
        }
        const result = await this._requireFactStore().readFacts(this._scopeReadForRole(query, admin), this._apiAccessContext(admin));
        return this._withoutIdentityFacts(result);
    }

    /**
     * An owner-bound tree's facts stay inside the tree: an operator read over the API never returns them. A failed
     * identity lookup refuses the read.
     */
    private async _withoutIdentityFacts<T extends { facts?: any[]; results?: any[]; count?: number }>(result: T): Promise<T> {
        const field = Array.isArray(result?.facts) ? "facts" : Array.isArray((result as any)?.results) ? "results" : null;
        if (!field) return result;
        const rows = (result as any)[field] as any[];
        let kept: any[];
        try {
            kept = await dropIdentitySessionFacts(this._catalog as any, rows);
        } catch {
            const err = new Error("The session identity check failed; no facts were returned.");
            (err as any).code = "IDENTITY_LOOKUP_FAILED";
            throw err;
        }
        if (kept.length === rows.length) return result;
        return { ...result, [field]: kept, ...(typeof result.count === "number" ? { count: kept.length } : {}) };
    }

    /**
     * Refuse a fact read, write or delete that targets an owner-bound session while facts are off in its tree
     * (its bound identity's declared policy.features.facts). Every target must be a session the catalog knows (deleted sessions
     * included), and managed unless facts are on; an unknown target, a catalog without identity lookup or a failed
     * lookup refuses.
     */
    private async _refuseIdentityFactTarget(sessionIds: Array<string | null | undefined>, action: string): Promise<void> {
        const ids = [...new Set(sessionIds.filter((sid): sid is string => typeof sid === "string" && sid.length > 0))];
        if (ids.length === 0) return;
        const refuse = (code: string, why: string): never => {
            const err = new Error(`${action} refused: ${why} Nothing was changed.`);
            (err as any).code = code;
            throw err;
        };
        if (!catalogHasIdentityLookup(this._catalog as any)) refuse(IDENTITY_LOOKUP_UNAVAILABLE, "the session catalog cannot report session identities.");
        let identities: Map<string, { mode: string; identity?: string | null; binding?: string | null }>;
        try {
            identities = await lookupSessionIdentities(this._catalog as any, ids);
        } catch {
            return refuse("IDENTITY_LOOKUP_FAILED", "the session identity check failed.");
        }
        for (const sid of ids) {
            const mode = identities.get(sid)?.mode;
            if (!mode) refuse("IDENTITY_TARGET_UNKNOWN", "the target session is unknown.");
            // An identity session's facts follow its bound identity's declared policy (unresolved: off).
            if (mode !== "default" && sessionIdentityFeatures(identities.get(sid)).facts !== "on") {
                refuse("IDENTITY_FACTS_DISABLED", "facts are disabled for the target session.");
            }
        }
    }

    async storeFact(input: StoreFactInput | StoreFactInput[]): Promise<StoredFactResult | { stored: number; facts: StoredFactResult[] }> {
        await this._refuseIdentityFactTarget((Array.isArray(input) ? input : [input]).map((row) => row?.sessionId), "storeFact");
        return Array.isArray(input)
            ? this._requireFactStore().storeFact(input)
            : this._requireFactStore().storeFact(input);
    }

    async deleteFact(input: DeleteFactInput): Promise<DeletedFactResult | DeletedFactsResult> {
        // Never honor a client-supplied `unrestricted`, and refuse scope="all"
        // on this Tier-1 (non-admin) op: an all-scope delete spans every
        // session's private facts and would be a mass-delete escalation for a
        // plain admitted caller. Cross-cutting purges go through the
        // admin-gated forcePurgeFacts instead. Targeted / session / shared
        // deletes are the operator-level facts management the MCP server does.
        const { unrestricted: _drop, ...safe } = input as DeleteFactInput & { unrestricted?: boolean };
        if (safe.scope === "all") {
            const err = new Error("deleteFact scope='all' is not permitted over the Web API; use the admin forcePurgeFacts operation.");
            (err as any).code = "INVALID_REQUEST";
            throw err;
        }
        await this._refuseIdentityFactTarget([safe.sessionId], "deleteFact");
        return this._requireFactStore().deleteFact(safe);
    }

    async searchFacts(query: string, opts?: SearchOpts, roleOpts?: { admin?: boolean }): Promise<SearchResult> {
        const admin = roleOpts?.admin === true;
        const scopedOpts = admin ? opts : { ...(opts ?? {}), scope: "shared" as const };
        const result = await this._requireEnhancedFactStore("searchFacts").searchFacts(query, scopedOpts, this._apiAccessContext(admin));
        return admin ? this._withoutIdentityFacts(result as any) : result;
    }

    async similarFacts(scopeKey: string, opts?: SimilarOpts, roleOpts?: { admin?: boolean }): Promise<SearchResult> {
        const admin = roleOpts?.admin === true;
        const result = await this._requireEnhancedFactStore("similarFacts").similarFacts(scopeKey, opts, this._apiAccessContext(admin));
        return admin ? this._withoutIdentityFacts(result as any) : result;
    }

    // ─── Graph data-plane (Web API surface) ──────────────────────────
    // Graph evidence arrays are ACL-filtered by the store; admitted callers
    // read graph structure with an unrestricted context (graph nodes/edges are
    // not per-session private data the way facts are).

    async searchGraphNodes(q: GraphNodeQuery): Promise<GraphNodeHit[]> {
        return this._requireGraphStore().searchGraphNodes(q, this._apiAccessContext(true));
    }

    async searchGraphEdges(q: GraphEdgeQuery): Promise<GraphEdgeHit[]> {
        return this._requireGraphStore().searchGraphEdges(q, this._apiAccessContext(true));
    }

    async graphNeighbourhood(nodeKey: string, depth: number, opts?: GraphNamespaceQuery): Promise<SubGraph> {
        return this._requireGraphStore().graphNeighbourhood(nodeKey, depth, this._apiAccessContext(true), opts);
    }

    async upsertGraphNode(n: GraphNodeInput): Promise<GraphNodeRef> {
        return this._requireGraphStore().upsertGraphNode(n);
    }

    async upsertGraphEdge(e: GraphEdgeInput): Promise<GraphEdgeRef> {
        return this._requireGraphStore().upsertGraphEdge(e);
    }

    async deleteGraphNode(nodeKey: string, opts?: GraphNamespaceQuery): Promise<boolean> {
        return this._requireGraphStore().deleteGraphNode(nodeKey, opts);
    }

    async deleteGraphEdge(fromKey: string, toKey: string, predicateKey: string, opts?: GraphNamespaceQuery): Promise<boolean> {
        return this._requireGraphStore().deleteGraphEdge(fromKey, toKey, predicateKey, opts);
    }

    async graphStats(opts?: GraphNamespaceQuery): Promise<{ nodeCount: number; edgeCount: number; uncrawledFacts?: number }> {
        const store = this._requireGraphStore();
        if (!store.graphStats) return { nodeCount: 0, edgeCount: 0 };
        return store.graphStats(opts);
    }

    async listGraphNamespaces(q?: GraphNamespaceListQuery): Promise<GraphNamespaceInfo[]> {
        const store = this._requireGraphStore();
        return store.listGraphNamespaces ? store.listGraphNamespaces(q) : [];
    }

    async getGraphNamespace(namespace: string): Promise<GraphNamespaceInfo | null> {
        const store = this._requireGraphStore();
        return store.getGraphNamespace ? store.getGraphNamespace(namespace) : null;
    }

    async upsertGraphNamespace(input: GraphNamespaceInput): Promise<GraphNamespaceInfo> {
        const store = this._requireGraphStore();
        if (!store.upsertGraphNamespace) {
            const err = new Error("Graph namespace registry is not supported by this deployment.");
            (err as any).code = "GRAPH_UNSUPPORTED";
            throw err;
        }
        return store.upsertGraphNamespace(input);
    }

    async deleteGraphNamespace(namespace: string): Promise<{ deleted: boolean; nodesDeleted: number; edgesDeleted: number }> {
        const store = this._requireGraphStore();
        if (!store.deleteGraphNamespace) {
            const err = new Error("Graph namespace registry is not supported by this deployment.");
            (err as any).code = "GRAPH_UNSUPPORTED";
            throw err;
        }
        return store.deleteGraphNamespace(namespace);
    }

    // ─── Enhanced-facts operational controls (admin surface) ──────────

    async startEmbedder(opts?: { intervalSeconds?: number; batch?: number }) {
        return this._requireEnhancedFactStore("startEmbedder").startEmbedder(opts);
    }

    async stopEmbedder(reason?: string) {
        return this._requireEnhancedFactStore("stopEmbedder").stopEmbedder(reason);
    }

    async forcePurgeFacts(input: ForcePurgeFactsInput): Promise<number> {
        return this._requireFactStore().forcePurgeFacts(input);
    }

    /**
     * Soft-deleted facts waiting for graph reconciliation or TTL purge.
     * Used by operator/tuner inspect tools to spot crawler lag before the TTL
     * backstop strands graph evidence.
     */
    async getFactsTombstoneStats(opts?: { ttlSeconds?: number }): Promise<FactsTombstoneStats> {
        this._ensureStarted();
        if (!this._factStore) {
            return { pendingTotal: 0, unreconciled: 0, ttlBlocked: 0, oldestUnreconciledAgeSeconds: null, reconciledUnswept: 0 };
        }
        return this._factStore.getFactsTombstoneStats(opts?.ttlSeconds);
    }

    /**
     * Durable embedder status (enhancedfactstore 07 P5): whether the in-DB
     * batch-embedding loop is running for the configured EnhancedFactStore.
     * Returns `{ supported: false }` for the base PgFactStore (no embedder) or a
     * store that was not provisioned for embedding. Powers the agent-tuner
     * `read_embedder_status` tool and operator dashboards — semantic/hybrid
     * search only returns semantic hits while this is running.
     */
    async getEmbedderStatus(): Promise<{ supported: boolean; running?: boolean; instanceId?: string; status?: string }> {
        this._ensureStarted();
        // Gate ONLY on whether this is an EnhancedFactStore (which guarantees an
        // embedderStatus() method). Do NOT gate on construction-time
        // `capabilities.embedder`: this control-plane store may be built without
        // an embedding endpoint while the durable loop is configured + running
        // for the schema by the workers. embedderStatus() reads the durable
        // df.instances state, so it reports the truth regardless of how THIS
        // store instance was constructed.
        if (!this._factStore || !isEnhancedFactStore(this._factStore)) {
            return { supported: false };
        }
        const st = await this._factStore.embedderStatus();
        return { supported: true, running: st.running, instanceId: st.instanceId, status: st.status };
    }

    async pruneDeletedSummaries(olderThan: Date): Promise<number> {
        this._ensureStarted();
        return this._catalog!.pruneDeletedSummaries(olderThan);
    }

    /**
     * Get the KV-backed response for a command ID.
     */
    async getCommandResponse(sessionId: string, cmdId: string): Promise<SessionCommandResponse | null> {
        this._ensureStarted();
        return this._readJsonValue<SessionCommandResponse>(sessionId, commandResponseKey(cmdId));
    }

    /**
     * Wait for a session's status to change.
     * Blocks until customStatusVersion advances past `afterVersion`,
     * or until `timeoutMs` elapses.
     */
    async waitForStatusChange(
        sessionId: string,
        afterVersion: number,
        pollIntervalMs?: number,
        timeoutMs?: number,
        opts?: { signal?: AbortSignal },
    ): Promise<SessionStatusChange> {
        this._ensureStarted();
        const orchId = `session-${sessionId}`;
        const controller = new AbortController();
        this._activeStatusWaitControllers.add(controller);
        const externalSignal = opts?.signal;
        const onAbort = () => controller.abort(createAbortError("Management status wait aborted", externalSignal?.reason));
        if (externalSignal) {
            if (externalSignal.aborted) onAbort();
            else externalSignal.addEventListener("abort", onAbort, { once: true });
        }

        const waitPromise = (async () => {
            const deadline = Date.now() + (timeoutMs ?? 30_000);
            while (Date.now() < deadline) {
                throwIfAborted(controller.signal, `Management status wait aborted (${orchId})`);
                const sliceMs = Math.min(deadline - Date.now(), STATUS_WAIT_SLICE_MS);
                if (sliceMs <= 0) break;

                const result = await this._duroxideClient.waitForStatusChange(
                    orchId,
                    afterVersion,
                    pollIntervalMs ?? 1_000,
                    sliceMs,
                );
                throwIfAborted(controller.signal, `Management status wait aborted (${orchId})`);

                if ((result.customStatusVersion || 0) <= afterVersion) {
                    continue;
                }

                let customStatus: any = null;
                if (result.customStatus) {
                    try {
                        customStatus = typeof result.customStatus === "string"
                            ? JSON.parse(result.customStatus)
                            : result.customStatus;
                    } catch {}
                }
                return {
                    customStatus,
                    customStatusVersion: result.customStatusVersion || 0,
                    orchestrationStatus: result.status,
                };
            }

            throwIfAborted(controller.signal, `Management status wait aborted (${orchId})`);
            throw new Error(`Timed out waiting for session ${sessionId} status change after version ${afterVersion}`);
        })();

        this._activeStatusWaitPromises.add(waitPromise);
        try {
            return await waitPromise;
        } finally {
            this._activeStatusWaitPromises.delete(waitPromise);
            this._activeStatusWaitControllers.delete(controller);
            if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
        }
    }

    /**
     * Send a prompt message to a session's orchestration.
     *
     * @param options.clientMessageIds Optional list of UI-generated message ids
     *   that contributed to this (potentially merged) prompt. The orchestration
     *   preserves these and records them on the durable user.message event so
     *   the client can ack/cancel by exact id rather than text match.
     * @param options.sender Server-stamped sender identity (security model).
     *   Trusted metadata from the API edge — never client-supplied — recorded
     *   on the durable user.message event and used for multi-writer prompt
     *   attribution. Optional so the payload stays byte-identical for callers
     *   that don't pass it (frozen orchestration replay safety).
     */
    async sendMessage(
        sessionId: string,
        prompt: string,
        options?: { clientMessageIds?: string[]; sender?: MessageSender; attachments?: PromptAttachmentRef[]; identityAccess?: IdentityAccess },
    ): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options?.identityAccess, "sendMessage", { sharedWrite: true });
        await assertGuardedSessionEventAllowed({
            markerReader: this._workflowStoreOrNull(),
            instanceId: `session-${sessionId}`,
            sessionId,
        });
        await this._assertSessionNotDetached(sessionId);
        const session = await this.getSession(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId.slice(0, 8)} was not found.`);
        }
        if ((session as any).serviceKind) {
            throw new Error(
                `Session ${sessionId.slice(0, 8)} is a service session (runtime machinery) — its transcript is a read-only trace and it does not accept messages.`,
            );
        }
        if (session.sessionKind === "workflow") {
            throw workflowNotConversationalError(sessionId);
        }
        // A workflow agent state's subtree takes no human prompts (R13); an agent-stamped message passes.
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "prompt", options?.sender);
        const orchId = `session-${sessionId}`;
        // Boundary 3: check retired version BEFORE terminal-state checks so a
        // session already failed by a retired sentinel still returns the
        // actionable ORCHESTRATION_VERSION_RETIRED error.
        await this._assertOrchestrationVersionSupported(orchId, sessionId, "sendMessage");
        if (session.status === "failed" || session.status === "cancelled") {
            throw new Error(
                `Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`,
            );
        }
        if (
            session.status === "completed"
            && session.parentSessionId
            && !session.isSystem
            && !session.cronActive
            && !session.cronInterval
        ) {
            throw new Error(
                `Session ${sessionId.slice(0, 8)} is a completed terminal orchestration and cannot accept new messages.`,
            );
        }
        await this._assertOrchestrationLive(orchId, sessionId, "sendMessage");
        await this._catalog!.updateSession(sessionId, {
            state: "running",
            lastError: null,
            waitReason: null,
            lastActiveAt: new Date(),
        }).catch(() => {});

        // Optional: only include clientMessageIds in the payload when present so
        // the JSON shape stays byte-for-byte identical for callers that don't
        // pass them. This keeps every existing frozen orchestration version
        // happy on replay.
        const payload: Record<string, unknown> = { prompt };
        if (options?.clientMessageIds && options.clientMessageIds.length > 0) {
            payload.clientMessageIds = options.clientMessageIds;
        }
        const sender = normalizeMessageSender(options?.sender);
        if (sender) payload.sender = sender;
        const attachments = sanitizePromptAttachmentRefs(options?.attachments);
        if (attachments.length > 0) payload.attachments = attachments;
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify(payload),
            sessionId,
        });
    }

    private async _whyStopped(sessionId: string, view: SessionWorkspaceView): Promise<string> {
        if (podHasOldFolders(view)) return OLD_SANDBOX_FOLDERS_MESSAGE;
        const sandboxId = (await this._catalog!.getSessionSandboxBinding(sessionId))?.sandboxId;
        return sandboxId && (await this._catalog!.getToolsSandbox(sandboxId))?.overAt ? TOOLS_SANDBOX_SESSION_OVER_MESSAGE : SANDBOX_STOPPED_MESSAGE;
    }

    /**
     * Defense-in-depth guard for management enqueue paths.
     *
     * The management client only enqueues onto the durable messages queue —
     * it never starts an orchestration. If the orchestration was never
     * started (or has been removed), the enqueue lands on a queue with no
     * live instance and duroxide-pg eventually drops it as an orphan,
     * silently breaking the session. Refuse to enqueue in that case so the
     * caller sees an actionable error and can retry through the start-aware
     * path (`PilotSwarmSession.send` → `_ensureOrchestrationAndSend`).
     */
    private async _readOrchestrationVersion(orchId: string): Promise<string | null> {
        if (!this._duroxideClient || typeof this._duroxideClient.getInstanceInfo !== "function") {
            return null;
        }
        try {
            const info = await this._duroxideClient.getInstanceInfo(orchId);
            return extractSessionOrchestrationVersion(info);
        } catch {
            return null;
        }
    }

    private async _assertOrchestrationVersionSupported(
        orchId: string,
        sessionId: string,
        operation: string,
    ): Promise<void> {
        const version = await this._readOrchestrationVersion(orchId);
        if (isRetiredSessionOrchestrationVersion(version)) {
            throw retiredSessionOrchestrationError(version!, { sessionId, operation });
        }
    }

    private async _assertOrchestrationLive(
        orchId: string,
        sessionId: string,
        operation: string,
    ): Promise<void> {
        // Use getStatus, not getInstanceInfo: getStatus returns
        // `{ status: "NotFound" }` for non-existent instances, while
        // getInstanceInfo throws — and we cannot distinguish a real
        // "not found" from a transient connection error in a thrown
        // message reliably. With getStatus we can fail closed on
        // NotFound and fail open on transient errors.
        let status: string | undefined;
        try {
            const info = await this._duroxideClient.getStatus(orchId);
            status = info?.status;
        } catch {
            // Transient duroxide query failure — fail open so legitimate
            // enqueues are not blocked when the durable layer is briefly
            // unavailable. The dispatcher's orphan-drop is the last-resort
            // backstop.
            return;
        }
        if (!status || status === "NotFound" || status === "Unknown") {
            throw Object.assign(new Error(
                `Cannot ${operation} for session ${sessionId.slice(0, 8)}: orchestration ${orchId} is not started (status=${status ?? "missing"}). ` +
                `Use PilotSwarmSession.send (which starts the orchestration on the first turn) instead of the management enqueue path.`,
            ), { orchestrationNotStarted: true });
        }
        await this._assertOrchestrationVersionSupported(orchId, sessionId, operation);
        // Its row can still say otherwise, for example for a completed root session. Duroxide would drop the message.
        if ((operation === "sendMessage" || operation === "sendAnswer") && isEndedOrchestration(status)) {
            throw new Error(`Session ${sessionId.slice(0, 8)} is a terminal orchestration and cannot accept new messages.`);
        }
    }

    /**
     * Send an answer to a pending question from a session.
     */
    async sendAnswer(sessionId: string, answer: string, options?: { sender?: MessageSender; expectedQuestion?: { question: string; iteration?: number } | null; identityAccess?: IdentityAccess }): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options?.identityAccess, "sendAnswer", { sharedWrite: true });
        await assertGuardedSessionEventAllowed({
            markerReader: this._workflowStoreOrNull(),
            instanceId: `session-${sessionId}`,
            sessionId,
        });
        await this._assertSessionNotDetached(sessionId);
        if ((await this.getSession(sessionId))?.sessionKind === "workflow") {
            throw workflowNotConversationalError(sessionId);
        }
        await assertWorkflowHumanInputAllowed(this._workflowStoreOrNull(), sessionId, "answer", options?.sender);
        const orchId = `session-${sessionId}`;
        await this._assertOrchestrationLive(orchId, sessionId, "sendAnswer");
        const expectedQuestion = options?.expectedQuestion !== undefined
            ? options.expectedQuestion : (await this.getSession(sessionId))?.pendingQuestion ?? null;
        const payload: Record<string, unknown> = { answer, wasFreeform: true, expectedQuestion };
        const sender = normalizeMessageSender(options?.sender);
        if (sender) payload.sender = sender;
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify(payload),
            sessionId,
        });
    }

    /**
     * Cancel one or more queued (durable) pending messages by their
     * UI-generated client message ids.
     *
     * @internal Prefer `PilotSwarmSession.cancelPendingMessage` for in-process
     * callers and the public client transport surface for remote callers; this
     * method is the low-level durable enqueue both layers funnel through.
     */
    async cancelPendingMessage(sessionId: string, clientMessageIds: string[], options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "cancelPendingMessage", { sharedWrite: true });
        const ids = (clientMessageIds || []).filter((id): id is string => typeof id === "string" && Boolean(id));
        if (ids.length === 0) return;
        const orchId = `session-${sessionId}`;
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify({ cancelPending: ids }),
            sessionId,
            beforeSend: () => this._assertOrchestrationLive(orchId, sessionId, "cancelPendingMessage"),
        });
    }

    /**
     * A cancel, done or delete for a session (S7-DX2 follow-up): a workflow's is applied in its store first
     * (applyOperatorCommandToWorkflow: delete deletes the workflow, cancel and done end its active run at once, so no
     * further step starts), and the command is queued for its controller only when that says so; any other session's
     * command is queued as before (sendCommand).
     */
    private async _sendLifecycleCommand(sessionId: string, command: { cmd: "cancel" | "done" | "delete"; id: string; args: { reason: string } }, identityAccess?: IdentityAccess): Promise<void> {
        this._ensureStarted();
        const store = this._workflowStoreOrNull();
        if (store) {
            const facts = this._factStore;
            const applied = await applyOperatorCommandToWorkflow({
                store, deleteSessionFacts: facts ? (id: string) => facts.deleteSessionFactsForSession(id) : null, duroxideClient: this._duroxideClient,
            }, { targetSessionId: sessionId, command: { type: "cmd", ...command } });
            // A workflow with no active run has nothing for the store to apply: the command goes as before.
            if (applied.action === "applied" && applied.receipt?.applied !== "none") return;
        }
        await assertGuardedSessionEventAllowed({
            markerReader: store,
            instanceId: `session-${sessionId}`,
            sessionId,
        });
        // G1 residual (TLA+ limit.cc-g1-end-during-turn): a done or cancel is marked on the session before it is queued,
        // once its orchestration is known to be live (a command that cannot be sent leaves no mark). The callers checked
        // the session first (a system session, a session with an active Workflow are refused before this).
        if (command.cmd !== "delete") {
            await this._assertOrchestrationLive(`session-${sessionId}`, sessionId, "sendCommand");
            await recordSessionEndRequested(this._catalog!, sessionId, command);
        }
        await this.sendCommand(sessionId, command, { identityAccess });
    }

    /**
     * Send a command to a session's orchestration.
     */
    async sendCommand(sessionId: string, command: { cmd: string; id: string; args?: Record<string, unknown> }, options: { identityAccess?: IdentityAccess } = {}): Promise<void> {
        this._ensureStarted();
        await this._assertIdentityContact(sessionId, options.identityAccess, "sendCommand");
        const orchId = `session-${sessionId}`;
        await enqueueGuardedSessionEvent({
            duroxideClient: this._duroxideClient,
            markerReader: this._workflowStoreOrNull(),
            instanceId: orchId,
            queueName: "messages",
            payload: JSON.stringify({ type: "cmd", ...command }),
            sessionId,
            beforeSend: async () => {
                // Detached sessions refuse execution commands while still permitting cancel/delete cleanup.
                if (command?.cmd !== "cancel" && command?.cmd !== "delete" && command?.cmd !== "done") {
                    await this._assertSessionNotDetached(sessionId);
                }
                await this._assertOrchestrationLive(orchId, sessionId, "sendCommand");
            },
        });
    }

    // ─── Provider budgets ────────────────────────────────────
    //
    // The capabilities of docs/proposals/providers-and-budgets-surface.md.
    // Each one resolves the caller to a user id and hands that number, with
    // the role they signed in as, to a `cms_provider_*` procedure. Nothing
    // below asks whether the caller is allowed to do the thing: the procedure
    // raises PROVIDER_FORBIDDEN / PROVIDER_NOT_FOUND when they are not, and
    // that refusal is the same on every surface because it is made in one
    // place. See provider-store.ts.

    private _requireProviders(): ProviderStore {
        this._ensureStarted();
        const providers = this._catalog!.providers;
        if (!providers) throw new Error("Provider budgets are not available on this deployment.");
        return providers;
    }

    /**
     * The caller as the procedures want them: a numeric user id and a role.
     * The id lookup never creates a row, so an unknown caller stays `null`
     * rather than being minted by a read.
     */
    private async _providerActor(viewer: ProviderViewer): Promise<{
        store: ProviderStore;
        actor: number | null;
        isAdmin: boolean;
    }> {
        const store = this._requireProviders();
        return {
            store,
            actor: await store.lookupUserId(viewer?.principal ?? null),
            isAdmin: viewer?.isAdmin === true,
        };
    }

    private async _auditProviderMutation(
        viewer: ProviderViewer,
        action: string,
        target: string | null,
        details?: Record<string, unknown>,
    ): Promise<void> {
        await this._catalog!.recordAuthzAudit({
            actor: viewer.principal ? {
                provider: viewer.principal.provider,
                subject: viewer.principal.subject,
                display: viewer.principal.email ?? viewer.principal.displayName ?? null,
            } : null,
            action,
            target,
            decision: "provider_change",
            reason: null,
            details: details ?? null,
        }).catch(() => {});
    }

    private _providerTypeModels(typeId: string): ModelDescriptor[] {
        return this._modelProviders?.getModelsByProvider()
            .find((group) => group.providerId === typeId)?.models ?? [];
    }

    private _normalizeProviderTuple(
        row: ProviderRow,
        tuple: DefaultTuple,
    ): DefaultTuple {
        const provider = String(tuple.provider || "").trim();
        const requested = String(tuple.model || "").trim();
        if (!provider || !requested) {
            throw new ProviderError("PROVIDER_INVALID", "A default needs both a provider and model.");
        }
        const prefix = `${provider}:`;
        const modelName = requested.startsWith(prefix)
            ? requested.slice(prefix.length)
            : (requested.includes(":") ? "" : requested);
        if (!modelName) {
            throw new ProviderError(
                "PROVIDER_INVALID",
                `The model must belong to "${provider}": write it as "${provider}:<model>".`,
            );
        }
        const descriptor = this._providerTypeModels(row.typeId)
            .find((model) => model.modelName === modelName);
        if (this._modelProviders && !descriptor) {
            throw new ProviderError(
                "PROVIDER_INVALID",
                `Provider type "${row.typeId}" does not offer model "${modelName}".`,
            );
        }
        const reasoning = tuple.reasoning ?? descriptor?.defaultReasoningEffort ?? null;
        if (reasoning && descriptor?.supportedReasoningEfforts?.length
            && !descriptor.supportedReasoningEfforts.includes(reasoning as ReasoningEffort)) {
            throw new ProviderError("PROVIDER_INVALID", `Model ${provider}:${modelName} does not support reasoning effort '${reasoning}'.`);
        }
        const context = tuple.context ?? descriptor?.defaultContextTier ?? null;
        if (context && descriptor?.supportedContextTiers?.length
            && !descriptor.supportedContextTiers.includes(context as ContextTier)) {
            throw new ProviderError("PROVIDER_INVALID", `Model ${provider}:${modelName} does not support context tier '${context}'.`);
        }
        return { provider, model: `${provider}:${modelName}`, reasoning, context };
    }

    private async _validatedDefaultTuple(
        store: ProviderStore,
        actor: number | null,
        isAdmin: boolean,
        tuple: DefaultTuple,
        scope: "user" | "cluster" | "system" | "cluster_decision",
    ): Promise<DefaultTuple> {
        if (!tuple.provider) return normalizeDefaultTuple(null);
        const rows = await store.listProviders(actor, isAdmin);
        const row = rows.find((candidate) => candidate.name === tuple.provider);
        if (!row) throw new ProviderError("PROVIDER_NOT_FOUND", `There is no provider named "${tuple.provider}".`);
        if (scope === "user" && !row.usableByMe) {
            throw new ProviderError("PROVIDER_NOT_FOUND", `There is no provider named "${tuple.provider}".`);
        }
        if ((scope === "cluster" || scope === "cluster_decision") && row.class !== "shared") {
            throw new ProviderError("PROVIDER_INVALID", scope === "cluster_decision"
                ? "The Cluster Decision Default must be a shared provider."
                : "The cluster default must be a shared provider.");
        }
        if (scope === "system" && !row.systemEligible) {
            throw new ProviderError("PROVIDER_INVALID", `Provider "${row.name}" is not enabled for system sessions.`);
        }
        let normalized: DefaultTuple;
        if (scope === "cluster_decision") {
            const prefix = `${row.name}:`;
            const modelName = tuple.model?.startsWith(prefix) ? tuple.model.slice(prefix.length) : "";
            if (!modelName || !this._modelProviders?.getDecisionDescriptor(`${row.typeId}:${modelName}`)) {
                throw new ProviderError("PROVIDER_INVALID", `The model must name an exact Decision model offered by "${row.name}": "${row.name}:<model>".`);
            }
            if (tuple.reasoning || tuple.context) {
                throw new ProviderError("PROVIDER_INVALID", "Decision models do not offer chat reasoning efforts or context tiers.");
            }
            normalized = { provider: row.name, model: `${row.name}:${modelName}`, reasoning: null, context: null };
        } else {
            normalized = this._normalizeProviderTuple(row, tuple);
        }
        const credential = scope === "system"
            ? await store.getSystemCredential(row.name)
            : await store.getCredential(row.name, actor);
        const modelName = normalized.model!.slice(normalized.model!.indexOf(":") + 1);
        if (!credential || !this._modelProviders
            || !(scope === "cluster_decision"
                ? resolveQualifiedDecisionProviderCredential(this._modelProviders, credential, modelName)
                : resolveProviderCredential(this._modelProviders, credential, modelName))) {
            throw new ProviderError("PROVIDER_INVALID", `Provider "${row.name}" does not have a usable credential and endpoint.`);
        }
        return normalized;
    }

    private _firstAvailableTuple(
        credentials: ProviderCredential[],
        eligible: (credential: ProviderCredential) => boolean,
    ): DefaultTuple | null {
        if (!this._modelProviders) return null;
        for (const credential of credentials) {
            if (!eligible(credential)) continue;
            const first = this._providerTypeModels(credential.typeId)[0];
            if (!first) continue;
            if (!resolveProviderCredential(this._modelProviders, credential, first.modelName)) continue;
            return {
                provider: credential.name,
                model: `${credential.name}:${first.modelName}`,
                reasoning: first.defaultReasoningEffort ?? null,
                context: first.defaultContextTier ?? null,
            };
        }
        return null;
    }

    private _resolvedDefault(
        tuple: DefaultTuple | null,
        source: ResolvedModelDefault["source"],
    ): ResolvedModelDefault | null {
        if (!tuple?.provider || !tuple.model) return null;
        return {
            provider: tuple.provider,
            model: tuple.model,
            reasoningEffort: tuple.reasoning as ReasoningEffort | null,
            contextTier: tuple.context as ContextTier | null,
            source,
        };
    }

    /** Every shared provider plus the caller's own. Admins also see other people's, unusable. */
    async listProviders(viewer: ProviderViewer): Promise<{ providers: ProviderRow[] }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return { providers: await store.listProviders(actor, isAdmin) };
    }

    /** Limits, what has been spent against them, reset times, and the caller's own ceiling. */
    async getProviderStatus(
        viewer: ProviderViewer,
        names?: string[] | null,
    ): Promise<{ providers: ProviderStatusRow[] }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return { providers: await store.providerStatus(actor, isAdmin, names ?? null) };
    }

    /**
     * Everything the provider table draws, in one read.
     *
     * Rows come back in render order — shared providers first, then the
     * caller's own, each immediately followed by its model-scoped limits — so
     * a table draws the array as it arrives and never asks a second time per
     * provider.
     *
     * Every period reports a used figure whether or not a limit caps it. That
     * is the fact `getProviderStatus` cannot carry: it lists limits, and a
     * period with no limit has no limit to list.
     */
    async getProviderUsageGrid(viewer: ProviderViewer): Promise<{ rows: UsageGridRow[] }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return { rows: await store.usageGrid(actor, isAdmin) };
    }

    /** Create a shared provider: anyone in the cluster may spend from it. */
    /**
     * Wake every session waiting on this provider.
     *
     * The durable timer a paused session sleeps on is only the BACKSTOP. What
     * should actually release it is the change itself — a limit raised or
     * removed, an allowance widened, a hold released, a missing name created
     * again — and without this that promise was never kept: a session paused
     * on a monthly limit would sleep out the backstop no matter what an
     * administrator did.
     *
     * The wake is a nudge, not a decision. Each woken session re-enters the
     * gate on its next turn and pauses again if the reason still holds, so a
     * raise that is still not enough wakes nobody in the end — and waking
     * after a change that releases no one costs one cheap re-check, because
     * the gate runs before the model.
     *
     * Best-effort throughout. A failed wake leaves the backstop, which is
     * exactly what it is for.
     */
    private async _wakeProvidersPaused(providerName: string): Promise<void> {
        await wakeProviderPausedSessions(this._catalog, this._duroxideClient, providerName);
    }

    /**
     * Refuse a provider type this deployment does not describe.
     *
     * The database cannot check it: the types live in the model-providers
     * FILE, which SQL has never read. Without this, a typo created a
     * provider that listed as an ordinary usable row and could never run a
     * turn — buildRuntimeRegistry drops an instance whose type it does not
     * know, silently, so the failure surfaced only as a session that waited
     * for ever on a name that was right there in the table.
     */
    private _assertKnownProviderType(typeId: string): void {
        const wanted = String(typeId ?? "").trim();
        const known = this.getModelsByProvider().map((g) => g.providerId);
        // No catalog at all is not evidence of a bad type — a deployment that
        // has not loaded one yet would refuse everything.
        if (known.length === 0) return;
        if (known.includes(wanted)) return;
        throw new ProviderError(
            "PROVIDER_INVALID",
            `No provider type named "${wanted}" on this deployment. `
            + `It has ${known.slice(0, 6).join(", ")}${known.length > 6 ? ", …" : ""}.`,
        );
    }

    /**
     * Does this type authenticate as the worker rather than with a key?
     *
     * The store knows a type only by its name, so the decision is made here,
     * where the type catalog is. An unknown type answers false and is refused
     * a moment later by `_assertKnownProviderType` — this is not the place
     * that reports it.
     */
    private _typeUsesWorkloadIdentity(typeId: string): boolean {
        const wanted = String(typeId ?? "").trim();
        const group = this.getModelsByProvider().find((candidate) => candidate.providerId === wanted);
        return providerTypeUsesWorkloadIdentity(group?.type);
    }

    /**
     * Refuse a key update on a provider that has no key.
     *
     * Accepting it would store a real secret in a row nothing ever reads a
     * secret from, and tell the person their rotation worked.
     */
    private async _assertCredentialIsUpdatable(store: ProviderStore, name: string, actor: number | null, isAdmin: boolean): Promise<void> {
        const rows = await store.listProviders(actor, isAdmin);
        const row = rows.find((candidate) => candidate.name === name);
        if (row && this._typeUsesWorkloadIdentity(row.typeId)) {
            throw new ProviderError(
                "PROVIDER_INVALID",
                `Provider "${name}" authenticates with the worker's workload identity and has no key to update. `
                + "Change the worker's identity configuration instead.",
            );
        }
    }

    async createProvider(
        viewer: ProviderViewer,
        input: ProviderCreateInput,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        this._assertKnownProviderType(input.type);
        const created = await store.createProvider({
            name: input.name,
            typeId: input.type,
            class: "shared",
            secretRef: input.credentials ?? null,
            baseUrl: input.baseUrl ?? null,
            workloadIdentity: this._typeUsesWorkloadIdentity(input.type),
        }, actor, isAdmin);
        await this._auditProviderMutation(viewer, "createProvider", created.name, { class: "shared", type: created.typeId });
        // A name that did not resolve a moment ago now does.
        await this._wakeProvidersPaused(input.name);
        return created;
    }

    /** Create a provider of the caller's own, on their own credentials. Nobody else sees it. */
    async createMyProvider(
        viewer: ProviderViewer,
        input: ProviderCreateInput,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (actor === null) {
            throw new ProviderError("PROVIDER_FORBIDDEN", "Sign in to add a personal provider.");
        }
        this._assertKnownProviderType(input.type);
        // A personal provider exists to run on ITS OWNER'S credentials. This
        // type has none: it runs on the worker's, which is the organization's.
        // A personal one would spend the cluster's own account under a name no
        // administrator can cap, hold or delete, because a personal provider
        // answers only to its owner — and anyone signed in may create one.
        if (this._typeUsesWorkloadIdentity(input.type)) {
            throw new ProviderError(
                "PROVIDER_FORBIDDEN",
                `Provider type "${input.type}" authenticates with the worker's own identity, `
                + "so it cannot be a personal provider. An administrator can add it as a shared one.",
            );
        }
        const created = await store.createProvider({
            name: input.name,
            typeId: input.type,
            class: "personal",
            ownerUserId: actor,
            secretRef: input.credentials ?? null,
            baseUrl: input.baseUrl ?? null,
        }, actor, isAdmin);
        await this._wakeProvidersPaused(input.name);
        await this._auditProviderMutation(viewer, "createMyProvider", created.name, { class: "personal", type: created.typeId });
        return created;
    }

    /** Replace the credential on one of the caller's own personal providers. */
    async updateMyProviderCredential(
        viewer: ProviderViewer,
        input: ProviderCredentialUpdateInput,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        await this._assertCredentialIsUpdatable(store, input.name, actor, isAdmin);
        const updated = await store.updatePersonalCredential(input.name, input.credentials, actor);
        await this._auditProviderMutation(viewer, "updateMyProviderCredential", updated.name, {
            class: "personal",
            type: updated.typeId,
        });
        return updated;
    }

    /**
     * Replace the credential on a SHARED provider. Admin-only.
     *
     * Exists so an expired cluster key can be rotated in place. Deleting and
     * re-creating the name would drop the cluster-default flag, the allowance,
     * any hold, the system-use routing and the usage history — everything the
     * name carries.
     */
    async updateSharedProviderCredential(
        viewer: ProviderViewer,
        input: ProviderCredentialUpdateInput,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        await this._assertCredentialIsUpdatable(store, input.name, actor, isAdmin);
        const updated = await store.updateSharedCredential(input.name, input.credentials, actor, isAdmin);
        await this._auditProviderMutation(viewer, "updateSharedProviderCredential", updated.name, {
            class: "shared",
            type: updated.typeId,
        });
        return updated;
    }

    /**
     * Remove a shared provider. Every session that names it moves to its
     * first usable default in the same transaction (`movedSessions`): a
     * default whose model this client's type catalog does not list is
     * skipped. A session with no usable default keeps the name and waits
     * (`waitingSessions`).
     */
    async deleteProvider(viewer: ProviderViewer, input: string | { name: string }): Promise<ProviderDeleteResult> {
        const name = typeof input === "string" ? input : input.name;
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return this._finishProviderDelete(viewer, "deleteProvider", name,
            await store.deleteProviderMovingSessions(name, actor, isAdmin, runnableModelsByType(this._modelProviders)));
    }

    /**
     * Remove one of the caller's own providers. The same call as
     * `deleteProvider`: `cms_provider_delete_moving_sessions` refuses a name the caller may
     * not touch, so the two differ only in which door offers them.
     */
    async deleteMyProvider(viewer: ProviderViewer, name: string): Promise<ProviderDeleteResult> {
        // The /me namespace holds ONLY the caller's own personal providers.
        // Delegating straight to deleteProvider let an admin delete a SHARED
        // provider through this route, and answered "forbidden" for shared
        // names — an existence oracle. Anything that is not the caller's own
        // personal provider is a name this namespace has never heard of.
        const { store, actor } = await this._providerActor(viewer);
        const rows = await store.listProviders(actor, false);
        const mine = rows.find((row) => row.name === name && row.class === "personal" && row.ownerUserId === actor);
        if (!mine) {
            throw new ProviderError("PROVIDER_NOT_FOUND", `there is no provider named "${name}"`);
        }
        return this._finishProviderDelete(viewer, "deleteMyProvider", name,
            await store.deleteProviderMovingSessions(name, actor, false, runnableModelsByType(this._modelProviders)));
    }

    /**
     * Audit a committed delete, then wake the sessions that were paused on
     * the deleted provider's limit or hold: they moved, and their next
     * admission runs against the model they moved to.
     */
    private async _finishProviderDelete(
        viewer: ProviderViewer,
        action: "deleteProvider" | "deleteMyProvider",
        name: string,
        counts: { moved: number; waiting: number },
    ): Promise<ProviderDeleteResult> {
        const result = { name, movedSessions: counts.moved, waitingSessions: counts.waiting };
        await this._auditProviderMutation(viewer, action, name, {
            movedSessions: result.movedSessions,
            waitingSessions: result.waitingSessions,
        });
        await this._wakeProvidersPaused(name);
        return result;
    }

    async clearProviderRoutingDependencies(viewer: ProviderViewer, name: string) {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const result = await store.clearRoutingDependencies(name, actor, isAdmin);
        await this._auditProviderMutation(viewer, "clearProviderRoutingDependencies", name, result);
        return { name, ...result };
    }

    /**
     * Save one limit. The same (period, scope) replaces what was there.
     * `seededTokens` is what this period had already spent when the limit
     * landed — a limit counts from the current window, it never resets it.
     */
    async setProviderLimit(
        viewer: ProviderViewer,
        input: ProviderLimitInput,
    ): Promise<{ ruleId: string; seededTokens: number }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        // Validate here, not in Postgres: an unparsable or fractional value
        // used to reach the proc and come back as a raw 22P02 dressed up as
        // an internal server error.
        const tokens = Number(input.tokens);
        if (!Number.isSafeInteger(tokens) || tokens < 0) {
            throw new ProviderError("PROVIDER_INVALID", "A limit is a whole number of tokens, zero or more.");
        }
        const saved = await store.setLimit({
            name: input.provider,
            period: input.period,
            modelQualified: input.model ?? null,
            limitTokens: tokens,
        }, actor, isAdmin);
        await this._wakeProvidersPaused(input.provider);
        return saved;
    }

    /** Drop one limit. `removed` is false when that (period, scope) had none. */
    async removeProviderLimit(viewer: ProviderViewer, input: ProviderLimitRef): Promise<{ removed: boolean }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const removed = await store.removeLimit(input.provider, input.period, input.model ?? null, actor, isAdmin);
        await this._wakeProvidersPaused(input.provider);
        return { removed };
    }

    /** The share of each of a shared provider's limits that one person may use. 100 is full. */
    async setProviderAllowance(
        viewer: ProviderViewer,
        input: { provider: string; pct: number },
    ): Promise<{ name: string; allowancePct: number }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const allowancePct = await store.setAllowance(input.provider, Number(input.pct), actor, isAdmin);
        await this._wakeProvidersPaused(input.provider);
        return { name: input.provider, allowancePct };
    }

    /**
     * Pause new turns against a provider, independently of any limit. With
     * neither an end time nor a release the hold has no end, and only
     * another call lifts it.
     */
    async setProviderHold(
        viewer: ProviderViewer,
        input: ProviderHoldInput,
    ): Promise<{ name: string; holdUntilUtc: string | null; holdIndefinite: boolean }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const release = input.release === true;
        const untilUtc = release ? null : (input.untilUtc ?? null);
        if (untilUtc !== null) {
            const parsed = Date.parse(untilUtc);
            if (Number.isNaN(parsed)) {
                throw new ProviderError("PROVIDER_INVALID", `"${untilUtc}" is not a timestamp.`);
            }
            // A hold that has already ended holds nothing; accepting one and
            // echoing it back as set is the write-path lie the 2026-08-21
            // audit flagged. The Edit sheet validates too, but the API must
            // not trust the sheet.
            if (parsed <= Date.now()) {
                throw new ProviderError("PROVIDER_INVALID", "A hold must end in the future.");
            }
        }
        const indefinite = !release && !untilUtc;
        await store.setHold(input.provider, { untilUtc, indefinite }, actor, isAdmin);
        await this._wakeProvidersPaused(input.provider);
        return { name: input.provider, holdUntilUtc: untilUtc, holdIndefinite: indefinite };
    }

    /** Compatibility read: configured ordinary defaults plus system routing. */
    async getDefaults(viewer: ProviderViewer): Promise<ProviderDefaults> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return store.getDefaults(actor);
    }

    /** @deprecated Use setModelDefault({ scope: "cluster", ... }). */
    async setClusterDefault(viewer: ProviderViewer, tuple: DefaultTuple): Promise<DefaultTuple> {
        return this.setModelDefault(viewer, {
            scope: "cluster",
            provider: tuple.provider,
            model: tuple.model,
            reasoningEffort: tuple.reasoning as ReasoningEffort | null,
            contextTier: tuple.context as ContextTier | null,
        });
    }

    /** @deprecated Use setModelDefault({ scope: "user", ... }). */
    async setMyDefault(viewer: ProviderViewer, tuple: DefaultTuple | null): Promise<DefaultTuple> {
        return this.setModelDefault(viewer, {
            scope: "user",
            provider: tuple?.provider ?? null,
            model: tuple?.model ?? null,
            reasoningEffort: tuple?.reasoning as ReasoningEffort | null,
            contextTier: tuple?.context as ContextTier | null,
        });
    }

    async setModelDefault(viewer: ProviderViewer, input: ModelDefaultInput): Promise<DefaultTuple> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (input.scope !== "user" && input.scope !== "cluster" && input.scope !== "cluster_decision") {
            throw new ProviderError("PROVIDER_INVALID", "scope must be user, cluster or cluster_decision.");
        }
        if (input.scope !== "user" && !isAdmin) {
            throw new ProviderError("PROVIDER_FORBIDDEN", input.scope === "cluster_decision"
                ? "Only an administrator can set the Cluster Decision Default."
                : "Only an administrator can set the cluster default.");
        }
        if (input.scope === "cluster_decision"
            && Boolean(String(input.provider ?? "").trim()) !== Boolean(String(input.model ?? "").trim())) {
            throw new ProviderError("PROVIDER_INVALID", "The Cluster Decision Default needs both a provider and model, or neither to clear it.");
        }
        const requested = normalizeDefaultTuple({
            provider: input.provider,
            model: input.model,
            reasoning: input.reasoningEffort ?? null,
            context: input.contextTier ?? null,
        });
        const next = await this._validatedDefaultTuple(store, actor, isAdmin, requested, input.scope);
        if (input.scope === "cluster_decision") await store.setClusterDecisionDefault(next, isAdmin);
        else if (input.scope === "cluster") await store.setClusterDefault(next, isAdmin);
        else await store.setUserDefault(actor, next);
        await this._auditProviderMutation(viewer, "setModelDefault", next.provider, {
            scope: input.scope, model: next.model, cleared: next.provider === null,
        });
        return next;
    }

    async setProviderSystemUse(
        viewer: ProviderViewer,
        input: { provider: string; enabled: boolean },
    ): Promise<{ provider: string; systemUseEnabled: boolean }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const provider = String(input.provider || "").trim();
        if (!provider) throw new ProviderError("PROVIDER_INVALID", "A provider name is required.");
        if (input.enabled === true) {
            const rows = await store.listProviders(actor, isAdmin);
            const row = rows.find((candidate) => candidate.name === provider);
            if (!row || row.class !== "personal" || !row.usableByMe) {
                throw new ProviderError("PROVIDER_NOT_FOUND", `There is no provider named "${provider}".`);
            }
            const first = row ? this._providerTypeModels(row.typeId)[0] : null;
            const credential = await store.getCredential(provider, actor);
            if (!row || !first || !credential || !this._modelProviders
                || !resolveProviderCredential(this._modelProviders, credential, first.modelName)) {
                throw new ProviderError("PROVIDER_INVALID", `Provider "${provider}" does not have a usable credential and endpoint.`);
            }
        }
        const systemUseEnabled = await store.setSystemUse(provider, input.enabled === true, actor, isAdmin);
        await this._auditProviderMutation(viewer, "setProviderSystemUse", provider, { enabled: systemUseEnabled });
        return { provider, systemUseEnabled };
    }

    async getLegacyProviderMigrationStatus(viewer: ProviderViewer) {
        const { store, isAdmin } = await this._providerActor(viewer);
        if (!isAdmin) throw new ProviderError("PROVIDER_FORBIDDEN", "Only an administrator can read legacy provider migration status.");
        return store.getLegacyKeyMigrationStatus();
    }

    async adoptLegacySystemGitHubCopilotKey(
        viewer: ProviderViewer,
        input: { name: string },
    ) {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (!isAdmin) throw new ProviderError("PROVIDER_FORBIDDEN", "Only an administrator can adopt the legacy System key.");
        const adopted = await store.adoptLegacySystemGitHubKey(
            String(input.name || "").trim(), actor, isAdmin);
        await this._auditProviderMutation(viewer, "adoptLegacySystemGitHubCopilotKey", adopted.name, {
            class: "personal", systemUseEnabled: true,
        });
        return { provider: adopted, status: await store.getLegacyKeyMigrationStatus() };
    }

    async getModelDefaults(viewer: ProviderViewer): Promise<{
        userSession: { configured: DefaultTuple; effective: ResolvedModelDefault | null; error: string | null };
        clusterSession: { configured: DefaultTuple; effective: ResolvedModelDefault | null; error: string | null };
        clusterDecision: { configured: DefaultTuple; effective: ResolvedModelDefault | null; error: string | null };
        system: { configured: DefaultTuple; effective: ResolvedModelDefault | null; error: string | null; updatedBy: number | null; updatedAt: string | null };
        systemOverrides: SystemAgentModelOverride[];
    }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const [configured, credentials, systemOverrides] = await Promise.all([
            store.getDefaults(actor),
            store.allCredentials(),
            store.listSystemAgentModels(),
        ]);
        const clusterFallback = this._firstAvailableTuple(credentials, (credential) => credential.class === "shared");
        const userFallback = this._firstAvailableTuple(
            credentials,
            (credential) => credential.class === "shared" || (actor !== null && credential.ownerUserId === actor),
        );
        const systemFallback = this._firstAvailableTuple(
            credentials,
            (credential) => credential.class === "shared" || credential.systemUseEnabled === true,
        );
        const resolveConfigured = (
            candidates: Array<{ tuple: DefaultTuple; source: "user_default" | "cluster_default" | "system_default" }>,
            eligible: (credential: ProviderCredential) => boolean,
            fallback: DefaultTuple | null,
        ): { tuple: DefaultTuple | null; source: ResolvedModelDefault["source"]; error: string | null } => {
            try {
                if (candidates.some((candidate) => candidate.tuple.provider || candidate.tuple.model)) {
                    const resolved = resolveRuntimeModelSelection(this._modelProviders!, credentials, {
                        defaults: candidates,
                        eligible,
                    });
                    return { tuple: resolved, source: resolved.source as ResolvedModelDefault["source"], error: null };
                }
                return { tuple: fallback, source: "first_available", error: null };
            } catch (error: any) {
                return { tuple: null, source: "first_available", error: error?.message || String(error) };
            }
        };
        const clusterResolution = this._modelProviders
            ? resolveConfigured(
                [{ tuple: configured.cluster, source: "cluster_default" }],
                (credential) => credential.class === "shared",
                clusterFallback)
            : { tuple: null, source: "first_available" as const, error: "Provider type catalog is unavailable." };
        const userCandidates = configured.mine.provider || configured.mine.model
            ? [{ tuple: configured.mine, source: "user_default" as const }]
            : configured.cluster.provider || configured.cluster.model
                ? [{ tuple: configured.cluster, source: "cluster_default" as const }]
                : [];
        const userResolution = this._modelProviders
            ? resolveConfigured(
                userCandidates,
                (credential) => credential.class === "shared" || (actor !== null && credential.ownerUserId === actor),
                userFallback)
            : { tuple: null, source: "first_available" as const, error: "Provider type catalog is unavailable." };
        const systemResolution = this._modelProviders
            ? resolveConfigured(
                [{ tuple: configured.system, source: "system_default" }],
                (credential) => credential.class === "shared" || credential.systemUseEnabled === true,
                systemFallback)
            : { tuple: null, source: "first_available" as const, error: "Provider type catalog is unavailable." };
        let configuredDecision = normalizeDefaultTuple(null);
        let decision: ClusterDecisionCapability = { available: false, defaultModel: null, models: [], reason: "cluster_decision_default_ineligible" };
        let decisionError: string | null = null;
        try {
            configuredDecision = normalizeDefaultTuple(configured.clusterDecision);
            decision = resolveClusterDecisionCapability(this._modelProviders, credentials, configuredDecision);
            if (decision.reason === "cluster_decision_default_ineligible") {
                decisionError = "The configured Cluster Decision Default is not an eligible shared Decision model.";
            }
        } catch {
            decisionError = "The Decision model catalog or Cluster Decision Default could not be read.";
        }
        return {
            userSession: {
                configured: configured.mine,
                effective: this._resolvedDefault(userResolution.tuple, userResolution.source),
                error: userResolution.error,
            },
            clusterSession: {
                configured: configured.cluster,
                effective: this._resolvedDefault(clusterResolution.tuple, clusterResolution.source),
                error: clusterResolution.error,
            },
            clusterDecision: {
                configured: configuredDecision,
                effective: decision.available ? this._resolvedDefault(configuredDecision, "cluster_decision_default") : null,
                error: decisionError,
            },
            system: {
                configured: isAdmin ? configured.system : normalizeDefaultTuple(null),
                effective: isAdmin
                    ? this._resolvedDefault(systemResolution.tuple, systemResolution.source)
                    : null,
                error: isAdmin ? systemResolution.error : null,
                updatedBy: isAdmin ? configured.systemUpdatedBy : null,
                updatedAt: isAdmin ? configured.systemUpdatedAt : null,
            },
            systemOverrides: isAdmin ? systemOverrides : [],
        };
    }

    async setSystemModelDefault(
        viewer: ProviderViewer,
        input: SystemModelDefaultInput,
    ): Promise<{
        configured: DefaultTuple;
        effective: ResolvedModelDefault | null;
        restart: null | {
            requested: true;
            disposition: "complete" | "terminate" | "hard_delete";
            affected: number;
            restarted: number;
            failures: Array<{ agentId: string; error: string }>;
        };
    }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (!isAdmin) throw new ProviderError("PROVIDER_FORBIDDEN", "Only an administrator can set the system default.");
        const requested = normalizeDefaultTuple({
            provider: input.provider,
            model: input.model,
            reasoning: input.reasoningEffort ?? null,
            context: input.contextTier ?? null,
        });
        const configured = await this._validatedDefaultTuple(store, actor, isAdmin, requested, "system");
        const disposition = input.restartExisting
            ? normalizeSystemRestartDisposition(input.restartExisting.disposition)
            : null;
        await store.setSystemDefault(actor, isAdmin, configured);
        await this._auditProviderMutation(viewer, "setSystemModelDefault", configured.provider, {
            model: configured.model,
            cleared: configured.provider === null,
            restartDisposition: disposition,
        });
        const defaults = await this.getModelDefaults(viewer);
        if (!input.restartExisting) {
            return { configured, effective: defaults.system.effective, restart: null };
        }
        if (!defaults.system.effective) {
            throw new ProviderError("PROVIDER_INVALID", "No system-eligible provider is available for restart.");
        }
        const operationId = [
            "system-default",
            disposition,
            defaults.system.effective.model,
            defaults.system.effective.reasoningEffort ?? "",
            defaults.system.effective.contextTier ?? "",
        ].join(":");
        const overridden = new Set(defaults.systemOverrides.map((override) => override.agentId));
        const candidatePlans = this._getSystemAgentPlans().filter((plan) => !overridden.has(plan.agent.id));
        const plans: SystemAgentSessionPlan[] = [];
        for (const plan of candidatePlans) {
            const row = await this._catalog!.getSession(plan.sessionId).catch(() => null);
            const rollout = await store.getSystemRestart(plan.agent.id);
            const retryingSameOperation = rollout?.operationId === operationId
                && rollout.status !== "complete";
            const live = Boolean(row && !row.deletedAt
                && !["completed", "failed", "error", "cancelled"].includes(row.state));
            if (!retryingSameOperation && !live) continue;
            if (!retryingSameOperation && row!.orchestrationId && row!.state !== "pending"
                && row!.model === defaults.system.effective.model
                && (row!.reasoningEffort ?? null) === (defaults.system.effective.reasoningEffort ?? null)
                && (row!.contextTier ?? null) === (defaults.system.effective.contextTier ?? null)) continue;
            plans.push(plan);
        }
        const failures: Array<{ agentId: string; error: string }> = [];
        let restarted = 0;
        for (const plan of plans) {
            try {
                const outcome = await this.restartSystemSession(plan.agent.id, {
                    disposition: disposition!,
                    model: defaults.system.effective.model,
                    reasoningEffort: defaults.system.effective.reasoningEffort,
                    contextTier: defaults.system.effective.contextTier,
                    modelResolutionSource: defaults.system.effective.source,
                    operationId,
                    reason: "Applying the configured system model default",
                });
                if (!outcome.skippedReason) restarted += 1;
            } catch (error: any) {
                failures.push({ agentId: plan.agent.id, error: error?.message || String(error) });
            }
        }
        return {
            configured,
            effective: defaults.system.effective,
            restart: { requested: true, disposition: disposition!, affected: plans.length, restarted, failures },
        };
    }

    async setSystemSessionModel(
        viewer: ProviderViewer,
        input: { agentId: string; provider: string; model: string; reasoningEffort?: ReasoningEffort | null; contextTier?: ContextTier | null },
    ): Promise<SystemAgentModelOverride> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (!isAdmin) throw new ProviderError("PROVIDER_FORBIDDEN", "Only an administrator can set a system-agent model.");
        const plan = this._resolveSystemAgentPlan(input.agentId);
        const next = await this._validatedDefaultTuple(store, actor, isAdmin, normalizeDefaultTuple({
            provider: input.provider,
            model: input.model,
            reasoning: input.reasoningEffort ?? null,
            context: input.contextTier ?? null,
        }), "system");
        await store.setSystemAgentModel(plan.agent.id, actor, isAdmin, next);
        await this._auditProviderMutation(viewer, "setSystemSessionModel", plan.agent.id, {
            provider: next.provider, model: next.model,
        });
        const row = await this._catalog!.getSession(plan.sessionId).catch(() => null);
        if (row && !row.deletedAt && row.orchestrationId) {
            await this.sendCommand(plan.sessionId, {
                cmd: "set_model",
                id: buildLifecycleCommandId("set-system-model"),
                args: {
                    model: next.model,
                    reasoningEffort: next.reasoning,
                    contextTier: next.context,
                    source: "system_default",
                },
            });
        }
        return (await store.listSystemAgentModels()).find((override) => override.agentId === plan.agent.id)!;
    }

    async clearSystemSessionModel(viewer: ProviderViewer, agentId: string): Promise<{ agentId: string; cleared: boolean }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        if (!isAdmin) throw new ProviderError("PROVIDER_FORBIDDEN", "Only an administrator can clear a system-agent model.");
        const plan = this._resolveSystemAgentPlan(agentId);
        const cleared = await store.clearSystemAgentModel(plan.agent.id, actor, isAdmin);
        if (cleared) await this._auditProviderMutation(viewer, "clearSystemSessionModel", plan.agent.id, { cleared: true });
        if (cleared) {
            const defaults = await this.getModelDefaults(viewer);
            const row = await this._catalog!.getSession(plan.sessionId).catch(() => null);
            if (row && !row.deletedAt && row.orchestrationId && defaults.system.effective) {
                await this.sendCommand(plan.sessionId, {
                    cmd: "set_model",
                    id: buildLifecycleCommandId("clear-system-model"),
                    args: {
                        model: defaults.system.effective.model,
                        reasoningEffort: defaults.system.effective.reasoningEffort,
                        contextTier: defaults.system.effective.contextTier,
                        source: "system_default",
                    },
                });
            }
        }
        return { agentId: plan.agent.id, cleared };
    }

    /**
     * Where the tokens went: totals, the daily chart, and one breakdown, over
     * the same filters. Three reads because they group differently, one
     * answer because a report that shows a total and a chart from different
     * filters is a report nobody can act on.
     *
     * The breakdown asks for one row more than it returns, so `truncated`
     * reports the cut rather than guessing at it.
     */
    async getProviderUsage(viewer: ProviderViewer, query: ProviderUsageQuery = {}): Promise<ProviderUsageReport> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const dimension = PROVIDER_USAGE_DIMENSIONS.includes(query.dimension as ProviderUsageDimension)
            ? query.dimension as ProviderUsageDimension
            : "provider";
        const limit = clampInteger(query.limit ?? undefined, 40, 1, 200);
        const filters: UsageFilters = {
            days: clampInteger(query.days ?? undefined, 7, 1, 365),
            // `mine` beats a supplied id: it is the one form that cannot name
            // anybody but the caller.
            ownerUserId: query.mine === true ? actor : (query.ownerUserId ?? null),
            provider: query.provider ?? null,
            model: query.model ?? null,
            sessionId: query.sessionId ?? null,
            chargeClass: query.chargeClass ?? null,
        };
        const [totals, daily, breakdown] = await Promise.all([
            store.usageTotals(actor, isAdmin, filters),
            store.usageDaily(actor, isAdmin, filters),
            store.usageBreakdown(actor, isAdmin, dimension, filters, limit + 1, viewer.adminScope === "cluster" && isAdmin),
        ]);
        return {
            totals,
            daily,
            breakdown: breakdown.slice(0, limit),
            dimension,
            truncated: breakdown.length > limit,
        };
    }

    /**
     * The cluster summary: totals for today / the week / the month, a per-day
     * series and the per-model pivot, over every provider (or the ones named).
     * Read from the ledger, so system sessions are in it — unlike the meters
     * the Providers tab reads, which count people's turns only.
     */
    async getProviderUsageSummary(viewer: ProviderViewer, query: ProviderUsageSummaryQuery = {}): Promise<ProviderUsageSummary> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const days = clampInteger(query.days ?? undefined, 14, 1, 365);
        const providers = Array.isArray(query.providers) ? query.providers : null;
        return await store.usageSummary(actor, isAdmin, days, providers) as unknown as ProviderUsageSummary;
    }

    /**
     * The agent pivot from the same ledger: tokens, turns and models per
     * agent (with '(none)' for unbound sessions) plus a day×agent series.
     * Same viewer scoping as getProviderUsageSummary.
     */
    async getProviderUsageAgents(viewer: ProviderViewer, query: ProviderUsageSummaryQuery = {}): Promise<ProviderUsageAgents> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const days = clampInteger(query.days ?? undefined, 14, 1, 365);
        const providers = Array.isArray(query.providers) ? query.providers : null;
        return await store.usageAgents(actor, isAdmin, days, providers, viewer.adminScope === "cluster" && isAdmin) as unknown as ProviderUsageAgents;
    }

    /** Sessions waiting on a limit right now, with what is holding each one. */
    async listPausedSessions(viewer: ProviderViewer): Promise<{ sessions: PausedSessionRow[] }> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        return { sessions: await store.listPaused(actor, isAdmin, 100, viewer.adminScope === "cluster" && isAdmin) };
    }

    // ─── Agent packages / worker registry ────────────────────

    private _agentPackagePrincipal(owner: AgentPrincipal | null | undefined, isAdmin: boolean): AgentPrincipal | null {
        if (owner?.provider && owner?.subject) {
            return { provider: owner.provider, subject: owner.subject };
        }
        if (isAdmin) return null;
        const error: any = new Error("agent-package operations require an authenticated principal");
        error.code = "FORBIDDEN";
        throw error;
    }

    private _agentPackageSelector(selector?: any, isAdmin = false): AgentPackageSelector | null {
        if (!selector || typeof selector !== "object") return null;
        const scope = selector.scope === "shared" || selector.scope === "user" ? selector.scope : null;
        const provider = String(selector.ownerProvider || selector.owner?.provider || "").trim();
        const subject = String(selector.ownerSubject || selector.owner?.subject || "").trim();
        const owner = isAdmin && provider && subject ? { provider, subject } : null;
        if (!scope && !owner) return null;
        return { ...(scope ? { scope } : {}), ...(owner ? { owner } : {}) };
    }

    private async _mapAgentPackageErrors<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (error: any) {
            const message = String(error?.message || "");
            if (/AGENT_(?:PACKAGE|SOURCE)_[A-Z_]*FORBIDDEN/.test(message)) error.code = "FORBIDDEN";
            else if (/AGENT_(?:PACKAGE|SOURCE)_[A-Z_]*NOT_FOUND/.test(message)) error.code = "NOT_FOUND";
            else if (/AGENT_PACKAGE_(?:SEMVER_CONFLICT|SCOPE_MISMATCH|NAME_TAKEN|AMBIGUOUS)/.test(message)) error.code = "CONFLICT";
            else if (/AGENT_PACKAGE_(?:BAD_(?:SCOPE|NAME)|NO_OWNER|RESERVED_NAME|NOT_SHARED|EDITOR_IS_OWNER)/.test(message)) error.code = "INVALID_REQUEST";
            throw error;
        }
    }

    private _requireAgentPackageArtifacts(): ArtifactStore {
        if (!this._artifactStore) {
            throw new Error("agent-package artifact operations require an artifact store in direct mode");
        }
        return this._artifactStore;
    }

    async listAgentPackages(owner: AgentPrincipal | null, isAdmin: boolean): Promise<AgentPackageSummary[]> {
        this._ensureStarted();
        return this._catalog!.listAgentPackages(this._agentPackagePrincipal(owner, isAdmin), isAdmin);
    }

    async getAgentPackage(
        name: string,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<AgentPackageDetail | null> {
        this._ensureStarted();
        return this._catalog!.getAgentPackage(
            name,
            this._agentPackagePrincipal(owner, isAdmin),
            isAdmin,
            this._agentPackageSelector(selector, isAdmin),
        );
    }

    async listAgentWorkerState(): Promise<AgentWorkerStateRow[]> {
        this._ensureStarted();
        return this._catalog!.listAgentWorkerState();
    }

    /**
     * The owner-bound eligibility snapshot the workers published (migration 0129), or null when there is none or the
     * catalog cannot hold one. Callers read it with runAsMeEligibilityFromSnapshot, which fails closed.
     */
    async readRunAsMeEligibility(): Promise<unknown | null> {
        this._ensureStarted();
        if (typeof this._catalog!.runAsMeEligibilityStore !== "function") return null;
        return this._catalog!.runAsMeEligibilityStore().read();
    }

    async listWorkers(): Promise<WorkerRow[]> {
        this._ensureStarted();
        return this._catalog!.listWorkers();
    }

    private _requireFeatures(): FeatureStore {
        this._ensureStarted();
        if (!this._catalog?.features) throw new FeatureFlagError("FEATURE_UNAVAILABLE", "Feature settings are unavailable", 503);
        return this._catalog.features;
    }
    private _motdOperation(method: MotdOperationSpec["method"], viewer: MotdViewer, args: MotdArgs = {}) {
        this._ensureStarted();
        if (!this._catalog?.motds) throw new MotdError("MOTD_UNAVAILABLE", "Messages are unavailable", 503);
        const spec = MOTD_OPERATION_SPECS.find(candidate => candidate.method === method)!;
        return runMotdStoreOperation(this._catalog.motds, spec, viewer, args);
    }
    async getCurrentMotd(viewer: MotdViewer) { return this._motdOperation("getCurrentMotd", viewer); }
    async dismissMotd(viewer: MotdViewer, motdId: string) { return this._motdOperation("dismissMotd", viewer, { motdId }); }
    async getMotdImage(viewer: MotdViewer, motdId: string, mobile = false) { return this._motdOperation("getMotdImage", viewer, { motdId, mobile }); }
    async listMotds(viewer: MotdViewer, limit?: number, before?: string) { return this._motdOperation("listMotds", viewer, { limit, before }); }
    async createMotd(viewer: MotdViewer, input: MotdCreateInput) { return this._motdOperation("createMotd", viewer, input); }
    async deleteMotd(viewer: MotdViewer, motdId: string) { return this._motdOperation("deleteMotd", viewer, { motdId }); }
    async listFeatureFlags(viewer: FeatureViewer): Promise<FeatureView> { return this._requireFeatures().read(viewer, "cluster"); }
    async getClusterFeatureFlags(viewer: FeatureViewer): Promise<FeatureView> { return this._requireFeatures().read(viewer, "cluster"); }
    async getMyFeatureFlags(viewer: FeatureViewer): Promise<FeatureView> { return this._requireFeatures().read(viewer, "user"); }
    async getUserFeatureFlags(viewer: FeatureViewer, userId: number): Promise<FeatureView> { return this._requireFeatures().read(viewer, "user", userId); }
    async setClusterFeatureFlag(viewer: FeatureViewer, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "cluster", input); }
    async resetClusterFeatureFlag(viewer: FeatureViewer, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "cluster", input, true); }
    async setMyFeatureFlag(viewer: FeatureViewer, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "user", input); }
    async unsetMyFeatureFlag(viewer: FeatureViewer, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "user", input, true); }
    async setUserFeatureFlag(viewer: FeatureViewer, userId: number, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "user", input, false, userId); }
    async unsetUserFeatureFlag(viewer: FeatureViewer, userId: number, input: FeatureMutation): Promise<FeatureMutationResult> { return this._requireFeatures().mutate(viewer, "user", input, true, userId); }
    async listFeatureFlagChanges(viewer: FeatureViewer, limit?: number): Promise<unknown[]> { return this._requireFeatures().changes(viewer, limit); }
    async listFeatureFlagUsers(viewer: FeatureViewer, query?: string) { return this._requireFeatures().users(viewer, query); }

    async setAgentPackageScope(
        name: string,
        scope: AgentPackageScope,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        const targetScope = scope === "shared" ? "shared" : "user";
        const principal = this._agentPackagePrincipal(owner, isAdmin);
        const ownerOverride = this._agentPackageSelector(selector, isAdmin)?.owner ?? null;
        let sourceSelector: AgentPackageSelector | null = null;
        if (targetScope === "user") sourceSelector = { scope: "shared", ...(ownerOverride ? { owner: ownerOverride } : {}) };
        else if (ownerOverride) sourceSelector = { scope: "user", owner: ownerOverride };
        await this._mapAgentPackageErrors(() => this._catalog!.setAgentPackageScope(
            name, targetScope, principal, isAdmin, sourceSelector,
        ));
        return { ok: true };
    }

    async setAgentPackageEnabled(
        name: string,
        enabled: boolean,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        await this._mapAgentPackageErrors(() => this._catalog!.setAgentPackageEnabled(
            name, Boolean(enabled), this._agentPackagePrincipal(owner, isAdmin), isAdmin,
            this._agentPackageSelector(selector, isAdmin),
        ));
        return { ok: true };
    }

    // ── Editors: write grants on a SHARED package ─────────────────────
    //
    // No copy selector on any of these: editors exist only on the shared
    // copy, so the name alone is unambiguous. Grant/revoke are owner-or-admin
    // (enforced in SQL); the list is readable by anyone who can see the
    // package.

    async grantAgentPackageEditor(
        name: string,
        grantee: { provider: string; subject: string },
        owner: AgentPrincipal | null,
        isAdmin: boolean,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        const provider = String(grantee?.provider ?? "").trim();
        const subject = String(grantee?.subject ?? "").trim();
        if (!provider || !subject) {
            throw Object.assign(new Error("grantAgentPackageEditor requires user { provider, subject }"), { code: "INVALID_REQUEST" });
        }
        await this._mapAgentPackageErrors(() => this._catalog!.grantAgentPackageEditor(
            name, { provider, subject }, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
        ));
        return { ok: true };
    }

    async revokeAgentPackageEditor(
        name: string,
        grantee: { provider: string; subject: string },
        owner: AgentPrincipal | null,
        isAdmin: boolean,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        const provider = String(grantee?.provider ?? "").trim();
        const subject = String(grantee?.subject ?? "").trim();
        if (!provider || !subject) {
            throw Object.assign(new Error("revokeAgentPackageEditor requires user { provider, subject }"), { code: "INVALID_REQUEST" });
        }
        await this._mapAgentPackageErrors(() => this._catalog!.revokeAgentPackageEditor(
            name, { provider, subject }, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
        ));
        return { ok: true };
    }

    async listAgentPackageEditors(name: string): Promise<AgentPackageEditorInfo[]> {
        this._ensureStarted();
        return this._mapAgentPackageErrors(() => this._catalog!.listAgentPackageEditors(name));
    }

    async pinAgentPackageVersion(
        name: string,
        semver: string,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        await this._mapAgentPackageErrors(() => this._catalog!.pinAgentPackageVersion(
            name, semver, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
            this._agentPackageSelector(selector, isAdmin),
        ));
        return { ok: true };
    }

    async deleteAgentPackage(
        name: string,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<{ ok: true }> {
        this._ensureStarted();
        await this._mapAgentPackageErrors(() => deleteAgentPackageEverywhere(
            { catalog: this._catalog!, artifactStore: this._requireAgentPackageArtifacts() },
            name,
            this._agentPackagePrincipal(owner, isAdmin),
            isAdmin,
            this._agentPackageSelector(selector, isAdmin),
        ));
        return { ok: true };
    }

    /**
     * What a person's package publication is validated with: the reserved names, and (OF-S2-7 review OF7-R5, D8) the model
     * ids and names of this client's configured model catalog, which a Workflow card's model hint may not name.
     */
    private _agentPackageValidation(opts: { reservedAgentNames?: string[]; reservedMcpServerNames?: string[] } = {}) {
        return { reservedAgentNames: opts.reservedAgentNames ?? [], reservedMcpServerNames: opts.reservedMcpServerNames ?? [],
            knownModelNames: catalogModelNames(this._modelProviders) };
    }

    async publishAgentPackageDirectory(
        dir: string,
        scope: AgentPackageScope,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        opts: { createdBy?: string | null; reservedAgentNames?: string[]; reservedMcpServerNames?: string[] } = {},
    ) {
        this._ensureStarted();
        return this._mapAgentPackageErrors(() => publishAgentPackageDir(
            { catalog: this._catalog!, artifactStore: this._requireAgentPackageArtifacts() },
            {
                dir,
                scope,
                owner: this._agentPackagePrincipal(owner, isAdmin),
                createdBy: opts.createdBy ?? null,
                isAdmin,
                validate: this._agentPackageValidation(opts),
            },
        ));
    }

    async uploadAgentPackage(
        files: Array<{ path: string; contentBase64: string }>,
        scope: AgentPackageScope,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        opts: { createdBy?: string | null; reservedAgentNames?: string[]; reservedMcpServerNames?: string[] } = {},
    ) {
        const invalid = (message: string) => Object.assign(new Error(message), { code: "INVALID_REQUEST" });
        const tooLarge = (message: string) => Object.assign(new Error(message), { code: "PAYLOAD_TOO_LARGE" });
        // An absent scope means "user", as it does on the CLI and the MCP tool.
        // Anything else is refused HERE: the SQL check `p_scope NOT IN (...)`
        // is NULL for a NULL scope and lets it through to a NOT NULL violation,
        // which surfaced as a 500 with a raw SQLSTATE.
        const resolvedScope: AgentPackageScope = scope == null ? "user" : scope;
        if (resolvedScope !== "shared" && resolvedScope !== "user") {
            throw invalid(`AGENT_PACKAGE_BAD_SCOPE: scope must be shared or user, got "${String(scope)}"`);
        }
        if (!Array.isArray(files) || files.length === 0) throw invalid("upload requires files: [{ path, contentBase64 }]");
        if (files.length > 2_000) throw tooLarge("upload exceeds 2000 files");
        const normalizedPaths = files.map((file) => String(file?.path || ""));
        const pathSet = new Set<string>();
        for (const rel of normalizedPaths) {
            if (pathSet.has(rel)) throw invalid(`upload contains duplicate file path: ${rel}`);
            const parts = rel.split("/");
            for (let index = 1; index < parts.length; index++) {
                const parent = parts.slice(0, index).join("/");
                if (pathSet.has(parent)) throw invalid(`upload path conflicts with file path: ${parent} and ${rel}`);
            }
            for (const existing of pathSet) {
                if (existing.startsWith(`${rel}/`)) throw invalid(`upload path conflicts with file path: ${rel} and ${existing}`);
            }
            pathSet.add(rel);
        }
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-agent-upload-"));
        try {
            let total = 0;
            for (const file of files) {
                const rel = String(file?.path || "");
                if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.split("/").some((part) => part === "..")) {
                    throw invalid(`upload file path is not a safe relative path: ${rel}`);
                }
                const encoded = String(file?.contentBase64 || "");
                const remaining = 2 * 1024 * 1024 - total;
                if (encoded.length > Math.ceil(remaining * 4 / 3) + 4) throw tooLarge("upload exceeds the 2 MB envelope");
                const bytes = Buffer.from(encoded, "base64");
                total += bytes.length;
                if (total > 2 * 1024 * 1024) throw tooLarge("upload exceeds the 2 MB envelope");
                const target = path.resolve(tmp, rel);
                if (target === tmp || !target.startsWith(tmp + path.sep)) throw invalid(`upload file path escapes the package root: ${rel}`);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, bytes);
            }
            return await this.publishAgentPackageDirectory(tmp, resolvedScope, owner, isAdmin, opts);
        } catch (error) {
            if (error instanceof AgentPackageValidationError) {
                const wrapped: any = new Error(error.message);
                wrapped.code = "VALIDATION_FAILED";
                wrapped.validation = error.validation;
                throw wrapped;
            }
            throw error;
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    private async _agentPackageVersion(name: string, semver: string | null, owner: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null) {
        this._ensureStarted();
        return resolveAgentPackageVersion(
            this._catalog!, name, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
            this._agentPackageSelector(selector, isAdmin), semver,
        );
    }

    async getAgentPackageTree(name: string, semver: string | null, owner: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null) {
        this._ensureStarted();
        const { version, entries } = await readAgentPackageVersionEntries(
            { catalog: this._catalog!, artifactStore: this._requireAgentPackageArtifacts() },
            name, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
            this._agentPackageSelector(selector, isAdmin), semver,
        );
        const dirs = new Set<string>();
        const files = entries.map((entry) => {
            const parts = entry.name.split("/");
            for (let index = 1; index < parts.length; index++) dirs.add(parts.slice(0, index).join("/"));
            return { path: entry.name, size: entry.body.length };
        }).sort((left, right) => left.path.localeCompare(right.path));
        return { name, semver: version.semver, sha256: version.sha256, dirs: [...dirs].sort(), files };
    }

    async getAgentPackageFile(name: string, semver: string | null, filePath: string, owner: AgentPrincipal | null, isAdmin: boolean, selector?: AgentPackageSelector | null) {
        this._ensureStarted();
        const { version, entries } = await readAgentPackageVersionEntries(
            { catalog: this._catalog!, artifactStore: this._requireAgentPackageArtifacts() },
            name, this._agentPackagePrincipal(owner, isAdmin), isAdmin,
            this._agentPackageSelector(selector, isAdmin), semver,
        );
        const entry = entries.find((candidate) => candidate.name === filePath);
        if (!entry) throw Object.assign(new Error(`"${filePath}" is not in ${name}@${version.semver}`), { code: "NOT_FOUND" });
        const binary = entry.body.includes(0);
        let body = entry.body.subarray(0, 256 * 1024);
        let text = "";
        if (!binary) {
            const decoder = new TextDecoder("utf-8", { fatal: true });
            for (let trim = 0; trim <= 4; trim++) {
                try {
                    text = decoder.decode(trim ? body.subarray(0, body.length - trim) : body);
                    if (trim) body = body.subarray(0, body.length - trim);
                    break;
                } catch {
                    if (trim === 4) text = body.toString("utf8");
                }
            }
        }
        return {
            name, semver: version.semver, path: filePath, size: entry.body.length,
            truncated: entry.body.length > body.length,
            binary,
            encoding: binary ? "base64" : "utf8",
            content: binary ? body.toString("base64") : text,
        };
    }

    async downloadAgentPackage(
        name: string,
        semver: string | null,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        selector?: AgentPackageSelector | null,
    ): Promise<{
        name: string;
        semver: string;
        sha256: string;
        filename: string;
        contentType: string;
        body: Uint8Array;
    }> {
        this._ensureStarted();
        const { version } = await this._agentPackageVersion(name, semver, owner, isAdmin, selector);
        const body = await fetchAgentPackageTarGz(
            this._requireAgentPackageArtifacts(), version.artifactFilename, version.sha256,
        );
        return {
            name,
            semver: version.semver,
            sha256: version.sha256,
            filename: `${name}@${version.semver}.tgz`,
            contentType: "application/gzip",
            body,
        };
    }

    async republishAgentPackageVersion(
        name: string,
        semver: string | null,
        targetScope: AgentPackageScope,
        owner: AgentPrincipal | null,
        isAdmin: boolean,
        opts: { createdBy?: string | null; selector?: AgentPackageSelector | null } = {},
    ) {
        this._ensureStarted();
        const principal = this._agentPackagePrincipal(owner, isAdmin);
        const target = targetScope === "shared" ? "shared" : "user";
        const sourceScope: AgentPackageScope = target === "shared" ? "user" : "shared";
        return this._mapAgentPackageErrors(async () => {
            const selectedOwner = this._agentPackageSelector(opts.selector, isAdmin)?.owner ?? null;
            const { detail, version } = await this._agentPackageVersion(name, semver, principal, isAdmin, {
                scope: sourceScope,
                ...(selectedOwner ? { owner: selectedOwner } : {}),
            });
            const targz = await fetchAgentPackageTarGz(this._requireAgentPackageArtifacts(), version.artifactFilename, version.sha256);
            const outcome = await publishPackedAgentPackage(
                { catalog: this._catalog!, artifactStore: this._requireAgentPackageArtifacts() },
                {
                    manifest: version.manifest as any,
                    targz,
                    sha256: version.sha256,
                    scope: target,
                    owner: principal,
                    createdBy: `republish of ${sourceScope} ${name}@${version.semver}`
                        + (opts.createdBy ? ` by ${opts.createdBy}` : ""),
                    isAdmin,
                    sourceId: detail.sourceId ?? null,
                    commitSha: version.commitSha ?? null,
                },
            );
            const { manifest: _manifest, ...summary } = outcome;
            return summary;
        });
    }

    // ─── Models ──────────────────────────────────────────────

    /**
     * List all available models across all configured providers.
     */
    listModels(): ModelSummary[] {
        if (!this._modelProviders) return [];
        return this._modelProviders.allModels.map((m: ModelDescriptor) => ({
            catalogKind: "provider_type",
            qualifiedName: m.qualifiedName,
            providerId: m.providerId,
            providerType: m.providerType,
            modelName: m.modelName,
            description: m.description,
            cost: m.cost,
            ...(m.supportedReasoningEfforts?.length ? { supportedReasoningEfforts: m.supportedReasoningEfforts } : {}),
            ...(m.defaultReasoningEffort ? { defaultReasoningEffort: m.defaultReasoningEffort } : {}),
            ...(m.supportedContextTiers?.length ? { supportedContextTiers: m.supportedContextTiers } : {}),
            ...(m.defaultContextTier ? { defaultContextTier: m.defaultContextTier } : {}),
            ...(m.contextWindowSizes ? { contextWindowSizes: m.contextWindowSizes } : {}),
            credentialAvailable: this.getModelCredentialStatus(m.qualifiedName).credentialAvailable,
        }));
    }

    async listRuntimeModels(viewer: ProviderViewer): Promise<ModelSummary[]> {
        const typeModels = this.listModels();
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const [providers, credentials] = await Promise.all([
            store.listProviders(actor, isAdmin),
            store.allCredentials(),
        ]);
        const credentialByName = new Map(credentials.map((credential) => [credential.name, credential]));
        const out: ModelSummary[] = [];
        for (const provider of providers.filter((candidate) => candidate.usableByMe)) {
            const credential = credentialByName.get(provider.name);
            for (const model of typeModels.filter((candidate) => candidate.providerId === provider.typeId)) {
                const credentialAvailable = Boolean(
                    credential && this._modelProviders
                    && resolveProviderCredential(this._modelProviders, credential, model.modelName),
                );
                out.push({
                    ...model,
                    catalogKind: "runtime_provider",
                    providerId: provider.name,
                    qualifiedName: `${provider.name}:${model.modelName}`,
                    credentialAvailable,
                });
            }
        }
        return out;
    }

    async listRuntimeDecisionModels(viewer: ProviderViewer): Promise<ModelSummary[]> {
        const { store, actor, isAdmin } = await this._providerActor(viewer);
        const [providers, credentials] = await Promise.all([store.listProviders(actor, isAdmin), store.allCredentials()]);
        const usable = new Set(providers.filter((provider) => provider.class === "shared" && provider.usableByMe).map((provider) => provider.name));
        return runtimeDecisionModels(this._modelProviders, credentials.filter((credential) => usable.has(credential.name)))
            .map((model) => ({ ...model, catalogKind: "runtime_provider" as const, credentialAvailable: true }))
            .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
    }

    /**
     * Get models grouped by provider for display.
     */
    getModelsByProvider(): Array<{ catalogKind: "provider_type"; providerId: string; type: string; models: ModelSummary[] }> {
        if (!this._modelProviders) return [];
        return this._modelProviders.getModelsByProvider().map(g => ({
            catalogKind: "provider_type" as const,
            providerId: g.providerId,
            type: g.type,
            models: g.models.map((m: ModelDescriptor) => ({
                qualifiedName: m.qualifiedName,
                providerId: m.providerId,
                providerType: m.providerType,
                modelName: m.modelName,
                description: m.description,
                cost: m.cost,
                ...(m.supportedReasoningEfforts?.length ? { supportedReasoningEfforts: m.supportedReasoningEfforts } : {}),
                ...(m.defaultReasoningEffort ? { defaultReasoningEffort: m.defaultReasoningEffort } : {}),
                ...(m.supportedContextTiers?.length ? { supportedContextTiers: m.supportedContextTiers } : {}),
                ...(m.defaultContextTier ? { defaultContextTier: m.defaultContextTier } : {}),
                ...(m.contextWindowSizes ? { contextWindowSizes: m.contextWindowSizes } : {}),
                credentialAvailable: this.getModelCredentialStatus(m.qualifiedName).credentialAvailable,
            })),
        }));
    }

    /**
     * Get the default model name, if configured.
     */
    getDefaultModel(): string | undefined {
        return this._modelProviders?.defaultModel;
    }

    /**
     * Normalize a model reference to qualified `provider:model` format.
     */
    normalizeModel(ref?: string): string | undefined {
        return this._modelProviders?.normalize(ref);
    }

    /**
     * Return whether the model's provider has a process/env credential
     * available. For GitHub providers this intentionally does not include
     * per-user CMS keys; callers that create user-owned sessions should OR
     * this with the relevant profile's githubCopilotKeySet flag.
     */
    getModelCredentialStatus(ref?: string): ModelCredentialStatus {
        const normalized = this._modelProviders?.normalize(ref);
        if (!this._modelProviders || !normalized) {
            return { qualifiedName: normalized, credentialAvailable: false };
        }

        const descriptor = this._modelProviders.getDescriptor(normalized);
        const resolved = this._modelProviders.resolve(normalized);
        if (!descriptor || !resolved) {
            return { qualifiedName: normalized, credentialAvailable: false };
        }

        return {
            qualifiedName: descriptor.qualifiedName,
            providerId: descriptor.providerId,
            providerType: descriptor.providerType,
            // A workload-identity provider has a credential in every sense
            // that matters here — the worker can authenticate — it just is
            // not a stored one. Testing for a key would grey out the model in
            // every picker and refuse it as a default.
            credentialAvailable: resolved.usesWorkloadIdentity
                ? true
                : resolved.type === "github"
                    ? Boolean(resolved.githubToken)
                    : Boolean(resolved.sdkProvider?.apiKey),
        };
    }

    // ─── ToolsSandbox Management & Declarative Host Admin ────

    private _requireToolsSandboxService(): ToolsSandboxManagementService {
        this._ensureStarted();
        if (!this._toolsSandboxService) {
            throw new ToolsSandboxError({
                code: "SANDBOX_BINDING_MISSING",
                retryable: false,
                message: "ToolsSandbox management service is not initialized on this client.",
            });
        }
        return this._toolsSandboxService;
    }

    private async _assertSessionNotDetached(sessionId: string): Promise<"null" | "dedicated" | "shared" | null> {
        // Fail closed if service is missing (never silently return); keep the
        // portal access hint and Worker cache so Worker paths do 0 extra DB queries.
        const service = this._requireToolsSandboxService();
        const hint = this._portalAccessHintStorage?.getStore();
        if (hint && hint.sessionId === sessionId) {
            if (hint.toolsSandboxKind === "null") {
                this._noteKnownNullSandboxSession(sessionId, hint.lifetimeId);
                return "null";
            }
            if (hint.toolsSandboxKind) {
                this._knownNullSandboxSessions?.delete(sessionId);
            }
            if ((hint.toolsSandboxKind === "dedicated" || hint.toolsSandboxKind === "shared")
                && (hint.toolsSandboxMembershipState === "detached" || hint.toolsSandboxMembershipState === "revoked")) {
                // If revoked due to soft-delete, let deleted-session path handle it.
                if (hint.toolsSandboxMembershipState === "revoked") {
                    const resolvedRev = await service.assertSessionNotDetached(sessionId);
                    return resolvedRev?.kind ?? null;
                }
                throw new ToolsSandboxError({
                    code: "SANDBOX_DETACHED",
                    retryable: false,
                    message: "This session was detached from its sandbox and cannot run commands or return to Worker.",
                });
            }
            if ((hint.toolsSandboxKind === "dedicated" || hint.toolsSandboxKind === "shared")
                && hint.toolsSandboxMembershipState === "active") {
                return hint.toolsSandboxKind;
            }
        }
        if (this._knownNullSandboxSessions?.has(sessionId)) return "null";
        const resolved = await service.assertSessionNotDetached(sessionId);
        if (resolved && resolved.kind === "null" && resolved.lifetimeId) {
            this._noteKnownNullSandboxSession(sessionId, resolved.lifetimeId);
        }
        return resolved?.kind ?? null;
    }

    /**
     * Read-only view of startup-registered AdminContributions for trusted host
     * servers (e.g. createApiRouter mounting `/api/v1/admin/extensions/<id><path>`).
     * Never exposes runtime registration or mutation.
     */
    getAdminContributionRegistry(): AdminContributionRegistry {
        return this._adminContributionRegistry;
    }

    async listToolsSandboxProfiles(
        caller: ToolsSandboxCallerPrincipal,
        opts?: { agentId?: string | null },
    ): Promise<ToolsSandboxProfilesResult> {
        return this._requireToolsSandboxService().listToolsSandboxProfiles(caller, opts);
    }

    async getToolsSandboxDefaults(
        caller: ToolsSandboxCallerPrincipal,
    ): Promise<ToolsSandboxDefaultsView & { enabled: boolean | null }> {
        return this._requireToolsSandboxService().getToolsSandboxDefaults(caller);
    }

    async setToolsSandboxDefault(
        caller: ToolsSandboxCallerPrincipal,
        input: SetToolsSandboxDefaultInput,
    ): Promise<SetToolsSandboxDefaultResult> {
        return this._requireToolsSandboxService().setToolsSandboxDefault(caller, input);
    }

    async createToolsSandbox(
        caller: ToolsSandboxCallerPrincipal,
        input: CreateToolsSandboxInput,
        signal?: AbortSignal,
    ): Promise<ToolsSandboxCreateReceipt> {
        return this._requireToolsSandboxService().createToolsSandbox(caller, input, signal);
    }

    async listToolsSandboxes(
        caller: ToolsSandboxCallerPrincipal,
        opts?: { includeDeleted?: boolean },
    ): Promise<{ sandboxes: ToolsSandboxSummaryView[] }> {
        return this._requireToolsSandboxService().listToolsSandboxes(caller, opts);
    }

    async getToolsSandbox(
        caller: ToolsSandboxCallerPrincipal,
        sandboxIdOrReq: string | { sandboxId: string },
    ): Promise<ToolsSandboxDetailView> {
        return this._requireToolsSandboxService().getToolsSandbox(caller, sandboxIdOrReq);
    }

    async detachToolsSandboxSession(
        caller: ToolsSandboxCallerPrincipal,
        input: DetachToolsSandboxSessionInput,
    ): Promise<ToolsSandboxDetachResult> {
        const res = await this._requireToolsSandboxService().detachToolsSandboxSession(caller, input);
        this._invalidateSandboxDescribeCache({ sandboxId: input.sandboxId, sessionId: input.sessionId });
        return res;
    }

    async deleteToolsSandbox(
        caller: ToolsSandboxCallerPrincipal,
        input: DeleteToolsSandboxInput,
    ): Promise<ToolsSandboxDeleteResult> {
        const res = await this._requireToolsSandboxService().deleteToolsSandbox(caller, input);
        this._invalidateSandboxDescribeCache({ sandboxId: input.sandboxId });
        return res;
    }

    async stopToolsSandboxCompute(
        caller: ToolsSandboxCallerPrincipal,
        input: StopToolsSandboxComputeInput,
    ): Promise<ToolsSandboxComputeStopResult> {
        const res = await this._requireToolsSandboxService().stopToolsSandboxCompute(caller, input);
        this._invalidateSandboxDescribeCache({ sandboxId: input.sandboxId });
        return res;
    }

    async restartToolsSandbox(
        caller: ToolsSandboxCallerPrincipal,
        input: RestartToolsSandboxInput,
    ): Promise<ToolsSandboxRestartResult> {
        try {
            return await this._requireToolsSandboxService().restartToolsSandbox(caller, input, { lifetimeId: this._allowedLifetime(input.sessionId) });
        } finally {
            this._invalidateSandboxDescribeCache({ sessionId: input.sessionId });
        }
    }

    async retireToolsSandbox(
        caller: ToolsSandboxCallerPrincipal,
        input: RetireToolsSandboxInput,
    ): Promise<ToolsSandboxRetireResult> {
        const res = await this._requireToolsSandboxService().retireToolsSandbox(caller, input);
        if (input.dryRun !== true) {
            this._invalidateSandboxDescribeCache({ sandboxId: input.sandboxId });
        }
        return res;
    }

    async listAdminContributions(
        caller: ToolsSandboxCallerPrincipal,
    ): Promise<ListAdminContributionsResult> {
        return this._requireToolsSandboxService().listAdminContributions(caller);
    }

    async invokeAdminOperation(
        caller: ToolsSandboxCallerPrincipal,
        inputOrName: InvokeAdminOperationInput | string,
        paramsOrSignal?: Record<string, unknown> | AbortSignal,
        maybeSignal?: AbortSignal,
    ): Promise<InvokeAdminOperationResult> {
        if (typeof inputOrName === "string") {
            const input = paramsOrSignal && !(paramsOrSignal instanceof AbortSignal)
                ? paramsOrSignal
                : {};
            const signal = paramsOrSignal instanceof AbortSignal ? paramsOrSignal : maybeSignal;
            return this._requireToolsSandboxService().invokeAdminOperation(caller, { operation: inputOrName, input }, signal);
        }
        return this._requireToolsSandboxService().invokeAdminOperation(
            caller,
            inputOrName,
            paramsOrSignal instanceof AbortSignal ? paramsOrSignal : maybeSignal,
        );
    }

    // ─── Session Dump ────────────────────────────────────────

    /**
     * Dump a session and all its descendants to Markdown.
     */
    async dumpSession(sessionId: string): Promise<string> {
        this._ensureStarted();
        const dumper = new SessionDumper(this._catalog!);
        return dumper.dump(sessionId);
    }

    // ─── Signal Endpoints & Webhooks ─────────────────────────

    private _requireWebhooks(): WebhookStore {
        this._ensureStarted();
        const webhooks = this._catalog?.webhooks;
        if (!webhooks) {
            throw createWebhookError("WEBHOOKS_UNAVAILABLE", 501, "Webhook store is not available on this deployment.");
        }
        return webhooks;
    }

    private _defaultWebhookViewer(viewer?: WebhookViewer): WebhookViewer {
        if (viewer) return viewer;
        return { principal: { provider: "local", subject: "default" }, isAdmin: true };
    }

    async createSignalEndpoint(
        sessionId: string,
        signalName: string,
        opts?: {
            label?: string;
            hmacSecretRef?: string;
            wake?: boolean;
            expiresInSeconds?: number;
            maxUses?: number;
            rateLimitPerMin?: number;
            publicOrigin?: string | null;
            viewer?: WebhookViewer;
        },
    ): Promise<MintedSignalEndpoint> {
        return this._requireWebhooks().createSignalEndpoint(this._defaultWebhookViewer(opts?.viewer), {
            sessionId,
            signalName,
            label: opts?.label,
            hmacSecretRef: opts?.hmacSecretRef,
            wake: opts?.wake,
            expiresInSeconds: opts?.expiresInSeconds,
            maxUses: opts?.maxUses,
            rateLimitPerMin: opts?.rateLimitPerMin,
            publicOrigin: opts?.publicOrigin ?? process.env.PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN ?? null,
        });
    }

    async listSignalEndpoints(sessionId: string): Promise<SignalEndpointRecord[]> {
        return this._requireWebhooks().listSignalEndpoints(sessionId);
    }

    async revokeSignalEndpoint(endpointId: string, opts?: { viewer?: WebhookViewer }): Promise<SignalEndpointRecord> {
        return this._requireWebhooks().revokeSignalEndpoint(this._defaultWebhookViewer(opts?.viewer), endpointId);
    }

    async createWebhookConnector(
        input: Parameters<WebhookStore["createConnector"]>[1],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookConnectorRecord> {
        return this._requireWebhooks().createConnector(this._defaultWebhookViewer(opts?.viewer), input);
    }

    async listWebhookConnectors(opts?: { viewer?: WebhookViewer }): Promise<WebhookConnectorRecord[]> {
        return this._requireWebhooks().listConnectors(this._defaultWebhookViewer(opts?.viewer));
    }

    async updateWebhookConnector(
        connectorId: string,
        patch: Parameters<WebhookStore["updateConnector"]>[2],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookConnectorRecord> {
        return this._requireWebhooks().updateConnector(this._defaultWebhookViewer(opts?.viewer), connectorId, patch);
    }

    async revokeWebhookConnector(connectorId: string, opts?: { viewer?: WebhookViewer }): Promise<WebhookConnectorRecord> {
        return this._requireWebhooks().revokeConnector(this._defaultWebhookViewer(opts?.viewer), connectorId);
    }

    async createWebhookSessionTemplate(
        input: Parameters<WebhookStore["createTemplate"]>[1],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookSessionTemplateRecord> {
        return this._requireWebhooks().createTemplate(this._defaultWebhookViewer(opts?.viewer), input);
    }

    async listWebhookSessionTemplates(opts?: { viewer?: WebhookViewer }): Promise<WebhookSessionTemplateRecord[]> {
        return this._requireWebhooks().listTemplates(this._defaultWebhookViewer(opts?.viewer));
    }

    async updateWebhookSessionTemplate(
        templateId: string,
        patch: Parameters<WebhookStore["updateTemplate"]>[2],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookSessionTemplateRecord> {
        return this._requireWebhooks().updateTemplate(this._defaultWebhookViewer(opts?.viewer), templateId, patch);
    }

    async revokeWebhookSessionTemplate(templateId: string, opts?: { viewer?: WebhookViewer }): Promise<WebhookSessionTemplateRecord> {
        return this._requireWebhooks().revokeTemplate(this._defaultWebhookViewer(opts?.viewer), templateId);
    }

    async createWebhookBinding(
        input: Parameters<WebhookStore["createBinding"]>[1],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookBindingRecord> {
        return this._requireWebhooks().createBinding(this._defaultWebhookViewer(opts?.viewer), input);
    }

    async listWebhookBindings(opts?: { connectorId?: string; viewer?: WebhookViewer }): Promise<WebhookBindingRecord[]> {
        return this._requireWebhooks().listBindings(this._defaultWebhookViewer(opts?.viewer), opts?.connectorId);
    }

    async updateWebhookBinding(
        bindingId: string,
        patch: Parameters<WebhookStore["updateBinding"]>[2],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookBindingRecord> {
        return this._requireWebhooks().updateBinding(this._defaultWebhookViewer(opts?.viewer), bindingId, patch);
    }

    async revokeWebhookBinding(bindingId: string, opts?: { viewer?: WebhookViewer }): Promise<WebhookBindingRecord> {
        return this._requireWebhooks().revokeBinding(this._defaultWebhookViewer(opts?.viewer), bindingId);
    }

    async testWebhookBinding(
        bindingId: string,
        samplePayload: unknown,
        opts?: { sampleHeaders?: Record<string, string | string[] | undefined>; viewer?: WebhookViewer },
    ): Promise<WebhookBindingTestResult> {
        const webhooks = this._requireWebhooks();
        const viewer = this._defaultWebhookViewer(opts?.viewer);
        const binding = await webhooks.getBindingById(bindingId);
        if (!binding || binding.revokedAt) {
            throw createWebhookError("NOT_FOUND", 404, `Binding '${bindingId}' was not found.`);
        }
        if (!viewer.isAdmin && (binding.owner.provider !== viewer.principal.provider || binding.owner.subject !== viewer.principal.subject)) {
            throw createWebhookError("FORBIDDEN", 403, "Owner or administrator role is required to test this binding.");
        }
        const connector = await webhooks.getConnectorById(binding.connectorId);
        if (!connector) {
            throw createWebhookError("NOT_FOUND", 404, `Connector '${binding.connectorId}' was not found.`);
        }
        const headers: Record<string, string | string[] | undefined> = { ...(opts?.sampleHeaders ?? {}) };
        if (connector.provider === "github") {
            const hasEvent = Object.keys(headers).some((k) => k.toLowerCase() === "x-github-event");
            const hasDelivery = Object.keys(headers).some((k) => k.toLowerCase() === "x-github-delivery");
            if (!hasEvent) headers["x-github-event"] = binding.eventTypes[0] ?? "pull_request";
            if (!hasDelivery) headers["x-github-delivery"] = `test-${crypto.randomUUID()}`;
        }
        const event = normalizeProviderEvent(connector.provider, headers, samplePayload);
        const evalResult = evaluateWebhookFilters(event, binding.eventTypes, binding.filters);
        const coalesceKey = binding.actionKind === "create_session"
            ? computeCoalesceKey(binding.coalescing?.key, event)
            : null;
        let renderedPrompt: string | null = null;
        let renderedTitle: string | null = null;
        if (evalResult.matched) {
            if (binding.actionKind === "create_session") {
                const tpl = binding.actionConfig.templateId
                    ? await webhooks.getTemplateById(binding.actionConfig.templateId)
                    : null;
                renderedPrompt = renderWebhookPrompt(
                    binding.actionConfig.promptTemplate ?? tpl?.config.promptTemplate,
                    event,
                    { bindingName: binding.name },
                );
                renderedTitle = renderWebhookTitle(binding.actionConfig.titleTemplate, event, `${binding.name}: ${event.eventType}`);
            } else if (binding.actionKind === "enqueue_prompt") {
                renderedPrompt = renderWebhookPrompt(binding.actionConfig.promptTemplate, event, { bindingName: binding.name });
            }
        }
        return {
            bindingId: binding.bindingId,
            matched: evalResult.matched,
            reasons: evalResult.reasons,
            normalizedEvent: event,
            coalesceKey,
            renderedPrompt,
            renderedTitle,
        };
    }

    async listWebhookReceipts(
        query?: Parameters<WebhookStore["listReceipts"]>[1],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookReceiptRecord[]> {
        return this._requireWebhooks().listReceipts(this._defaultWebhookViewer(opts?.viewer), query);
    }

    async getWebhookReceipt(receiptId: string, opts?: { viewer?: WebhookViewer }): Promise<WebhookReceiptRecord> {
        return this._requireWebhooks().getReceipt(this._defaultWebhookViewer(opts?.viewer), receiptId);
    }

    async replayWebhookReceipt(
        receiptId: string,
        opts: { confirm: boolean; viewer?: WebhookViewer },
    ): Promise<WebhookReceiptRecord> {
        return this._requireWebhooks().replayReceipt(this._defaultWebhookViewer(opts?.viewer), receiptId, { confirm: opts.confirm });
    }

    async getWebhookMetrics(): Promise<WebhookMetricsSummary> {
        return this._requireWebhooks().getMetrics();
    }

    async getWebhookRetentionPolicy(): Promise<WebhookRetentionPolicy> {
        return this._requireWebhooks().getRetentionPolicy();
    }

    async updateWebhookRetentionPolicy(
        patch: Parameters<WebhookStore["updateRetentionPolicy"]>[1],
        opts?: { viewer?: WebhookViewer },
    ): Promise<WebhookRetentionPolicy> {
        return this._requireWebhooks().updateRetentionPolicy(this._defaultWebhookViewer(opts?.viewer), patch);
    }

    /**
     * Construct a public `WebhookRuntime` bound to this management client's CMS store.
     */
    createWebhookRuntime(host: WebhookRoutingHost, config: WebhookIngressConfig = { enabled: false }): WebhookRuntime {
        return new WebhookRuntime(this._requireWebhooks(), host, config);
    }

    // ─── Internal ────────────────────────────────────────────

    private _ensureStarted(): void {
        if (!this._started) {
            throw new Error("ManagementClient not started. Call start() first.");
        }
    }
}

/**
 * Construct a management client with an honest return type.
 *
 * Web options yield the WebPilotSwarmManagementClient itself — including its
 * generated `ops` surface (one wire-shaped method per protocol-table
 * operation) — rather than a cast to the direct class. Direct options yield
 * the direct client.
 *
 * `new PilotSwarmManagementClient(options)` remains supported and behaves
 * identically at runtime; this factory exists so web-mode callers get the
 * type that tells the truth.
 */
export function createManagementClient(options: PilotSwarmWebOptions): WebPilotSwarmManagementClient;
export function createManagementClient(options: PilotSwarmManagementClientOptions): PilotSwarmManagementClient;
export function createManagementClient(
    options: PilotSwarmManagementClientOptions | PilotSwarmWebOptions,
): PilotSwarmManagementClient | WebPilotSwarmManagementClient {
    return isWebOptions(options)
        ? new WebPilotSwarmManagementClient(options)
        : new PilotSwarmManagementClient(options);
}
